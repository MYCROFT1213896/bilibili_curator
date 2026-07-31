import assert from "node:assert/strict";
import { access, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import test from "node:test";
import {
  createHostFoundation,
  DELETE_PROFILE_CONFIRMATION,
  HOST_PROFILE_PROPOSAL_SCHEMA_VERSION,
  SAVE_PRESET_CONFIRMATION
} from "../src/host/index.mjs";

const NOW = "2026-07-31T12:00:00.000Z";
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hostCli = join(projectRoot, "tools/curator-host-cli.mjs");
const CONFIDENCE_FIELDS = [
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

test("增量行为导入要求明确授权、维护游标并对同一批次稳定去重", async (t) => {
  const root = await temporaryStateRoot(t);
  const foundation = fixtureFoundation(root);
  const first = behaviorInput();
  const imported = await foundation.behavior.importIncrement(first);
  assert.equal(imported.status, "imported");
  assert.equal(imported.version, 1);
  assert.equal(imported.imported.watch_history, 1);
  assert.equal((await foundation.behavior.importIncrement(first)).replayed, true);

  const repeatedBatch = await foundation.behavior.importIncrement({
    ...first,
    idempotency_key: "behavior_fixture_repeat"
  });
  assert.equal(repeatedBatch.status, "no_change");
  assert.equal(repeatedBatch.version, 1);
  assert.equal(repeatedBatch.duplicate_count, 3);

  await assert.rejects(foundation.behavior.importIncrement({
    ...first,
    idempotency_key: "behavior_fixture_secret",
    watch_history: [{ ...first.watch_history[0], title: "Cookie=SESSDATA-forbidden" }]
  }), { code: "HOST_BEHAVIOR_SENSITIVE_INPUT" });
  await assert.rejects(foundation.behavior.importIncrement({
    ...first,
    idempotency_key: "behavior_fixture_unauthorized",
    authorization: { ...first.authorization, granted: false }
  }), { code: "HOST_BEHAVIOR_AUTHORIZATION_REQUIRED" });
  await assert.rejects(foundation.behavior.importIncrement({
    ...first,
    base_version: 1,
    idempotency_key: "behavior_fixture_bad_cursor",
    cursor: { before: "cursor_wrong", next: "cursor_002" },
    watch_history: [],
    explicit_preferences: [],
    manual_corrections: []
  }), { code: "HOST_BEHAVIOR_CURSOR_CONFLICT" });

  assert.deepEqual(await foundation.behavior.inspect(), {
    configured: true,
    version: 1,
    source_count: 1,
    watch_event_count: 1,
    follow_count: 0,
    explicit_preference_count: 1,
    feedback_count: 0,
    manual_correction_count: 1,
    cursors: [{
      source_id: "fixture_source",
      source_kind: "synthetic_fixture",
      cursor: "cursor_001"
    }]
  });
});

test("画像 initial/no_change 发布绑定事实，用户明确修正不能被 Agent 覆盖", async (t) => {
  const root = await temporaryStateRoot(t);
  const foundation = fixtureFoundation(root);
  await foundation.behavior.importIncrement(behaviorInput());
  const prepared = await foundation.profile.prepare({
    request_id: "profile_prepare_001",
    profile_id: "profile_fixture",
    base_version: 0,
    idempotency_key: "profile_prepare_idem_001",
    now: NOW
  });
  assert.equal(prepared.recommended_mode, "initial");
  assert.equal(prepared.hermes_input.facts.schema_version, "minimal-profile-facts.v1");
  assert(!JSON.stringify(prepared).includes("cookie"));

  const invalid = proposalFor(prepared, {
    mode: "initial",
    manualCorrections: []
  });
  await assert.rejects(foundation.profile.resolve({
    request_id: "profile_prepare_001",
    idempotency_key: "profile_resolve_invalid",
    proposal: invalid
  }), { code: "HOST_PROFILE_PROPOSAL_INVALID" });

  const proposal = proposalFor(prepared, { mode: "initial" });
  const published = await foundation.profile.resolve({
    request_id: "profile_prepare_001",
    idempotency_key: "profile_resolve_001",
    proposal
  });
  assert.equal(published.status, "published");
  assert.equal(published.version, 1);
  assert.equal((await foundation.profile.resolve({
    request_id: "profile_prepare_001",
    idempotency_key: "profile_resolve_001",
    proposal
  })).replayed, true);

  const secondPrepare = await foundation.profile.prepare({
    request_id: "profile_prepare_002",
    profile_id: "profile_fixture",
    base_version: 1,
    idempotency_key: "profile_prepare_idem_002",
    now: NOW
  });
  assert.equal(secondPrepare.recommended_mode, "no_change");
  await assert.rejects(foundation.profile.resolve({
    request_id: "profile_prepare_002",
    idempotency_key: "profile_resolve_without_evidence",
    proposal: proposalFor(secondPrepare, { mode: "update" })
  }), { code: "HOST_PROFILE_PROPOSAL_INVALID" });
  const noChange = await foundation.profile.resolve({
    request_id: "profile_prepare_002",
    idempotency_key: "profile_resolve_002",
    proposal: proposalFor(secondPrepare, { mode: "no_change" })
  });
  assert.deepEqual(noChange, {
    status: "no_change",
    profile_id: "profile_fixture",
    version: 1,
    behavior_version: 1,
    replayed: false
  });
  await foundation.behavior.importIncrement({
    ...behaviorInput(),
    base_version: 1,
    idempotency_key: "behavior_fixture_correction",
    cursor: { before: "cursor_001", next: "cursor_002" },
    watch_history: [],
    explicit_preferences: [],
    manual_corrections: ["我明确不喜欢高噪音、强刺激内容。"]
  });
  const correctionPrepare = await foundation.profile.prepare({
    request_id: "profile_prepare_correction",
    profile_id: "profile_fixture",
    base_version: 1,
    idempotency_key: "profile_prepare_correction_idem",
    now: NOW
  });
  const correction = await foundation.profile.resolve({
    request_id: "profile_prepare_correction",
    idempotency_key: "profile_resolve_correction",
    proposal: proposalFor(correctionPrepare, { mode: "correction" })
  });
  assert.equal(correction.mode, "correction");
  assert.equal(correction.version, 2);
  const inspected = await foundation.profile.inspect();
  assert.deepEqual(inspected.profile.manual_corrections, [
    "不要把一次游戏观看解释成长期游戏偏好。",
    "我明确不喜欢高噪音、强刺激内容。"
  ]);
});

test("画像增量更新可回滚为新版本，删除要求精确预览和确认", async (t) => {
  const root = await temporaryStateRoot(t);
  const foundation = fixtureFoundation(root);
  await foundation.behavior.importIncrement(behaviorInput());
  const firstPrepare = await foundation.profile.prepare(profilePrepareInput("profile_prepare_r1", 0));
  await foundation.profile.resolve({
    request_id: "profile_prepare_r1",
    idempotency_key: "profile_resolve_r1",
    proposal: proposalFor(firstPrepare, { mode: "initial", summary: "第一版自然语言画像。" })
  });
  await foundation.behavior.importIncrement({
    ...behaviorInput(),
    base_version: 1,
    idempotency_key: "behavior_fixture_002",
    cursor: { before: "cursor_001", next: "cursor_002" },
    watch_history: [{
      bvid: "BV_fixture_002",
      title: "第二条深度科技内容",
      author_name: "合成创作者",
      tag_name: "科技",
      view_at: 1785488400,
      duration: 1800,
      progress: 1500
    }],
    explicit_preferences: ["我希望增加高质量纪录片探索。"],
    manual_corrections: []
  });
  const secondPrepare = await foundation.profile.prepare(profilePrepareInput("profile_prepare_r2", 1));
  await foundation.profile.resolve({
    request_id: "profile_prepare_r2",
    idempotency_key: "profile_resolve_r2",
    proposal: proposalFor(secondPrepare, { mode: "update", summary: "第二版自然语言画像。" })
  });
  const rolledBack = await foundation.profile.rollback({
    profile_id: "profile_fixture",
    base_version: 2,
    target_version: 1,
    idempotency_key: "profile_rollback_001"
  });
  assert.equal(rolledBack.version, 3);
  assert.equal((await foundation.profile.inspect()).profile.summary, "第一版自然语言画像。");

  const preview = await foundation.profile.deletePreview();
  assert.equal(preview.active_version, 3);
  assert.equal(preview.version_count, 3);
  assert.equal(preview.selection_snapshot_count, 2);
  await assert.rejects(foundation.profile.delete({
    base_version: 3,
    idempotency_key: "profile_delete_001",
    confirm: "WRONG"
  }), { code: "HOST_DELETE_CONFIRMATION_REQUIRED" });
  const deleted = await foundation.profile.delete({
    base_version: 3,
    idempotency_key: "profile_delete_001",
    confirm: DELETE_PROFILE_CONFIRMATION
  });
  assert.equal(deleted.removed_version_count, 3);
  assert.equal(deleted.removed_selection_snapshot_count, 2);
  assert.equal((await foundation.profile.inspect()).configured, false);
});

test("零预设也能准备并解析临时场景，临时卡只保存在请求快照", async (t) => {
  const root = await temporaryStateRoot(t);
  const foundation = fixtureFoundation(root);
  await establishProfile(foundation);
  const prepared = await foundation.scene.prepare(scenePrepareInput("scene_request_001"));
  assert.equal(prepared.request.hermes_input.preset_scenes.length, 0);
  assert.equal((await foundation.scene.list()).scene_count, 0);

  const spec = sceneSpecFor(prepared.request);
  const resolved = await foundation.scene.resolve({
    request_id: "scene_request_001",
    idempotency_key: "scene_resolve_001",
    scene_spec: spec
  });
  assert.equal(resolved.status, "resolved");
  assert.equal(resolved.scene_card.type, "temporary");
  assert.equal((await foundation.scene.list()).scene_count, 0);
  const selectionPath = join(root, "selections/scene_request_001/scene.json");
  assert.equal((await stat(selectionPath)).mode & 0o777, 0o600);
  assert.equal((await stat(dirname(selectionPath))).mode & 0o777, 0o700);
});

test("非法 SceneSpec 只允许两次尝试，无显式 fallback 时要求澄清", async (t) => {
  const root = await temporaryStateRoot(t);
  const foundation = fixtureFoundation(root);
  await establishProfile(foundation);
  await foundation.scene.prepare(scenePrepareInput("scene_request_retry"));
  const first = await foundation.scene.resolve({
    request_id: "scene_request_retry",
    idempotency_key: "scene_retry_001",
    scene_spec: {}
  });
  assert.equal(first.status, "retry_required");
  assert.equal(first.attempts_remaining, 1);
  const second = await foundation.scene.resolve({
    request_id: "scene_request_retry",
    idempotency_key: "scene_retry_002",
    scene_spec: { scene_id: "still_invalid" }
  });
  assert.equal(second.status, "clarification_required");
  assert.equal(second.attempts_remaining, 0);
  await assert.rejects(access(join(root, "selections/scene_request_retry/scene.json")));
  await assert.rejects(foundation.scene.resolve({
    request_id: "scene_request_retry",
    idempotency_key: "scene_retry_003",
    scene_spec: {}
  }), { code: "HOST_SCENE_ATTEMPTS_EXHAUSTED" });
});

test("只有显式 publish 才创建预设，第二次非法输出可使用请求绑定的 fallback", async (t) => {
  const root = await temporaryStateRoot(t);
  const foundation = fixtureFoundation(root);
  await establishProfile(foundation);
  const prepared = await foundation.scene.prepare(scenePrepareInput("scene_source_001"));
  await foundation.scene.resolve({
    request_id: "scene_source_001",
    idempotency_key: "scene_source_resolve",
    scene_spec: sceneSpecFor(prepared.request)
  });
  await assert.rejects(foundation.scene.publish({
    scene_id: "scene_saved_focus",
    name: "保存的专注场景",
    base_version: 0,
    source_request_id: "scene_source_001",
    idempotency_key: "scene_publish_wrong",
    confirm: "WRONG"
  }), { code: "HOST_SCENE_PUBLISH_CONFIRMATION_REQUIRED" });
  const published = await foundation.scene.publish({
    scene_id: "scene_saved_focus",
    name: "保存的专注场景",
    base_version: 0,
    source_request_id: "scene_source_001",
    idempotency_key: "scene_publish_001",
    confirm: SAVE_PRESET_CONFIRMATION
  });
  assert.equal(published.version, 1);
  assert.equal((await foundation.scene.list()).scene_count, 1);
  await assert.rejects(foundation.scene.publish({
    scene_id: "scene_saved_focus",
    name: "错误基础版本",
    base_version: 0,
    idempotency_key: "scene_publish_stale",
    confirm: SAVE_PRESET_CONFIRMATION
  }), { code: "HOST_STATE_VERSION_CONFLICT" });
  const updated = await foundation.scene.publish({
    scene_id: "scene_saved_focus",
    name: "更新后的专注场景",
    base_version: 1,
    idempotency_key: "scene_publish_002",
    confirm: SAVE_PRESET_CONFIRMATION
  });
  assert.equal(updated.version, 2);
  assert.equal((await foundation.scene.list()).scenes[0].name, "更新后的专注场景");

  await foundation.scene.prepare({
    ...scenePrepareInput("scene_with_fallback"),
    fallback_scene_id: "scene_saved_focus"
  });
  const first = await foundation.scene.resolve({
    request_id: "scene_with_fallback",
    idempotency_key: "scene_fallback_attempt_1",
    scene_spec: {}
  });
  assert.equal(first.status, "retry_required");
  const second = await foundation.scene.resolve({
    request_id: "scene_with_fallback",
    idempotency_key: "scene_fallback_attempt_2",
    scene_spec: {}
  });
  assert.equal(second.status, "resolved");
  assert.equal(second.source, "preset_fallback");
  assert.equal(second.scene_card.scene_id, "scene_saved_focus");
});

test("022-B CLI 门面只输出 JSON，尚未实施域继续稳定拒绝", async (t) => {
  const root = await temporaryStateRoot(t);
  const inspect = await runCli(["behavior", "inspect"], root);
  assert.equal(inspect.code, 0);
  assert.deepEqual(JSON.parse(inspect.stdout).behavior, {
    configured: false,
    version: 0,
    source_count: 0,
    watch_event_count: 0,
    follow_count: 0,
    explicit_preference_count: 0,
    feedback_count: 0,
    manual_correction_count: 0,
    cursors: []
  });
  assert.equal(inspect.stderr, "");
  assert(!inspect.stdout.includes(root));

  const planned = await runCli(["maintenance", "run"], root);
  assert.equal(planned.code, 1);
  assert.equal(JSON.parse(planned.stdout).error.code, "HOST_ACTION_NOT_IMPLEMENTED");
});

function fixtureFoundation(root) {
  return createHostFoundation(root, { clock: () => new Date(NOW) });
}

function behaviorInput() {
  return {
    profile_id: "profile_fixture",
    base_version: 0,
    idempotency_key: "behavior_fixture_001",
    authorization: {
      granted: true,
      purpose: "profile_maintenance",
      retention: "host_private_state",
      source_kind: "synthetic_fixture"
    },
    source_id: "fixture_source",
    cursor: { before: null, next: "cursor_001" },
    watch_history: [{
      bvid: "BV_fixture_001",
      title: "合成的科技纪录片",
      author_name: "合成创作者",
      tag_name: "科技",
      view_at: 1785484800,
      duration: 1200,
      progress: 900
    }],
    follows: [],
    explicit_preferences: ["偏好证据充分的深度讲解。"],
    project_feedback: [],
    manual_corrections: ["不要把一次游戏观看解释成长期游戏偏好。"]
  };
}

function profilePrepareInput(requestId, baseVersion) {
  return {
    request_id: requestId,
    profile_id: "profile_fixture",
    base_version: baseVersion,
    idempotency_key: `${requestId}_idem`,
    now: NOW
  };
}

function proposalFor(prepared, options = {}) {
  const mode = options.mode ?? prepared.recommended_mode;
  return {
    schema_version: HOST_PROFILE_PROPOSAL_SCHEMA_VERSION,
    request_id: prepared.request_id,
    profile_id: prepared.profile_id,
    base_version: prepared.base_version,
    behavior_version: prepared.behavior_version,
    facts_digest: prepared.facts_digest,
    mode,
    generated_at: prepared.created_at,
    profile: mode === "no_change" ? null : minimalProfileFor(prepared, options)
  };
}

function minimalProfileFor(prepared, options = {}) {
  const facts = prepared.hermes_input.facts;
  return {
    schema_version: "minimal-profile.v1",
    generated_at: prepared.created_at,
    data_coverage: {
      sources: facts.data_coverage.sources,
      from: facts.data_coverage.watch_from,
      to: facts.data_coverage.watch_to,
      watch_count: facts.data_coverage.watch_rows_parsed,
      follow_count: facts.data_coverage.follow_count,
      limitations: facts.data_coverage.limitations
    },
    summary: options.summary ?? "偏好证据充分的深度内容，其他结论保持谨慎。",
    stable_interests: [],
    recent_interests: [],
    content_preferences: {
      duration: [],
      forms: [],
      narrative: [],
      learning: [],
      contextual: []
    },
    creator_and_series_affinity: [],
    exploration: [],
    avoidance: [],
    uncertainties: ["合成样本有限。"],
    manual_corrections: options.manualCorrections
      ?? structuredClone(facts.manual_corrections)
  };
}

async function establishProfile(foundation) {
  await foundation.behavior.importIncrement(behaviorInput());
  const prepared = await foundation.profile.prepare(profilePrepareInput("profile_for_scene", 0));
  await foundation.profile.resolve({
    request_id: "profile_for_scene",
    idempotency_key: "profile_for_scene_resolve",
    proposal: proposalFor(prepared, { mode: "initial" })
  });
}

function scenePrepareInput(requestId) {
  return {
    request_id: requestId,
    profile_id: "profile_fixture",
    idempotency_key: `${requestId}_idem`,
    user_description: "整理资料时想听可靠的科技内容，只能偶尔看屏幕。",
    now: NOW
  };
}

function sceneSpecFor(request) {
  const userRef = request.hermes_input.user_request.evidence_ref_id;
  return {
    schema_version: "1.0",
    contract_type: "SceneSpec",
    generated_by: {
      runtime: "hermes",
      role: "scene_compiler",
      prompt_version: request.prompt_version
    },
    evidence_refs: structuredClone(request.evidence_refs),
    field_confidence: CONFIDENCE_FIELDS.map((field) => ({
      field,
      status: "known",
      score: 0.85,
      evidence_ref_ids: [userRef]
    })),
    generated_at: request.created_at,
    valid_until: request.expires_at,
    fallback_reasons: [],
    review_reasons: [],
    scene_id: request.scene_id,
    scene_type: "temporary",
    name: "本轮资料整理",
    short_description: "整理资料时收听可靠的科技内容。",
    intent: "在并行任务中获得适量信息。",
    context: {
      attention_mode: "partial",
      screen_availability: "occasional",
      desired_outcome: "informed"
    },
    soft_preferences: {
      topics: [{ value: "科技", weight: 0.9 }],
      content_types: [],
      creator_styles: [],
      duration_minutes: { min: 5, max: 45 },
      information_density: "high",
      minimum_listenability: "high",
      maximum_visual_dependency: "medium",
      maximum_emotional_intensity: "high",
      pace: ["steady"]
    },
    hard_constraints: {
      excluded_topics: [],
      excluded_content_types: [],
      minimum_quality: 0.5
    },
    ranking_weights: {
      user_profile: 0.25,
      scene_fit: 0.4,
      quality: 0.2,
      freshness: 0.05,
      novelty: 0.1
    },
    assumptions: []
  };
}

async function temporaryStateRoot(t) {
  const base = await mkdtemp(join(tmpdir(), "curator-host-022b-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  return join(base, "host");
}

function runCli(args, stateDirectory, input) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [hostCli, ...args], {
      cwd: projectRoot,
      env: { ...process.env, BILIBILI_CURATOR_HOST_STATE_DIR: stateDirectory },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", rejectPromise);
    child.on("close", (code) =>
      resolvePromise({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
    child.stdin.end(input === undefined ? "" : JSON.stringify(input));
  });
}
