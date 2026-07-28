import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import {
  CONTENT_ANALYSIS_PATCH_SCHEMA,
  createRecommendationState,
  FINAL_SELECTION_SCHEMA,
  hashCandidateIds,
  HERMES_CONTRACT_SCHEMAS,
  HERMES_CONTRACT_SCHEMA_VERSION,
  HERMES_CONTRACT_TYPES,
  PROFILE_PATCH_SCHEMA,
  RECOMMENDATION_STATE_SCHEMA,
  resolveContentAnalysisPatch,
  resolveFinalSelection,
  resolveProfilePatch,
  resolveRecommendationState,
  resolveSceneSpec,
  SCENE_SPEC_SCHEMA,
  validateContentAnalysisPatch,
  validateFinalSelection,
  validateHermesContract,
  validateHermesPayloadSafety,
  validateProfilePatch,
  validateRecommendationState,
  validateSceneSpec
} from "../src/hermes-contracts/index.mjs";

const GENERATED_AT = "2026-07-24T08:00:00.000Z";
const VALID_UNTIL = "2026-07-24T08:30:00.000Z";
const VIDEO_REF = Object.freeze({
  ref_id: "video:BV1Contract01",
  kind: "public_video_metadata",
  source_version: "pool-v4",
  observed_at: GENERATED_AT
});
const PROFILE_REF = Object.freeze({
  ref_id: "profile_summary:profile-tech-v3",
  kind: "profile_summary",
  source_version: "profile-v3",
  observed_at: GENERATED_AT
});
const USER_REF = Object.freeze({
  ref_id: "user_request:req-stage2",
  kind: "user_request",
  source_version: "request-v1",
  observed_at: GENERATED_AT
});
const CANDIDATE_REF = Object.freeze({
  ref_id: "candidate_snapshot:req-stage2",
  kind: "candidate_snapshot",
  source_version: "realtime-hard-v2",
  observed_at: GENERATED_AT
});

const sceneCards = JSON.parse(await readFile(new URL("../data/scene-cards.json", import.meta.url), "utf8"));

test("五类 Hermes 契约公开可序列化 JSON Schema 且默认拒绝额外字段", () => {
  assert.deepEqual(Object.keys(HERMES_CONTRACT_SCHEMAS).sort(), Object.values(HERMES_CONTRACT_TYPES).sort());
  for (const schema of [
    CONTENT_ANALYSIS_PATCH_SCHEMA,
    PROFILE_PATCH_SCHEMA,
    SCENE_SPEC_SCHEMA,
    FINAL_SELECTION_SCHEMA,
    RECOMMENDATION_STATE_SCHEMA
  ]) {
    assert.equal(schema.type, "object");
    assert.equal(schema.additionalProperties, false);
    assert.equal(Object.isFrozen(schema.properties.generated_by.properties), true);
    assert.equal(JSON.parse(JSON.stringify(schema)).type, "object");
  }
});

test("ContentAnalysisPatch 接受词表内部分补丁，拒绝缺字段、词表外和未知字段", () => {
  const valid = makeContentPatch();
  assert.deepEqual(validateContentAnalysisPatch(valid), []);
  assert.deepEqual(validateHermesContract(valid), []);

  const missing = structuredClone(valid);
  delete missing.generated_by;
  assert.ok(hasCode(validateContentAnalysisPatch(missing), "missing_required"));

  const outOfTaxonomy = structuredClone(valid);
  outOfTaxonomy.changes.topics = ["量子玄学"];
  assert.ok(hasCode(validateContentAnalysisPatch(outOfTaxonomy), "unknown_taxonomy"));

  const unknown = { ...structuredClone(valid), raw_transcript: "不应进入契约" };
  assert.ok(hasCode(validateContentAnalysisPatch(unknown), "unknown_field"));
});

test("ProfilePatch 只校验 Schema 值域、词表和受控操作结构，不硬编码偏好增量", () => {
  const valid = makeProfilePatch();
  assert.deepEqual(validateProfilePatch(valid), []);

  const hermesJudgedDelta = structuredClone(valid);
  hermesJudgedDelta.operations[0].numeric_value = 0.5;
  assert.deepEqual(validateProfilePatch(hermesJudgedDelta), []);

  const outsideSchemaRange = structuredClone(valid);
  outsideSchemaRange.operations[0].numeric_value = 1.1;
  assert.notDeepEqual(validateProfilePatch(outsideSchemaRange), []);

  const outOfTaxonomy = structuredClone(valid);
  outOfTaxonomy.operations[0].key = "不存在的主题";
  assert.ok(hasCode(validateProfilePatch(outOfTaxonomy), "unknown_taxonomy"));

  const overwrite = { ...structuredClone(valid), full_profile: { interest_weights: {} } };
  const errors = validateProfilePatch(overwrite);
  assert.ok(hasCode(errors, "unknown_field"));
});

test("SceneSpec 完整声明屏幕、可听性与硬约束，拒绝冲突、范围错误和词表外", () => {
  const valid = makeSceneSpec();
  assert.deepEqual(validateSceneSpec(valid), []);

  const invalidRange = structuredClone(valid);
  invalidRange.soft_preferences.duration_minutes = { min: 60, max: 10 };
  assert.ok(hasCode(validateSceneSpec(invalidRange), "invalid_range"));

  const conflict = structuredClone(valid);
  conflict.hard_constraints.excluded_topics = ["科技"];
  assert.ok(hasCode(validateSceneSpec(conflict), "conflicts_with_soft_preference"));

  const outOfTaxonomy = structuredClone(valid);
  outOfTaxonomy.soft_preferences.content_types[0].value = "量子催眠";
  assert.ok(hasCode(validateSceneSpec(outOfTaxonomy), "invalid_enum"));
});

test("FinalSelection 必须绑定候选快照，候选集外、哈希错误、重复和超过三个均被拒绝", () => {
  const allowedCandidateIds = ["BVAllowed001", "BVAllowed002", "BVAllowed003", "BVAllowed004"];
  const valid = makeFinalSelection(allowedCandidateIds);
  assert.deepEqual(validateFinalSelection(valid, { allowedCandidateIds }), []);

  const outside = structuredClone(valid);
  outside.selections[0].video_id = "BVOutside001";
  assert.ok(hasCode(validateFinalSelection(outside, { allowedCandidateIds }), "candidate_outside_snapshot"));

  const wrongHash = { ...structuredClone(valid), candidate_snapshot_hash: "0".repeat(64) };
  assert.ok(hasCode(validateFinalSelection(wrongHash, { allowedCandidateIds }), "snapshot_mismatch"));

  const noContext = validateFinalSelection(valid);
  assert.ok(hasCode(noContext, "missing_validation_context"));

  const tooMany = structuredClone(valid);
  tooMany.selections = [1, 2, 3, 4].map((rank) => ({
    rank,
    video_id: allowedCandidateIds[rank - 1],
    reason: "测试",
    evidence_ref_ids: [CANDIDATE_REF.ref_id]
  }));
  assert.ok(hasCode(validateFinalSelection(tooMany, { allowedCandidateIds }), "too_many_items"));
});

test("RecommendationState 是最小共享状态，不包含完整画像或观看历史", () => {
  const state = createRecommendationState({
    runId: "run_stage2",
    requestId: "req_stage2",
    now: GENERATED_AT,
    validUntil: VALID_UNTIL,
    evidenceRefs: [CANDIDATE_REF],
    inputVersions: {
      content_pool: "pool-v4:abc",
      profile: "profile-v3:def",
      feedback_state: "feedback-v3:ghi",
      scene_source: "scene-v2:jkl"
    }
  });
  assert.deepEqual(validateRecommendationState(state), []);
  assert.equal(state.schema_version, HERMES_CONTRACT_SCHEMA_VERSION);
  assert.deepEqual(state.eligible_candidate_ids, []);
  assert.equal(JSON.stringify(state).includes("interest_weights"), false);
  assert.equal(JSON.stringify(state).includes("watch_history"), false);

  const polluted = { ...structuredClone(state), watch_history: [{ title: "隐私数据" }] };
  const errors = validateRecommendationState(polluted);
  assert.ok(hasCode(errors, "sensitive_field"));
  assert.ok(hasCode(errors, "unknown_field"));
});

test("五类非法输出都有确定性降级，且不会从非法值复制标识或候选", () => {
  const invalid = { schema_version: "broken", api_key: "should-not-survive" };

  const content = resolveContentAnalysisPatch(invalid, {
    videoId: "BVSafeFallback",
    baseContentVersion: "pool-v4",
    now: GENERATED_AT,
    validUntil: VALID_UNTIL,
    evidenceRefs: [VIDEO_REF]
  });
  assert.equal(content.accepted, false);
  assert.equal(content.fallback_action, "keep_existing_tags");
  assert.equal(content.output.video_id, "BVSafeFallback");
  assert.ok(Object.values(content.output.changes).every((item) => item === null));
  assert.deepEqual(validateContentAnalysisPatch(content.output), []);

  const profile = resolveProfilePatch(invalid, {
    profileId: "profile_safe",
    baseProfileVersion: "profile-v3",
    now: GENERATED_AT,
    validUntil: VALID_UNTIL,
    evidenceRefs: [PROFILE_REF]
  });
  assert.equal(profile.fallback_action, "keep_existing_profile");
  assert.deepEqual(profile.output.operations, []);
  assert.deepEqual(validateProfilePatch(profile.output), []);

  const scene = resolveSceneSpec(invalid, {
    fallbackSceneCard: sceneCards[0],
    now: GENERATED_AT,
    validUntil: VALID_UNTIL,
    evidenceRefs: [USER_REF]
  });
  assert.equal(scene.fallback_action, "use_preset_scene");
  assert.equal(scene.output.scene_type, "preset_fallback");
  assert.deepEqual(validateSceneSpec(scene.output), []);

  const allowedCandidateIds = ["BVAllowed001", "BVAllowed002"];
  const selection = resolveFinalSelection(invalid, {
    requestId: "req_stage2",
    allowedCandidateIds,
    fallbackCandidateIds: ["BVOutside001", "BVAllowed002"],
    now: GENERATED_AT,
    validUntil: VALID_UNTIL,
    evidenceRefs: [CANDIDATE_REF]
  });
  assert.equal(selection.fallback_action, "use_deterministic_candidate");
  assert.deepEqual(selection.output.selections.map((item) => item.video_id), ["BVAllowed002"]);
  assert.deepEqual(validateFinalSelection(selection.output, { allowedCandidateIds }), []);

  const state = resolveRecommendationState(invalid, {
    runId: "run_safe",
    requestId: "req_safe",
    now: GENERATED_AT,
    validUntil: VALID_UNTIL,
    evidenceRefs: [CANDIDATE_REF]
  });
  assert.equal(state.fallback_action, "restart_from_safe_state");
  assert.equal(state.output.status, "degraded");
  assert.deepEqual(validateRecommendationState(state.output), []);
});

test("外部 Hermes 输出不能冒充确定性降级器，提示词版本可绑定到调用上下文", () => {
  const forged = makeContentPatch();
  forged.generated_by.runtime = "deterministic";
  forged.changes.topics = null;
  forged.changes.listenability = null;
  forged.field_confidence = [{
    field: "changes",
    status: "unknown",
    score: 0,
    evidence_ref_ids: [VIDEO_REF.ref_id]
  }];
  assert.deepEqual(validateContentAnalysisPatch(forged), []);

  const resolved = resolveContentAnalysisPatch(forged, {
    videoId: forged.video_id,
    baseContentVersion: forged.base_content_version,
    expectedPromptVersion: "task-012-content_analyst-v1",
    now: GENERATED_AT,
    validUntil: VALID_UNTIL,
    evidenceRefs: [VIDEO_REF]
  });
  assert.equal(resolved.accepted, false);
  assert.ok(hasCode(resolved.validation_errors, "runtime_mismatch"));

  const stalePrompt = makeContentPatch();
  stalePrompt.generated_by.prompt_version = "stale-prompt-v0";
  const stale = resolveContentAnalysisPatch(stalePrompt, {
    videoId: stalePrompt.video_id,
    baseContentVersion: stalePrompt.base_content_version,
    expectedPromptVersion: "task-012-content_analyst-v1",
    now: GENERATED_AT,
    validUntil: VALID_UNTIL,
    evidenceRefs: [VIDEO_REF]
  });
  assert.equal(stale.accepted, false);
  assert.ok(hasCode(stale.validation_errors, "prompt_version_mismatch"));
});

test("没有合法候选或固定场景时降级为不推荐或请求补充，不跨边界猜测", () => {
  const invalid = { schema_version: "broken" };
  const selection = resolveFinalSelection(invalid, {
    requestId: "req_empty",
    allowedCandidateIds: [],
    fallbackCandidateIds: ["BVOutside001"],
    now: GENERATED_AT,
    validUntil: VALID_UNTIL,
    evidenceRefs: [CANDIDATE_REF]
  });
  assert.equal(selection.output.decision, "no_selection");
  assert.equal(selection.fallback_action, "no_recommendation");

  const scene = resolveSceneSpec(invalid, { now: GENERATED_AT });
  assert.equal(scene.output, null);
  assert.equal(scene.fallback_action, "request_user_clarification");
});

test("隐私闸门拒绝密钥、Cookie、完整观看历史和敏感属性推断字段", () => {
  const findings = validateHermesPayloadSafety({
    api_key: "sk-test",
    nested: {
      Cookie: "SESSDATA=secret",
      full_watch_history: [],
      sensitive_attributes: { health_status: "猜测" }
    }
  });
  assert.ok(findings.some((item) => item.path.endsWith(".api_key")));
  assert.ok(findings.some((item) => item.path.endsWith(".Cookie")));
  assert.ok(findings.some((item) => item.path.endsWith(".full_watch_history")));
  assert.ok(findings.some((item) => item.path.endsWith(".sensitive_attributes")));
  assert.deepEqual(validateHermesPayloadSafety({
    profile_summary: "偏好科技和知识讲解。",
    aggregated_feedback: { like_count: 3 },
    evidence_refs: [PROFILE_REF]
  }), []);
});

test("Hermes 阶段 2 实机冒烟入口只输出 JSON，七项契约检查全绿", () => {
  const result = spawnSync(process.execPath, ["tools/hermes-contract-smoke.mjs"], {
    cwd: new URL("..", import.meta.url),
    encoding: "utf8"
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const output = JSON.parse(result.stdout);
  assert.equal(output.passed, true);
  assert.equal(Object.keys(output.checks).length, 7);
  assert.ok(Object.values(output.checks).every(Boolean));
});

function makeContentPatch() {
  return {
    ...common("ContentAnalysisPatch", "content_analyst", [VIDEO_REF], ["topics", "listenability"]),
    video_id: "BV1Contract01",
    base_content_version: "pool-v4:abc",
    changes: {
      topics: ["科技", "AI"],
      content_types: null,
      creator_styles: null,
      information_density: null,
      listenability: "high",
      visual_dependency: null,
      emotional_intensity: null,
      pace: null,
      suitable_scenes: null
    },
    change_reason: "公开视频标题和简介支持科技主题，可听性仍只做保守判断。"
  };
}

function makeProfilePatch() {
  return {
    ...common("ProfilePatch", "profile_curator", [PROFILE_REF], ["op_ai"]),
    profile_id: "profile_tech",
    base_profile_version: "profile-v3:def",
    operations: [{
      operation_id: "op_ai",
      operation: "adjust_interest_weight",
      scope: "global",
      scene_id: null,
      group: "topics",
      key: "AI",
      numeric_value: 0.05,
      level_value: null,
      effective_until: "2026-08-24T08:00:00.000Z",
      explanation: "聚合后的近期正向证据支持小幅增加，不覆盖手动设置。",
      evidence_ref_ids: [PROFILE_REF.ref_id]
    }],
    patch_explanation: "只提出单项、可撤销且受限幅保护的变化。"
  };
}

function makeSceneSpec() {
  return {
    ...common("SceneSpec", "scene_compiler", [USER_REF], [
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
    ]),
    scene_id: "scene_temp_commute",
    scene_type: "temporary",
    name: "临时通勤",
    short_description: "移动途中主要靠听获取科技资讯。",
    intent: "在不持续看屏幕时获取适量信息。",
    context: {
      attention_mode: "partial",
      screen_availability: "occasional",
      desired_outcome: "informed"
    },
    soft_preferences: {
      topics: [{ value: "科技", weight: 1 }],
      content_types: [{ value: "资讯解读", weight: 0.9 }],
      creator_styles: [{ value: "严谨理性", weight: 0.8 }],
      duration_minutes: { min: 10, max: 45 },
      information_density: "high",
      minimum_listenability: "high",
      maximum_visual_dependency: "low",
      maximum_emotional_intensity: "medium",
      pace: ["steady"]
    },
    hard_constraints: {
      excluded_topics: ["搞笑"],
      excluded_content_types: ["高能混剪"],
      minimum_quality: 0.55
    },
    ranking_weights: {
      user_profile: 0.3,
      scene_fit: 0.45,
      quality: 0.12,
      freshness: 0.06,
      novelty: 0.07
    },
    assumptions: [{
      field: "context.screen_availability",
      assumed_value: "occasional",
      reason: "用户描述为通勤，按不能持续观看屏幕保守处理。",
      evidence_ref_ids: [USER_REF.ref_id]
    }]
  };
}

function makeFinalSelection(allowedCandidateIds) {
  return {
    ...common("FinalSelection", "final_curator", [CANDIDATE_REF], [`selection:${allowedCandidateIds[0]}`]),
    request_id: "req_stage2",
    candidate_snapshot_hash: hashCandidateIds(allowedCandidateIds),
    decision: "selected",
    selections: [{
      rank: 1,
      video_id: allowedCandidateIds[0],
      reason: "在合法候选中最符合当前场景。",
      evidence_ref_ids: [CANDIDATE_REF.ref_id]
    }],
    decision_reason: "默认只推荐一个。"
  };
}

function common(contractType, role, evidenceRefs, confidenceFields) {
  return {
    schema_version: HERMES_CONTRACT_SCHEMA_VERSION,
    contract_type: contractType,
    generated_by: {
      runtime: "hermes",
      role,
      prompt_version: `task-012-${role}-v1`
    },
    evidence_refs: structuredClone(evidenceRefs),
    field_confidence: confidenceFields.map((field) => ({
      field,
      status: "known",
      score: 0.9,
      evidence_ref_ids: evidenceRefs.map((item) => item.ref_id)
    })),
    generated_at: GENERATED_AT,
    valid_until: VALID_UNTIL,
    fallback_reasons: [],
    review_reasons: []
  };
}

function hasCode(errors, code) {
  return errors.some((item) => item.code === code);
}
