import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  FORMAL_WRITE_CONFIRMATION,
  ProductionRuntime,
  ProductionStateStore,
  PRODUCTION_ADAPTER_VERSION,
  runProductionDoctor
} from "../src/production-runtime/index.mjs";
import { buildControlledJointCurationInput } from "../tools/support/joint-curation-controlled-fixture.mjs";

const NOW = "2026-07-25T08:00:00.000Z";
const EXPIRES = "2026-08-25T08:00:00.000Z";

test("六节点真实 adapter 可跨进程恢复并完成投递、反馈、正式提交和撤销", async () => {
  const fixture = await createFixture();
  const firstRuntime = createRuntime(fixture);
  let result = await firstRuntime.start({
    profile_id: fixture.profile.profile_id,
    scene_id: fixture.scene.scene_id,
    mode: "formal",
    profile_evidence_summaries: fixture.profileEvidence,
    content_evidence_by_video: {
      [fixture.reviewVideo.video_id]: fixture.contentEvidence
    },
    max_content_reviews: 1
  });

  assert.equal(result.status, "awaiting_hermes");
  assert.equal(result.next_action.role, "profile_curator");
  assert.equal(result.runtime_version, "task-014-production-runtime-v2");

  const restartedRuntime = createRuntime(fixture);
  const profileRequest = result.next_action.request;
  result = await restartedRuntime.continue({
    run_id: result.run_id,
    action_id: result.next_action.action_id,
    role: "profile_curator",
    output: makeProfilePatch(profileRequest)
  });
  assert.equal(result.next_action.role, "content_analyst");
  assert.equal(result.profile_preview.accepted, true);

  const contentRequest = result.next_action.request;
  result = await restartedRuntime.continue({
    run_id: result.run_id,
    action_id: result.next_action.action_id,
    role: "content_analyst",
    output: makeContentPatch(contentRequest)
  });
  assert.equal(result.next_action.role, "final_curator");
  assert.equal(result.content_review.accepted_previews, 1);

  const finalRequest = result.next_action.request;
  result = await restartedRuntime.continue({
    run_id: result.run_id,
    action_id: result.next_action.action_id,
    role: "final_curator",
    output: makeFinalSelection(finalRequest),
    latency_ms: 25,
    cost_usd: 0.001
  });
  assert.equal(result.status, "completed");
  assert.equal(result.result.accepted, true);
  assert.equal(result.result.candidate_snapshot.hard_constraint_violation_count, 0);
  assert.deepEqual(
    Object.values(result.nodes).map((item) => item.status),
    ["succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "succeeded"]
  );

  const runPath = restartedRuntime.store.runPath(result.run_id);
  assert.equal((await stat(runPath)).mode & 0o777, 0o600);
  assert.equal(JSON.stringify(await restartedRuntime.store.readRun(result.run_id)).includes("controlled fixture adapter"), false);

  const shown = await restartedRuntime.recordFeedback({
    run_id: result.run_id,
    event_id: "event_task013_shown",
    action: "shown"
  });
  assert.equal(shown.accepted, false);
  const played = await restartedRuntime.recordFeedback({
    run_id: result.run_id,
    event_id: "event_task013_played",
    action: "played"
  });
  assert.equal(played.accepted, true);
  const duplicatePlayed = await restartedRuntime.recordFeedback({
    run_id: result.run_id,
    event_id: "event_task013_played",
    action: "played"
  });
  assert.equal(duplicatePlayed.status, "duplicate");

  await assert.rejects(
    restartedRuntime.commitProfile(result.run_id),
    (error) => error.code === "FORMAL_WRITE_GATE_CLOSED"
  );
  await restartedRuntime.configureGate({
    mode: "formal",
    profile_formal_write_allowed: true,
    content_formal_write_allowed: true,
    evidence_readiness_id: "evidence-ready-013",
    product_approval_id: "product-approval-013",
    approved_at: NOW,
    expires_at: EXPIRES
  }, FORMAL_WRITE_CONFIRMATION);

  const committedProfile = await restartedRuntime.commitProfile(result.run_id);
  assert.equal(committedProfile.status, "committed");
  assert.equal((await restartedRuntime.commitProfile(result.run_id)).status, "duplicate");
  const revertedProfile = await restartedRuntime.revertProfile(result.run_id);
  assert.equal(revertedProfile.reverted, true);
  assert.equal((await restartedRuntime.revertProfile(result.run_id)).status, "duplicate");
  const profileCrashState = await restartedRuntime.store.readRun(result.run_id);
  profileCrashState.formal_writes.profile.status = "committed";
  profileCrashState.formal_writes.profile.reverted_at = null;
  await restartedRuntime.store.saveRun(profileCrashState);
  assert.equal((await restartedRuntime.revertProfile(result.run_id)).status, "duplicate");

  const committedContent = await restartedRuntime.commitContent(result.run_id);
  assert.equal(committedContent.status, "committed");
  assert.equal((await restartedRuntime.commitContent(result.run_id)).status, "duplicate");
  const contentCrashState = await restartedRuntime.store.readRun(result.run_id);
  contentCrashState.formal_writes.content = {
    status: "not_committed",
    committed_at: null,
    patch_ids: []
  };
  await restartedRuntime.store.saveRun(contentCrashState);
  assert.equal((await restartedRuntime.commitContent(result.run_id)).status, "duplicate");
  assert.equal(
    (await restartedRuntime.store.readRun(result.run_id)).formal_writes.content.status,
    "committed"
  );
});

test("终选候选越界和输入快照漂移都拒绝旧 Hermes 结果并安全回退", async () => {
  const fixture = await createFixture();
  const runtime = createRuntime(fixture);
  let result = await runtime.start({
    profile_id: fixture.profile.profile_id,
    scene_id: fixture.scene.scene_id,
    mode: "shadow"
  });
  const request = result.next_action.request;
  const outside = makeFinalSelection(request);
  outside.selections[0].video_id = "outside-candidate";
  result = await runtime.continue({
    run_id: result.run_id,
    action_id: result.next_action.action_id,
    role: "final_curator",
    output: outside
  });
  assert.equal(result.status, "degraded");
  assert.equal(result.result.source, "deterministic_fallback");
  assert.ok(result.result.validation_errors.some((item) => item.code === "candidate_outside_snapshot"));

  const second = await createFixture();
  const driftRuntime = createRuntime(second);
  let drift = await driftRuntime.start({
    profile_id: second.profile.profile_id,
    scene_id: second.scene.scene_id,
    mode: "shadow"
  });
  const driftRequest = drift.next_action.request;
  const pool = JSON.parse(await readFile(second.poolPath, "utf8"));
  pool.items[0].availability = "unavailable";
  await writeFile(second.poolPath, `${JSON.stringify(pool, null, 2)}\n`);
  drift = await driftRuntime.continue({
    run_id: drift.run_id,
    action_id: drift.next_action.action_id,
    role: "final_curator",
    output: makeFinalSelection(driftRequest)
  });
  assert.equal(drift.status, "degraded");
  assert.ok(drift.result.validation_errors.some((item) =>
    ["candidate_snapshot_changed", "input_version_changed"].includes(item.code)
  ));
});

test("重复 continue 幂等，冲突重放被拒绝", async () => {
  const fixture = await createFixture();
  const runtime = createRuntime(fixture);
  const started = await runtime.start({
    profile_id: fixture.profile.profile_id,
    scene_id: fixture.scene.scene_id
  });
  const input = {
    run_id: started.run_id,
    action_id: started.next_action.action_id,
    role: "final_curator",
    output: makeFinalSelection(started.next_action.request)
  };
  const completed = await runtime.continue(input);
  assert.equal(completed.status, "completed");
  const duplicate = await runtime.continue(input);
  assert.equal(duplicate.duplicate, true);
  await assert.rejects(
    runtime.continue({ ...input, output: null }),
    (error) => error.code === "ACTION_REPLAY_CONFLICT"
  );
});

test("自然语言场景通过真实 scene compiler adapter 生成临时 Scene Card", async () => {
  const fixture = await createFixture();
  const runtime = createRuntime(fixture);
  let result = await runtime.start({
    profile_id: fixture.profile.profile_id,
    user_description: "通勤路上整理信息，只能偶尔看屏幕",
    fallback_scene_id: fixture.scene.scene_id
  });
  assert.equal(result.next_action.role, "scene_compiler");
  const request = result.next_action.request;
  assert.deepEqual(
    request.hermes_input.preset_scenes.map((scene) => scene.scene_id),
    [fixture.scene.scene_id]
  );
  assert.equal(request.hermes_input.preset_scenes.some((scene) => scene.type === "draft"), false);
  result = await runtime.continue({
    run_id: result.run_id,
    action_id: result.next_action.action_id,
    role: "scene_compiler",
    output: makeSceneSpec(request)
  });
  assert.equal(result.nodes.scene_compiler.status, "succeeded");
  assert.equal(result.nodes.scene_compiler.fallback_used, false);
  assert.equal(result.next_action.role, "final_curator");
  assert.equal(result.next_action.request.hermes_input.scene.scene_id, request.scene_id);
});

test("状态校验和损坏时从上一已提交快照恢复", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task013-state-"));
  const store = new ProductionStateStore(directory);
  const base = safeState("run_recovery-001", "running");
  await store.createRun(base);
  await store.saveRun({ ...base, status: "completed", updated_at: "2026-07-25T08:01:00.000Z" });
  await writeFile(store.runPath(base.run_id), "{broken");
  const recovered = await store.readRun(base.run_id);
  assert.equal(recovered.status, "running");
  assert.equal(recovered.recovery.recovered_from_previous_snapshot, true);
  await store.saveRun({
    ...recovered,
    recovery: null,
    status: "completed",
    updated_at: "2026-07-25T08:02:00.000Z"
  });
  assert.equal((await store.readRun(base.run_id)).status, "completed");
  await writeFile(store.runPath(base.run_id), "{broken-again");
  assert.equal((await store.readRun(base.run_id)).status, "running");
});

test("过期运行清理必须先预览并使用显式确认词", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task013-cleanup-"));
  const store = new ProductionStateStore(directory);
  const old = safeState("run_cleanup-001", "completed");
  old.created_at = "2026-06-01T08:00:00.000Z";
  old.updated_at = "2026-06-01T08:00:00.000Z";
  await store.createRun(old);
  const preview = await store.cleanup({
    now: NOW,
    retentionDays: 30
  });
  assert.equal(preview.executed, false);
  assert.deepEqual(preview.run_ids, [old.run_id]);
  await assert.rejects(
    store.cleanup({ now: NOW, retentionDays: 30, execute: true, confirm: "wrong" }),
    (error) => error.code === "CLEANUP_CONFIRMATION_REQUIRED"
  );
  const executed = await store.cleanup({
    now: NOW,
    retentionDays: 30,
    execute: true,
    confirm: "DELETE_EXPIRED_RUNS"
  });
  assert.equal(executed.executed, true);
  await assert.rejects(
    store.readRun(old.run_id),
    (error) => error.code === "RUN_NOT_FOUND"
  );
});

test("doctor 可见的目录权限错误不会被状态初始化静默修复", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task013-permission-"));
  const store = new ProductionStateStore(directory);
  await store.initialize();
  await chmod(directory, 0o755);
  const permissions = await store.inspectPermissions();
  assert.equal(permissions.passed, false);
  await assert.rejects(
    store.createRun(safeState("run_permission-001", "running")),
    (error) => error.code === "RUNTIME_PERMISSION_MISMATCH"
  );
});

test("doctor 检查版本、数据、供给、闸门和运行目录", async () => {
  const fixture = await createFixture();
  const report = await runProductionDoctor(createRuntime(fixture));
  assert.equal(report.passed, true);
  assert.equal(report.checks.version.passed, true);
  assert.equal(report.checks.data.passed, true);
  assert.equal(report.checks.permissions.passed, true);
  assert.equal(report.checks.deployment_gate.mode, "shadow");
  assert.ok(report.checks.data.scene_supply.every((item) =>
    item.hard_constraint_violation_count === 0
  ));
});

test("生产 adapter 已升级为 TASK-014 证据批次版本且不等于 TASK-012 受控夹具", () => {
  assert.equal(PRODUCTION_ADAPTER_VERSION, "task-014-production-adapters-v2");
  assert.notEqual(PRODUCTION_ADAPTER_VERSION, "task-012-controlled-fixture");
});

async function createFixture() {
  const directory = await mkdtemp(join(tmpdir(), "task013-runtime-"));
  const dataDirectory = join(directory, "data");
  const stateDirectory = join(directory, "state");
  const controlled = buildControlledJointCurationInput({ now: NOW });
  const contentFixture = JSON.parse(await readFile(
    new URL("./fixtures/task-012-stage4-content-review-input.json", import.meta.url),
    "utf8"
  ));
  const profileFixture = JSON.parse(await readFile(
    new URL("./fixtures/task-012-stage5-profile-curator-input.json", import.meta.url),
    "utf8"
  ));
  const radioScene = JSON.parse(await readFile(
    new URL("../data/scene-cards.json", import.meta.url),
    "utf8"
  )).find((item) => item.scene_id === "scene_radio_talk");
  const contentPool = structuredClone(controlled.content_pool);
  contentPool.items.push(contentFixture.video);
  contentPool.item_count = contentPool.items.length;
  const profilePath = join(dataDirectory, "user-profiles.json");
  const scenePath = join(dataDirectory, "scene-cards.json");
  const poolPath = join(dataDirectory, "content-pool.json");
  await writeJson(profilePath, [controlled.profile]);
  await writeJson(scenePath, [controlled.scene_cards[0], radioScene]);
  await writeJson(poolPath, contentPool);
  return {
    directory,
    dataDirectory,
    stateDirectory,
    profilePath,
    scenePath,
    poolPath,
    profile: controlled.profile,
    scene: controlled.scene_cards[0],
    reviewVideo: contentFixture.video,
    contentEvidence: contentFixture.evidence_summaries,
    profileEvidence: profileFixture.evidence_summaries
  };
}

function createRuntime(fixture) {
  return new ProductionRuntime({
    rootDirectory: new URL("..", import.meta.url).pathname,
    dataDirectory: fixture.dataDirectory,
    stateDirectory: fixture.stateDirectory,
    profilePath: fixture.profilePath,
    scenePath: fixture.scenePath,
    poolPath: fixture.poolPath,
    clock: () => new Date(NOW)
  });
}

function makeProfilePatch(request) {
  const behaviorRef = request.evidence_refs.find((item) => item.kind === "aggregated_behavior");
  const operation = {
    operation_id: "op_task013_ai",
    operation: "adjust_interest_weight",
    scope: "global",
    scene_id: null,
    group: "topics",
    key: "AI",
    numeric_value: 0.05,
    level_value: null,
    effective_until: null,
    explanation: "聚合行为证据支持小幅增加 AI 权重。",
    evidence_ref_ids: [behaviorRef.ref_id]
  };
  return {
    schema_version: "1.0",
    contract_type: "ProfilePatch",
    generated_by: {
      runtime: "hermes",
      role: "profile_curator",
      prompt_version: request.prompt_version
    },
    evidence_refs: structuredClone(request.evidence_refs),
    field_confidence: [{
      field: operation.operation_id,
      status: "known",
      score: 0.9,
      evidence_ref_ids: operation.evidence_ref_ids
    }],
    generated_at: request.created_at,
    valid_until: request.result_valid_until,
    fallback_reasons: [],
    review_reasons: [],
    profile_id: request.profile_id,
    base_profile_version: request.base_profile_version,
    operations: [operation],
    patch_explanation: "基于精选证据提出单项、可撤销的小幅画像变化。"
  };
}

function makeSceneSpec(request) {
  const template = request.hermes_input.preset_scenes[0];
  const userRef = request.hermes_input.user_request.evidence_ref_id;
  const fields = [
    "context.attention_mode",
    "context.screen_availability",
    "context.desired_outcome",
    "soft_preferences.duration_minutes",
    "soft_preferences.information_density",
    "soft_preferences.minimum_listenability",
    "soft_preferences.maximum_visual_dependency",
    "soft_preferences.maximum_emotional_intensity",
    "soft_preferences.pace",
    "hard_constraints"
  ];
  return {
    schema_version: "1.0",
    contract_type: "SceneSpec",
    generated_by: {
      runtime: "hermes",
      role: "scene_compiler",
      prompt_version: request.prompt_version
    },
    evidence_refs: structuredClone(request.evidence_refs),
    field_confidence: fields.map((field) => ({
      field,
      status: "known",
      score: 0.9,
      evidence_ref_ids: [userRef]
    })),
    generated_at: request.created_at,
    valid_until: request.expires_at,
    fallback_reasons: [],
    review_reasons: [],
    scene_id: request.scene_id,
    scene_type: "temporary",
    name: "本轮通勤整理",
    short_description: "移动途中整理信息，只能偶尔看屏幕。",
    intent: "在保持环境注意力时获取信息。",
    context: {
      ...structuredClone(template.context),
      screen_availability: "occasional"
    },
    soft_preferences: structuredClone(template.preferences),
    hard_constraints: structuredClone(template.hard_constraints),
    ranking_weights: structuredClone(template.ranking_weights),
    assumptions: []
  };
}

function makeContentPatch(request) {
  const metadataRef = request.evidence_refs.find((item) => item.kind === "public_video_metadata").ref_id;
  const deepRef = request.evidence_refs.find((item) => item.kind !== "public_video_metadata").ref_id;
  return {
    schema_version: "1.0",
    contract_type: "ContentAnalysisPatch",
    generated_by: {
      runtime: "hermes",
      role: "content_analyst",
      prompt_version: request.prompt_version
    },
    evidence_refs: structuredClone(request.evidence_refs),
    field_confidence: [
      confidence("listenability", deepRef),
      confidence("visual_dependency", deepRef),
      confidence("suitable_scenes", metadataRef)
    ],
    generated_at: request.created_at,
    valid_until: request.result_valid_until,
    fallback_reasons: [],
    review_reasons: [],
    video_id: request.video_id,
    base_content_version: request.base_content_version,
    changes: {
      topics: null,
      content_types: null,
      creator_styles: null,
      information_density: null,
      listenability: "very_high",
      visual_dependency: "very_low",
      emotional_intensity: null,
      pace: null,
      suitable_scenes: ["scene_radio_talk"]
    },
    change_reason: "公开摘要显示完整人声内容不依赖画面。"
  };
}

function makeFinalSelection(request) {
  const candidate = request.hermes_input.candidates[0];
  const snapshotRef = request.evidence_refs.find((item) => item.kind === "candidate_snapshot").ref_id;
  return {
    schema_version: "1.0",
    contract_type: "FinalSelection",
    generated_by: {
      runtime: "hermes",
      role: "final_curator",
      prompt_version: request.prompt_version
    },
    evidence_refs: structuredClone(request.evidence_refs),
    field_confidence: [{
      field: `selection:${candidate.video_id}`,
      status: "known",
      score: 0.9,
      evidence_ref_ids: [snapshotRef, candidate.evidence_ref_id]
    }],
    generated_at: request.created_at,
    valid_until: request.result_valid_until,
    fallback_reasons: [],
    review_reasons: [],
    request_id: request.request_id,
    candidate_snapshot_hash: request.candidate_snapshot.hash,
    decision: "selected",
    selections: [{
      rank: 1,
      video_id: candidate.video_id,
      reason: "在当前合法候选中最符合场景与画像。",
      evidence_ref_ids: [snapshotRef, candidate.evidence_ref_id]
    }],
    decision_reason: "默认推荐一个最适合当前状态的内容。"
  };
}

function confidence(field, evidenceRefId) {
  return {
    field,
    status: "known",
    score: 0.9,
    evidence_ref_ids: [evidenceRefId]
  };
}

function safeState(runId, status) {
  return {
    schema_version: "1.0",
    run_id: runId,
    status,
    stage: "test",
    profile_id: "profile_test",
    created_at: NOW,
    updated_at: NOW
  };
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}
