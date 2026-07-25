import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  applyProfileCuratorPatch,
  buildDeterministicProfileCuratorBaseline,
  buildProfileCuratorRequest,
  deriveProfileVersion,
  evaluateProfileCuratorAdoptionGate,
  evaluateProfileCuratorPatch,
  replayProfileCuratorPatch,
  resolveProfileCuratorReview,
  revertProfileCuratorPatch,
  validateProfileCuratorOutput,
  validateProfileCuratorRequest
} from "../src/profile-curator/index.mjs";

const NOW = "2026-07-24T08:00:00.000Z";
const fixture = JSON.parse(
  await readFile(new URL("./fixtures/task-012-stage5-profile-curator-input.json", import.meta.url), "utf8")
);
const golden = JSON.parse(
  await readFile(new URL("../data/evaluation/profile-curator-golden-set.json", import.meta.url), "utf8")
);
const execFileAsync = promisify(execFile);
const cliPath = fileURLToPath(new URL("../tools/profile-curator-cli.mjs", import.meta.url));
const fixturePath = fileURLToPath(
  new URL("./fixtures/task-012-stage5-profile-curator-input.json", import.meta.url)
);
const goldenPath = fileURLToPath(
  new URL("../data/evaluation/profile-curator-golden-set.json", import.meta.url)
);

test("画像版本绑定结构化画像，审计记录不会制造版本循环", () => {
  const version = deriveProfileVersion(fixture.profile);
  const audited = structuredClone(fixture.profile);
  audited.profile_metadata.curator_applied_patch_ids = ["patch_controlled"];
  audited.profile_metadata.curator_patch_audit = [{ patch_id: "patch_controlled" }];
  assert.equal(deriveProfileVersion(audited), version);
  const changed = structuredClone(fixture.profile);
  changed.long_term_weights.topics.AI = 0.7;
  assert.notEqual(deriveProfileVersion(changed), version);
  const sceneChanged = structuredClone(fixture.profile);
  sceneChanged.profile_metadata.curator_scene_avoidance = {
    scene_sleep: { content_types: ["高能混剪"] }
  };
  assert.notEqual(deriveProfileVersion(sceneChanged), version);
});

test("请求只包含最小画像和聚合摘要，不接收完整观看历史或敏感字段", () => {
  const marker = "RAW_HISTORY_MUST_NOT_LEAVE_CALLER";
  const request = makeRequest({
    rawWatchHistory: [{ title: marker }],
    privateMessages: marker
  });
  const serialized = JSON.stringify(request);
  assert.deepEqual(validateProfileCuratorRequest(request), []);
  assert.equal(serialized.includes(marker), false);
  assert.equal(request.execution_mode, "shadow");
  assert.equal(request.formal_refresh_allowed, false);
  assert.equal(request.evidence_refs[0].kind, "profile_summary");
  assert.equal(request.hermes_input.current_profile.manual_overrides[0].key, "科技");
  assert.equal(Object.hasOwn(request.hermes_input.current_profile, "feedback_effects"), false);

  assert.throws(() => buildProfileCuratorRequest({
    profile: fixture.profile,
    evidenceSummaries: [{
      kind: "aggregated_behavior",
      source_version: "unsafe-v1",
      summary: "Cookie=SESSDATA-controlled-secret"
    }],
    now: NOW
  }), /禁止字段/);
});

test("合法补丁绑定画像、提示词、证据、场景、创作者与时效", () => {
  const request = makeRequest();
  const patch = makePatch(request);
  assert.deepEqual(validateProfileCuratorOutput(patch, request), []);

  const wrongProfile = structuredClone(patch);
  wrongProfile.profile_id = "profile_other";
  assert.ok(hasCode(validateProfileCuratorOutput(wrongProfile, request), "profile_id_mismatch"));

  const wrongVersion = structuredClone(patch);
  wrongVersion.base_profile_version = `profile-v1-${"0".repeat(64)}`;
  assert.ok(hasCode(validateProfileCuratorOutput(wrongVersion, request), "profile_version_mismatch"));

  const wrongScene = structuredClone(patch);
  wrongScene.operations[1].scene_id = "scene_unknown";
  assert.ok(hasCode(validateProfileCuratorOutput(wrongScene, request), "unknown_scene"));

  const wrongCreator = structuredClone(patch);
  wrongCreator.operations[4].key = "未提供的创作者";
  assert.ok(hasCode(validateProfileCuratorOutput(wrongCreator, request), "unknown_creator"));

  const rewrittenEvidence = structuredClone(patch);
  rewrittenEvidence.evidence_refs[1].source_version = "rewritten";
  assert.ok(hasCode(validateProfileCuratorOutput(rewrittenEvidence, request), "evidence_ref_mismatch"));
});

test("负向结论和全局回避必须有明确负反馈或用户请求，沉默不能推断为不喜欢", () => {
  const request = makeRequest();
  const patch = makePatch(request);
  const behaviorRef = evidenceRef(request, "controlled-ai-trend-v1");
  patch.operations[0].numeric_value = -0.05;
  patch.operations[0].evidence_ref_ids = [behaviorRef];
  patch.field_confidence[0].evidence_ref_ids = [behaviorRef];
  assert.ok(hasCode(
    validateProfileCuratorOutput(patch, request),
    "negative_change_requires_explicit_negative_evidence"
  ));

  const globalFromFeedback = makePatch(request);
  globalFromFeedback.operations[2].evidence_ref_ids = [
    evidenceRef(request, "controlled-scene-feedback-v1")
  ];
  globalFromFeedback.field_confidence[2].evidence_ref_ids = globalFromFeedback.operations[2].evidence_ref_ids;
  assert.ok(hasCode(
    validateProfileCuratorOutput(globalFromFeedback, request),
    "global_avoidance_requires_user_request"
  ));

  const profileWithCreator = structuredClone(fixture.profile);
  profileWithCreator.creator_affinity["受控科技作者"] = 0.8;
  const creatorRequest = makeRequest({ profile: profileWithCreator });
  const loweredCreator = makePatch(creatorRequest);
  loweredCreator.operations[4].numeric_value = 0.2;
  assert.ok(hasCode(
    validateProfileCuratorOutput(loweredCreator, creatorRequest),
    "creator_affinity_decrease_requires_explicit_negative_evidence"
  ));
});

test("确定性合并保护手动覆盖，场景反馈不污染全局画像", () => {
  const request = makeRequest();
  const patch = makePatch(request);
  const preview = applyProfileCuratorPatch(fixture.profile, patch, request, { now: NOW });
  assert.equal(preview.profile.long_term_weights.topics.AI, 0.7);
  assert.equal(preview.profile.interest_weights.topics.科技, 0.95);
  assert.ok(preview.profile.avoidance.topics.includes("游戏"));
  assert.equal(preview.profile.avoidance.content_types.includes("高能混剪"), false);
  assert.ok(
    preview.profile.profile_metadata.curator_scene_avoidance.scene_sleep.content_types
      .includes("高能混剪")
  );
  assert.equal(preview.profile.consumption_preferences.minimum_listenability, "high");
  assert.equal(preview.profile.creator_affinity["受控科技作者"], 0.8);
  assert.equal(preview.audit_entry.operations.length, 5);
  assert.ok(preview.audit_entry.changes.length >= 5);
});

test("补丁幂等、可撤销并可在相同基础版本上重放", () => {
  const request = makeRequest();
  const patch = makePatch(request);
  const first = applyProfileCuratorPatch(fixture.profile, patch, request, { now: NOW });
  const second = applyProfileCuratorPatch(first.profile, patch, request, { now: NOW });
  assert.equal(second.audit_entry.status, "already_applied");
  assert.deepEqual(second.profile.interest_weights, first.profile.interest_weights);

  const changedAfterPatch = structuredClone(first.profile);
  changedAfterPatch.long_term_weights.topics.AI = 0.75;
  assert.throws(
    () => revertProfileCuratorPatch(changedAfterPatch, first.audit_entry, { now: NOW }),
    /拒绝用旧审计记录覆盖新状态/
  );

  const reverted = revertProfileCuratorPatch(first.profile, first.audit_entry, { now: NOW });
  assert.equal(reverted.reverted, true);
  assert.equal(deriveProfileVersion(reverted.profile), request.base_profile_version);
  assert.deepEqual(reverted.profile.interest_weights, fixture.profile.interest_weights);

  const replayed = replayProfileCuratorPatch(reverted.profile, first.audit_entry, request, { now: NOW });
  assert.equal(replayed.profile.long_term_weights.topics.AI, 0.7);
  assert.equal(replayed.audit_entry.patch_id, first.audit_entry.patch_id);
});

test("正式刷新闸门要求真实基线、同一评价集、质量提升和产品批准同时满足", () => {
  const baseline = evaluateProfileCuratorPatch(
    golden,
    buildDeterministicProfileCuratorBaseline(golden)
  );
  const candidate = evaluateProfileCuratorPatch(golden, makePatch(makeRequest()));
  assert.equal(baseline.score, 0.3333);
  assert.equal(candidate.score, 1);
  assert.equal(candidate.passed, true);

  const closed = evaluateProfileCuratorAdoptionGate({
    baselineScore: baseline.score,
    candidateScore: candidate.score,
    sameEvaluationSet: true,
    task011RealBaselineReady: false,
    productApproved: false
  });
  assert.equal(closed.formal_refresh_allowed, false);
  assert.ok(closed.reasons.includes("deployment_readiness_ready"));

  const open = evaluateProfileCuratorAdoptionGate({
    baselineScore: baseline.score,
    candidateScore: candidate.score,
    sameEvaluationSet: true,
    task011RealBaselineReady: true,
    productApproved: true
  });
  assert.equal(open.formal_refresh_allowed, true);
  assert.equal(open.compatibility.legacy_task011_input_used, true);
});

test("画像漂移、超时、未来输出或过期结果均保留现有画像", () => {
  const request = makeRequest();
  const patch = makePatch(request);
  const changedProfile = structuredClone(fixture.profile);
  changedProfile.long_term_weights.topics.AI = 0.7;
  const drift = resolveProfileCuratorReview({
    profile: changedProfile,
    request,
    hermesOutput: patch,
    now: NOW
  });
  assert.equal(drift.accepted, false);
  assert.ok(hasCode(drift.validation_errors, "profile_changed_since_request"));

  const expiredRequest = resolveProfileCuratorReview({
    profile: fixture.profile,
    request,
    hermesOutput: patch,
    now: "2026-07-24T09:00:00.000Z"
  });
  assert.equal(expiredRequest.accepted, false);
  assert.ok(hasCode(expiredRequest.validation_errors, "request_expired"));

  const future = structuredClone(patch);
  future.generated_at = "2026-07-24T08:10:00.000Z";
  const futureResult = resolveProfileCuratorReview({
    profile: fixture.profile,
    request,
    hermesOutput: future,
    now: NOW
  });
  assert.ok(hasCode(futureResult.validation_errors, "after_resolution_time"));
});

test("Hermes 不可用或输出非法时无副作用降级且绝不写正式画像", () => {
  const request = makeRequest();
  const before = JSON.stringify(fixture.profile);
  const unavailable = resolveProfileCuratorReview({
    profile: fixture.profile,
    request,
    hermesOutput: null,
    now: NOW
  });
  assert.equal(unavailable.accepted, false);
  assert.equal(unavailable.source, "existing_profile_fallback");
  assert.equal(unavailable.fallback_action, "keep_existing_profile");
  assert.equal(unavailable.writes_formal_profile, false);
  assert.equal(JSON.stringify(fixture.profile), before);
});

test("Hermes 可通过 JSON CLI 准备、解析和评价画像补丁，不写正式画像文件", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task012-stage5-"));
  const requestPath = join(directory, "request.json");
  const outputPath = join(directory, "output.json");
  const resolvedPath = join(directory, "resolved.json");
  try {
    const prepared = await execFileAsync(process.execPath, [
      cliPath,
      "prepare",
      "--input-file",
      fixturePath
    ]);
    const request = JSON.parse(prepared.stdout);
    assert.deepEqual(validateProfileCuratorRequest(request), []);
    await writeFile(requestPath, JSON.stringify(request));
    await writeFile(outputPath, JSON.stringify(makePatch(request)));

    const resolved = await execFileAsync(process.execPath, [
      cliPath,
      "resolve",
      "--request-file",
      requestPath,
      "--profile-file",
      fixturePath,
      "--output-file",
      outputPath,
      "--now",
      request.created_at
    ]);
    const result = JSON.parse(resolved.stdout);
    assert.equal(result.accepted, true);
    assert.equal(result.execution_mode, "shadow");
    assert.equal(result.writes_formal_profile, false);
    await writeFile(resolvedPath, resolved.stdout);

    const evaluated = await execFileAsync(process.execPath, [
      cliPath,
      "evaluate",
      "--golden-file",
      goldenPath,
      "--prediction-file",
      outputPath
    ]);
    assert.equal(JSON.parse(evaluated.stdout).score, 1);

    const reverted = await execFileAsync(process.execPath, [
      cliPath,
      "revert",
      "--profile-file",
      resolvedPath,
      "--audit-file",
      resolvedPath,
      "--now",
      request.created_at
    ]);
    assert.equal(JSON.parse(reverted.stdout).profile_version, request.base_profile_version);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function makeRequest(extra = {}) {
  return buildProfileCuratorRequest({
    profile: fixture.profile,
    evidenceSummaries: fixture.evidence_summaries,
    allowedSceneIds: fixture.allowed_scene_ids,
    allowedCreatorKeys: fixture.allowed_creator_keys,
    requestId: "req_stage5_test",
    now: NOW,
    ...extra
  });
}

function makePatch(request) {
  const operations = [
    operation("op_ai", "adjust_interest_weight", "global", null, "topics", "AI", 0.05, null, evidenceRef(request, "controlled-ai-trend-v1")),
    operation("op_sleep", "add_scene_avoidance", "scene", "scene_sleep", "content_types", "高能混剪", null, null, evidenceRef(request, "controlled-scene-feedback-v1")),
    operation("op_game", "add_avoidance", "global", null, "topics", "游戏", null, null, evidenceRef(request, "controlled-user-request-v1")),
    operation("op_listen", "set_consumption_preference", "global", null, "consumption_preferences", "minimum_listenability", null, "high", evidenceRef(request, "controlled-listenability-v1")),
    operation("op_creator", "set_creator_affinity", "global", null, "creator_affinity", "受控科技作者", 0.8, null, evidenceRef(request, "controlled-creator-v1"))
  ];
  return {
    schema_version: "1.0",
    contract_type: "ProfilePatch",
    generated_by: {
      runtime: "hermes",
      role: "profile_curator",
      prompt_version: request.prompt_version
    },
    evidence_refs: structuredClone(request.evidence_refs),
    field_confidence: operations.map((item) => ({
      field: item.operation_id,
      status: "known",
      score: 0.9,
      evidence_ref_ids: item.evidence_ref_ids
    })),
    generated_at: request.created_at,
    valid_until: request.result_valid_until,
    fallback_reasons: [],
    review_reasons: [],
    profile_id: request.profile_id,
    base_profile_version: request.base_profile_version,
    operations,
    patch_explanation: "仅依据聚合证据提出五项受控、可撤销的影子变化。"
  };
}

function operation(id, type, scope, sceneId, group, key, numericValue, levelValue, refId) {
  return {
    operation_id: id,
    operation: type,
    scope,
    scene_id: sceneId,
    group,
    key,
    numeric_value: numericValue,
    level_value: levelValue,
    effective_until: null,
    explanation: "受控聚合证据支持该项建议。",
    evidence_ref_ids: [refId]
  };
}

function evidenceRef(request, sourceVersion) {
  return request.evidence_refs.find((item) => item.source_version === sourceVersion).ref_id;
}

function hasCode(errors, code) {
  return errors.some((item) => item.code === code);
}
