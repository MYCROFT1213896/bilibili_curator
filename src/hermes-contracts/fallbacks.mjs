import {
  EVIDENCE_KINDS,
  HERMES_CONTRACT_SCHEMA_VERSION,
  HERMES_CONTRACT_TYPES,
  HERMES_ROLES
} from "./schemas.mjs";
import {
  hashCandidateIds,
  validateHermesPayloadSafety,
  validateContentAnalysisPatch,
  validateFinalSelection,
  validateProfilePatch,
  validateRecommendationState,
  validateSceneSpec
} from "./validators.mjs";

const FALLBACK_VERSION = "task-012-stage2-fallback-v1";
const NODE_NAMES = Object.freeze([
  "scene_compiler",
  "content_analyst",
  "profile_curator",
  "hard_filter",
  "recall",
  "final_curator"
]);
const SCENE_CONFIDENCE_FIELDS = Object.freeze([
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
]);

export function resolveContentAnalysisPatch(value, context = {}) {
  const errors = validateContentAnalysisPatch(value, {
    expectedRuntime: "hermes",
    expectedPromptVersion: context.expectedPromptVersion
  });
  if (errors.length === 0) return accepted(value);
  let output = null;
  if (context.videoId && context.baseContentVersion) {
    try {
      const fallback = createContentAnalysisFallback(context, errors);
      if (validateContentAnalysisPatch(fallback).length === 0) output = fallback;
    } catch {
      output = null;
    }
  }
  return rejected(output, errors, "keep_existing_tags");
}

export function resolveProfilePatch(value, context = {}) {
  const errors = validateProfilePatch(value, {
    expectedRuntime: "hermes",
    expectedPromptVersion: context.expectedPromptVersion
  });
  if (errors.length === 0) return accepted(value);
  let output = null;
  if (context.profileId && context.baseProfileVersion) {
    try {
      const fallback = createProfileFallback(context, errors);
      if (validateProfilePatch(fallback).length === 0) output = fallback;
    } catch {
      output = null;
    }
  }
  return rejected(output, errors, "keep_existing_profile");
}

export function resolveSceneSpec(value, context = {}) {
  const errors = validateSceneSpec(value, {
    expectedRuntime: "hermes",
    expectedPromptVersion: context.expectedPromptVersion
  });
  if (errors.length === 0) return accepted(value);
  if (!context.fallbackSceneCard) return rejected(null, errors, "request_user_clarification");
  try {
    const output = createSceneSpecFallback(context.fallbackSceneCard, context, errors);
    const fallbackErrors = validateSceneSpec(output);
    if (fallbackErrors.length > 0) {
      return rejected(null, [...errors, ...fallbackErrors], "request_user_clarification");
    }
    return rejected(output, errors, "use_preset_scene");
  } catch {
    return rejected(null, errors, "request_user_clarification");
  }
}

export function resolveFinalSelection(value, context = {}) {
  const errors = validateFinalSelection(value, {
    ...context,
    expectedRuntime: "hermes",
    expectedPromptVersion: context.expectedPromptVersion
  });
  if (errors.length === 0) return accepted(value);
  let output;
  try {
    output = createFinalSelectionFallback(context, errors);
  } catch {
    return rejected(null, errors, "no_recommendation");
  }
  const fallbackErrors = validateFinalSelection(output, context);
  if (fallbackErrors.length > 0) {
    return rejected(null, [...errors, ...fallbackErrors], "no_recommendation");
  }
  return rejected(output, errors, output.decision === "selected" ? "use_deterministic_candidate" : "no_recommendation");
}

export function resolveRecommendationState(value, context = {}) {
  const errors = validateRecommendationState(value);
  if (errors.length === 0) return accepted(value);
  let output;
  try {
    output = createRecommendationState({
      ...context,
      status: "degraded",
      fallbackReasons: reasonsFromErrors(errors),
      nodeStatus: createNodeStatuses(context.now, "skipped", "state_validation_failed")
    });
  } catch {
    return rejected(null, errors, "restart_from_safe_state");
  }
  return rejected(output, errors, "restart_from_safe_state");
}

export function createRecommendationState(context = {}) {
  const now = toIso(context.now ?? new Date());
  const evidenceRefs = normalizeEvidenceRefs(context.evidenceRefs, now, "state");
  const output = {
    ...commonFields(
      HERMES_CONTRACT_TYPES.RECOMMENDATION_STATE,
      HERMES_ROLES.ORCHESTRATOR,
      now,
      context.validUntil,
      evidenceRefs,
      ["state"],
      context.fallbackReasons ?? [],
      context.reviewReasons ?? []
    ),
    run_id: requiredText(context.runId, "runId"),
    request_id: requiredText(context.requestId, "requestId"),
    status: context.status ?? "initialized",
    input_versions: {
      content_pool: String(context.inputVersions?.content_pool ?? "unknown"),
      profile: String(context.inputVersions?.profile ?? "unknown"),
      feedback_state: String(context.inputVersions?.feedback_state ?? "unknown"),
      scene_source: String(context.inputVersions?.scene_source ?? "unknown")
    },
    scene_spec: null,
    content_analysis_patches: [],
    profile_patch: null,
    eligible_candidate_ids: [],
    review_candidate_ids: [],
    final_selection: null,
    node_status: context.nodeStatus ?? createNodeStatuses(now)
  };
  const errors = validateRecommendationState(output);
  if (errors.length > 0) {
    const first = errors[0];
    throw new TypeError(`无法创建 RecommendationState：${first.path}/${first.code}`);
  }
  return output;
}

export function createContentAnalysisFallback(context, validationErrors = []) {
  const now = toIso(context.now ?? new Date());
  const evidenceRefs = normalizeEvidenceRefs(context.evidenceRefs, now, "content");
  return {
    ...commonFields(
      HERMES_CONTRACT_TYPES.CONTENT_ANALYSIS_PATCH,
      HERMES_ROLES.CONTENT_ANALYST,
      now,
      context.validUntil,
      evidenceRefs,
      ["changes"],
      reasonsFromErrors(validationErrors),
      ["保留现有标签，等待后续内容复审。"]
    ),
    video_id: requiredText(context.videoId, "videoId"),
    base_content_version: requiredText(context.baseContentVersion, "baseContentVersion"),
    changes: {
      topics: null,
      content_types: null,
      creator_styles: null,
      information_density: null,
      listenability: null,
      visual_dependency: null,
      emotional_intensity: null,
      pace: null,
      suitable_scenes: null
    },
    change_reason: "Hermes 输出未通过校验；确定性降级为无副作用补丁。"
  };
}

export function createProfileFallback(context, validationErrors = []) {
  const now = toIso(context.now ?? new Date());
  const evidenceRefs = normalizeEvidenceRefs(context.evidenceRefs, now, "profile");
  return {
    ...commonFields(
      HERMES_CONTRACT_TYPES.PROFILE_PATCH,
      HERMES_ROLES.PROFILE_CURATOR,
      now,
      context.validUntil,
      evidenceRefs,
      ["operations"],
      reasonsFromErrors(validationErrors),
      ["画像保持不变，等待更多聚合证据或用户明确修正。"]
    ),
    profile_id: requiredText(context.profileId, "profileId"),
    base_profile_version: requiredText(context.baseProfileVersion, "baseProfileVersion"),
    operations: [],
    patch_explanation: "Hermes 输出未通过校验；不修改现有画像。"
  };
}

export function createSceneSpecFallback(sceneCard, context = {}, validationErrors = []) {
  const now = toIso(context.now ?? new Date());
  const evidenceRefs = normalizeEvidenceRefs(context.evidenceRefs, now, "scene");
  const preferences = sceneCard?.preferences ?? {};
  const output = {
    ...commonFields(
      HERMES_CONTRACT_TYPES.SCENE_SPEC,
      HERMES_ROLES.SCENE_COMPILER,
      now,
      context.validUntil,
      evidenceRefs,
      SCENE_CONFIDENCE_FIELDS,
      reasonsFromErrors(validationErrors),
      []
    ),
    scene_id: requiredText(sceneCard?.scene_id, "fallbackSceneCard.scene_id"),
    scene_type: "preset_fallback",
    name: requiredText(sceneCard?.name, "fallbackSceneCard.name"),
    short_description: requiredText(sceneCard?.short_description, "fallbackSceneCard.short_description"),
    intent: requiredText(sceneCard?.intent, "fallbackSceneCard.intent"),
    context: structuredClone(sceneCard.context),
    soft_preferences: {
      topics: weightMapToArray(preferences.topics),
      content_types: weightMapToArray(preferences.content_types),
      creator_styles: weightMapToArray(preferences.creator_styles),
      duration_minutes: structuredClone(preferences.duration_minutes),
      information_density: preferences.information_density,
      minimum_listenability: preferences.minimum_listenability,
      maximum_visual_dependency: preferences.maximum_visual_dependency,
      maximum_emotional_intensity: preferences.maximum_emotional_intensity,
      pace: [...(preferences.pace ?? [])]
    },
    hard_constraints: {
      excluded_topics: [...(sceneCard.hard_constraints?.excluded_topics ?? [])],
      excluded_content_types: [...(sceneCard.hard_constraints?.excluded_content_types ?? [])],
      minimum_quality: sceneCard.hard_constraints?.minimum_quality
    },
    ranking_weights: structuredClone(sceneCard.ranking_weights),
    assumptions: []
  };
  return output;
}

export function createFinalSelectionFallback(context = {}, validationErrors = []) {
  const now = toIso(context.now ?? new Date());
  const allowedCandidateIds = Array.isArray(context.allowedCandidateIds) ? context.allowedCandidateIds : [];
  const allowed = new Set(allowedCandidateIds);
  const fallbackVideoId = (context.fallbackCandidateIds ?? []).find((videoId) => allowed.has(videoId)) ?? null;
  const evidenceRefs = normalizeEvidenceRefs(context.evidenceRefs, now, "selection");
  const snapshotHash = context.candidateSnapshotHash ?? hashCandidateIds(allowedCandidateIds);
  return {
    ...commonFields(
      HERMES_CONTRACT_TYPES.FINAL_SELECTION,
      HERMES_ROLES.FINAL_CURATOR,
      now,
      context.validUntil,
      evidenceRefs,
      [fallbackVideoId ? `selection:${fallbackVideoId}` : "selection"],
      reasonsFromErrors(validationErrors),
      fallbackVideoId ? [] : ["当前候选集没有可用的确定性回退项。"]
    ),
    request_id: requiredText(context.requestId, "requestId"),
    candidate_snapshot_hash: snapshotHash,
    decision: fallbackVideoId ? "selected" : "no_selection",
    selections: fallbackVideoId
      ? [{
          rank: 1,
          video_id: fallbackVideoId,
          reason: "Hermes 终选无效，使用本次候选快照中的确定性回退首选。",
          evidence_ref_ids: [evidenceRefs[0].ref_id]
        }]
      : [],
    decision_reason: fallbackVideoId
      ? "已拦截非法或不完整的 Hermes 输出，并执行候选集内确定性回退。"
      : "已拦截非法或不完整的 Hermes 输出；没有合法回退候选，因此不推荐。"
  };
}

function commonFields(contractType, role, now, validUntil, evidenceRefs, confidenceFields, fallbackReasons, reviewReasons) {
  return {
    schema_version: HERMES_CONTRACT_SCHEMA_VERSION,
    contract_type: contractType,
    generated_by: {
      runtime: "deterministic",
      role,
      prompt_version: FALLBACK_VERSION
    },
    evidence_refs: evidenceRefs,
    field_confidence: confidenceFields.map((field) => ({
      field,
      status: field === "state" ? "known" : "unknown",
      score: field === "state" ? 1 : 0,
      evidence_ref_ids: [evidenceRefs[0].ref_id]
    })),
    generated_at: now,
    valid_until: toIso(validUntil ?? new Date(Date.parse(now) + 30 * 60 * 1000)),
    fallback_reasons: fallbackReasons,
    review_reasons: reviewReasons
  };
}

function normalizeEvidenceRefs(value, now, suffix) {
  if (Array.isArray(value) && value.length > 0 && value.every(isSafeEvidenceReference)) return structuredClone(value);
  return [{
    ref_id: `rule:${suffix}-fallback-v1`,
    kind: "deterministic_rule",
    source_version: FALLBACK_VERSION,
    observed_at: now
  }];
}

function reasonsFromErrors(errors) {
  const reasons = [...new Set((errors ?? []).map((item) => `${item.path}/${item.code}`))].slice(0, 20);
  return reasons.length > 0 ? reasons.map((item) => `校验失败：${item}`.slice(0, 160)) : ["Hermes 节点不可用。"];
}

function weightMapToArray(value) {
  return Object.entries(value ?? {})
    .map(([item, weight]) => ({ value: item, weight }))
    .sort((left, right) => right.weight - left.weight || left.value.localeCompare(right.value, "zh-CN"));
}

function createNodeStatuses(nowInput, status = "pending", fallbackReason = null) {
  const now = toIso(nowInput ?? new Date());
  return NODE_NAMES.map((node) => ({
    node,
    status,
    version: FALLBACK_VERSION,
    started_at: null,
    completed_at: status === "pending" ? null : now,
    fallback_reason: fallbackReason
  }));
}

function isSafeEvidenceReference(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.keys(value).some((key) => !["ref_id", "kind", "source_version", "observed_at"].includes(key))) return false;
  if (!/^[a-z][a-z0-9_-]{1,31}:[A-Za-z0-9._-]{1,128}$/.test(value.ref_id ?? "")) return false;
  if (!EVIDENCE_KINDS.includes(value.kind)) return false;
  if (typeof value.source_version !== "string" || value.source_version.length < 1 || value.source_version.length > 120) return false;
  const observedAt = Date.parse(value.observed_at);
  if (typeof value.observed_at !== "string" || !Number.isFinite(observedAt)
    || new Date(observedAt).toISOString() !== value.observed_at) return false;
  return validateHermesPayloadSafety(value).length === 0;
}

function accepted(value) {
  return {
    accepted: true,
    output: structuredClone(value),
    validation_errors: [],
    fallback_action: null
  };
}

function rejected(output, errors, fallbackAction) {
  return {
    accepted: false,
    output,
    validation_errors: structuredClone(errors),
    fallback_action: fallbackAction
  };
}

function requiredText(value, field) {
  const normalized = String(value ?? "").trim();
  if (!normalized) throw new TypeError(`${field} 不能为空`);
  return normalized;
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间必须是有效日期");
  return date.toISOString();
}
