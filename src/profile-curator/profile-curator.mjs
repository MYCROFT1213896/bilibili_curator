import { createHash, randomUUID } from "node:crypto";
import {
  EVIDENCE_REFERENCE_SCHEMA,
  PROFILE_PATCH_SCHEMA,
  validateContractStructure,
  validateHermesPayloadSafety,
  validateProfilePatch
} from "../hermes-contracts/index.mjs";
import { CONTENT_TYPES, CREATOR_STYLES, TOPICS } from "../recommendation-core/taxonomy.mjs";
import { ORDINAL_LEVELS } from "../recommendation-core/schema.mjs";
import {
  composeInterestWeights,
  emptyWeightGroups,
  migrateProfileToV3,
  validateProfileV3
} from "../user-memory/profile-schema.mjs";
import {
  toProfileEvidenceSummary,
  validateBehaviorEvidenceBatch
} from "../data-readiness/index.mjs";

export const PROFILE_CURATOR_SCHEMA_VERSION = "1.0";
export const PROFILE_CURATOR_PROMPT_VERSION = "task-014-profile-curator-v2";
export const PROFILE_CURATOR_REQUEST_TTL_MINUTES = 30;
export const PROFILE_CURATOR_RESULT_TTL_DAYS = 7;
export const PROFILE_CURATOR_MAX_EVIDENCE_SUMMARIES = 12;

export const PROFILE_CURATOR_EVIDENCE_KINDS = Object.freeze([
  "aggregated_behavior",
  "aggregated_feedback",
  "user_request",
  "deterministic_rule"
]);

const WEIGHT_GROUPS = Object.freeze(["topics", "content_types", "creator_styles"]);
const CONSUMPTION_KEYS = Object.freeze([
  "information_density",
  "minimum_listenability",
  "maximum_visual_dependency",
  "maximum_emotional_intensity"
]);

export function createBootstrapProfile(profileId, options = {}) {
  const now = toIso(options.now ?? new Date());
  const normalizedProfileId = cleanText(profileId);
  if (!/^[0-9A-Za-z_-]{1,120}$/.test(normalizedProfileId)) {
    throw new TypeError("初始化画像需要合法的 profile_id");
  }
  return migrateProfileToV3({
    schema_version: "2.0",
    profile_id: normalizedProfileId,
    name: "真实用户画像",
    description: "等待 Hermes 根据用户授权的精选行为证据生成初始画像。",
    interest_weights: emptyWeightGroups(),
    consumption_preferences: {
      duration_minutes: { min: 8, max: 90 },
      information_density: "medium",
      minimum_listenability: "low",
      maximum_visual_dependency: "very_high",
      maximum_emotional_intensity: "high",
      pace: ["relaxed", "steady", "fast"]
    },
    creator_affinity: {},
    avoidance: {
      topics: [],
      content_types: [],
      creator_styles: [],
      blocked_creators: []
    },
    exploration: {
      novelty_strength: 0.3,
      unfamiliar_creator_bonus: 0.05
    },
    profile_metadata: {
      bootstrap_source: "authorized_behavior_evidence",
      data_sources: [],
      watch_history_count: 0
    }
  }, { now });
}

export function deriveProfileVersion(value) {
  const profile = migrateForCurator(value);
  return `profile-v1-${sha256(stableStringify({
    profile_id: profile.profile_id,
    long_term_weights: profile.long_term_weights,
    short_term_weights: profile.short_term_weights,
    feedback_adjustments: profile.feedback_adjustments,
    manual_overrides: profile.manual_overrides,
    consumption_preferences: profile.consumption_preferences,
    creator_affinity: profile.creator_affinity,
    avoidance: profile.avoidance,
    scene_penalties: profile.profile_metadata?.scene_penalties ?? {},
    curator_scene_avoidance: profile.profile_metadata?.curator_scene_avoidance ?? {}
  }))}`;
}

export function buildProfileCuratorRequest(input = {}) {
  const now = toIso(input.now ?? new Date());
  const profile = migrateForCurator(input.profile, now);
  const baseProfileVersion = deriveProfileVersion(profile);
  const responseDueAt = toIso(input.responseDueAt
    ?? new Date(Date.parse(now) + PROFILE_CURATOR_REQUEST_TTL_MINUTES * 60 * 1000));
  const resultValidUntil = toIso(input.resultValidUntil
    ?? new Date(Date.parse(now) + PROFILE_CURATOR_RESULT_TTL_DAYS * 86_400_000));
  assertTimeWindow(now, responseDueAt, resultValidUntil);
  const behaviorEvidenceBatch = normalizeBehaviorEvidenceBatch(
    input.behaviorEvidenceBatch,
    profile.profile_id
  );
  const evidenceSummaries = normalizeEvidenceSummaries([
    ...(input.evidenceSummaries ?? []),
    ...(behaviorEvidenceBatch ? [toProfileEvidenceSummary(behaviorEvidenceBatch)] : [])
  ], now);
  if (evidenceSummaries.length === 0) {
    throw new TypeError("画像策展至少需要一项聚合行为、聚合反馈、用户当前请求或确定性规则证据");
  }
  const profileRef = {
    ref_id: `profile_summary:${baseProfileVersion.replace(/^profile-v1-/, "")}`,
    kind: "profile_summary",
    source_version: baseProfileVersion,
    observed_at: now
  };
  const evidenceRefs = [
    profileRef,
    ...evidenceSummaries.map(({ ref_id, kind, source_version, observed_at }) => ({
      ref_id,
      kind,
      source_version,
      observed_at
    }))
  ];
  const allowedSceneIds = uniqueStrings(input.allowedSceneIds ?? []);
  const allowedCreatorKeys = uniqueStrings([
    ...Object.keys(profile.creator_affinity ?? {}),
    ...(input.allowedCreatorKeys ?? [])
  ]).slice(0, 50);
  const request = {
    schema_version: PROFILE_CURATOR_SCHEMA_VERSION,
    request_id: safeIdentifier(input.requestId ?? `req_profile_${randomUUID()}`, "requestId"),
    profile_id: profile.profile_id,
    base_profile_version: baseProfileVersion,
    created_at: now,
    response_due_at: responseDueAt,
    result_valid_until: resultValidUntil,
    role: "profile_curator",
    prompt_version: PROFILE_CURATOR_PROMPT_VERSION,
    execution_mode: "shadow",
    formal_refresh_allowed: false,
    allowed_scene_ids: allowedSceneIds,
    allowed_creator_keys: allowedCreatorKeys,
    evidence_refs: evidenceRefs,
    hermes_input: {
      current_profile: profileSummary(profile, profileRef.ref_id),
      evidence_summaries: evidenceSummaries.map((item) => ({
        evidence_ref_id: item.ref_id,
        kind: item.kind,
        summary: item.summary
      })),
      ...(behaviorEvidenceBatch
        ? { behavior_evidence_batch: structuredClone(behaviorEvidenceBatch) }
        : {}),
      protected_fields: {
        manual_overrides: flattenManualOverrides(profile.manual_overrides),
        user_avoidance: flattenAvoidance(profile.avoidance)
      },
      vocabulary: {
        topics: TOPICS,
        content_types: CONTENT_TYPES,
        creator_styles: CREATOR_STYLES,
        ordinal_levels: ORDINAL_LEVELS,
        consumption_keys: CONSUMPTION_KEYS,
        scene_ids: allowedSceneIds,
        creator_keys: allowedCreatorKeys
      },
      adoption_gate: {
        deployment_readiness_required: true,
        minimum_candidate_score: 0.8,
        minimum_improvement: 0.1,
        product_approval_required: true,
        current_mode: "shadow"
      }
    },
    output_schema: PROFILE_PATCH_SCHEMA,
    instructions: profileCuratorInstructions({
      profile,
      baseProfileVersion,
      evidenceRefs,
      hasBehaviorEvidenceBatch: Boolean(behaviorEvidenceBatch),
      responseDueAt,
      resultValidUntil
    })
  };
  const safetyErrors = validateHermesPayloadSafety(request.hermes_input);
  if (safetyErrors.length > 0) {
    const first = safetyErrors[0];
    throw new TypeError(`画像策展输入包含禁止字段：${first.path}/${first.code}`);
  }
  return structuredClone(request);
}

export function validateProfileCuratorRequest(value) {
  const errors = [];
  if (value?.schema_version !== PROFILE_CURATOR_SCHEMA_VERSION) errors.push(error("schema_version", "invalid_schema"));
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(value?.request_id ?? "")) errors.push(error("request_id", "invalid_identifier"));
  if (!cleanText(value?.profile_id)) errors.push(error("profile_id", "missing"));
  if (!/^profile-v1-[a-f0-9]{64}$/.test(value?.base_profile_version ?? "")) {
    errors.push(error("base_profile_version", "invalid_profile_version"));
  }
  if (value?.role !== "profile_curator") errors.push(error("role", "invalid_role"));
  if (value?.prompt_version !== PROFILE_CURATOR_PROMPT_VERSION) errors.push(error("prompt_version", "invalid_prompt_version"));
  if (value?.execution_mode !== "shadow" || value?.formal_refresh_allowed !== false) {
    errors.push(error("execution_mode", "formal_refresh_not_allowed_in_request"));
  }
  for (const field of ["created_at", "response_due_at", "result_valid_until"]) {
    if (!isCanonicalIso(value?.[field])) errors.push(error(field, "invalid_datetime"));
  }
  validateRequestTimeWindow(value, errors);
  if (!Array.isArray(value?.allowed_scene_ids)
    || value.allowed_scene_ids.some((item) => !cleanText(item))
    || new Set(value.allowed_scene_ids).size !== value.allowed_scene_ids.length) {
    errors.push(error("allowed_scene_ids", "invalid_scene_ids"));
  }
  if (!Array.isArray(value?.allowed_creator_keys)
    || value.allowed_creator_keys.length > 50
    || value.allowed_creator_keys.some((item) => !cleanText(item))
    || new Set(value.allowed_creator_keys).size !== value.allowed_creator_keys.length) {
    errors.push(error("allowed_creator_keys", "invalid_creator_keys"));
  }
  if (value?.output_schema !== PROFILE_PATCH_SCHEMA
    && JSON.stringify(value?.output_schema) !== JSON.stringify(PROFILE_PATCH_SCHEMA)) {
    errors.push(error("output_schema", "schema_mismatch"));
  }

  const evidenceIds = new Set();
  let profileSummaryCount = 0;
  if (!Array.isArray(value?.evidence_refs) || value.evidence_refs.length < 2) {
    errors.push(error("evidence_refs", "insufficient_evidence"));
  } else {
    for (let index = 0; index < value.evidence_refs.length; index += 1) {
      const reference = value.evidence_refs[index];
      for (const finding of validateContractStructure(reference, EVIDENCE_REFERENCE_SCHEMA)) {
        errors.push(prefixSchemaError(finding, `evidence_refs.${index}`));
      }
      if (evidenceIds.has(reference?.ref_id)) errors.push(error(`evidence_refs.${index}.ref_id`, "duplicate"));
      evidenceIds.add(reference?.ref_id);
      if (reference?.kind === "profile_summary") profileSummaryCount += 1;
      else if (!PROFILE_CURATOR_EVIDENCE_KINDS.includes(reference?.kind)) {
        errors.push(error(`evidence_refs.${index}.kind`, "invalid_evidence_kind"));
      }
    }
  }
  if (profileSummaryCount !== 1) errors.push(error("evidence_refs", "profile_summary_required"));
  if (value?.hermes_input?.current_profile?.profile_id !== value?.profile_id) {
    errors.push(error("hermes_input.current_profile.profile_id", "profile_id_mismatch"));
  }
  if (!evidenceIds.has(value?.hermes_input?.current_profile?.evidence_ref_id)) {
    errors.push(error("hermes_input.current_profile.evidence_ref_id", "unknown_evidence_ref"));
  }
  const summaries = value?.hermes_input?.evidence_summaries;
  if (!Array.isArray(summaries) || summaries.length !== Math.max(0, (value?.evidence_refs?.length ?? 0) - 1)) {
    errors.push(error("hermes_input.evidence_summaries", "evidence_summary_mismatch"));
  }
  for (let index = 0; index < (summaries?.length ?? 0); index += 1) {
    const summary = summaries[index];
    const reference = value.evidence_refs.find((item) => item?.ref_id === summary?.evidence_ref_id);
    if (!reference) errors.push(error(`hermes_input.evidence_summaries.${index}.evidence_ref_id`, "unknown_evidence_ref"));
    if (!PROFILE_CURATOR_EVIDENCE_KINDS.includes(summary?.kind) || reference?.kind !== summary?.kind) {
      errors.push(error(`hermes_input.evidence_summaries.${index}.kind`, "evidence_kind_mismatch"));
    }
    if (!cleanText(summary?.summary) || summary.summary.length > 1200) {
      errors.push(error(`hermes_input.evidence_summaries.${index}.summary`, "invalid_summary"));
    }
  }
  if (value?.hermes_input?.behavior_evidence_batch !== undefined) {
    const batch = value.hermes_input.behavior_evidence_batch;
    for (const finding of validateBehaviorEvidenceBatch(batch)) {
      errors.push(prefixSchemaError(finding, "hermes_input.behavior_evidence_batch"));
    }
    if (batch?.profile_id !== value?.profile_id) {
      errors.push(error("hermes_input.behavior_evidence_batch.profile_id", "profile_id_mismatch"));
    }
    const summary = (summaries ?? []).find((item) => {
      const reference = value.evidence_refs.find((entry) => entry?.ref_id === item?.evidence_ref_id);
      return reference?.source_version === `${batch?.policy_version}:${batch?.batch_id}`;
    });
    if (!summary) {
      errors.push(error(
        "hermes_input.behavior_evidence_batch",
        "matching_evidence_summary_required"
      ));
    }
  }
  for (const finding of validateHermesPayloadSafety(value?.hermes_input)) errors.push(finding);
  return uniqueErrors(errors);
}

export function validateProfileCuratorOutput(value, request) {
  const requestErrors = validateProfileCuratorRequest(request);
  if (requestErrors.length > 0) {
    return requestErrors.map((item) => ({ ...item, path: `$request.${item.path}` }));
  }
  const evidenceRefIds = request.evidence_refs.map((item) => item.ref_id);
  const errors = validateProfilePatch(value, {
    expectedRuntime: "hermes",
    expectedPromptVersion: request.prompt_version,
    expectedProfileId: request.profile_id,
    expectedBaseProfileVersion: request.base_profile_version,
    allowedEvidenceRefIds: evidenceRefIds,
    requiredEvidenceRefIds: evidenceRefIds,
    allowedSceneIds: request.allowed_scene_ids,
    allowedCreatorKeys: request.allowed_creator_keys
  });
  const expectedEvidence = new Map(request.evidence_refs.map((item) => [item.ref_id, item]));
  for (let index = 0; index < (value?.evidence_refs?.length ?? 0); index += 1) {
    const actual = value.evidence_refs[index];
    const expected = expectedEvidence.get(actual?.ref_id);
    if (expected && !sameEvidenceReference(actual, expected)) {
      errors.push(error(`evidence_refs.${index}`, "evidence_ref_mismatch"));
    }
  }
  if (isCanonicalIso(value?.generated_at)) {
    if (Date.parse(value.generated_at) < Date.parse(request.created_at)) {
      errors.push(error("generated_at", "before_request"));
    }
    if (Date.parse(value.generated_at) > Date.parse(request.response_due_at)) {
      errors.push(error("generated_at", "after_response_deadline"));
    }
  }
  if (isCanonicalIso(value?.valid_until)
    && Date.parse(value.valid_until) > Date.parse(request.result_valid_until)) {
    errors.push(error("valid_until", "exceeds_result_validity"));
  }
  validateOperationEvidence(value, request, errors);
  return uniqueErrors(errors);
}

export function resolveProfileCuratorReview(input = {}) {
  const now = toIso(input.now ?? new Date());
  const request = input.request;
  const profile = migrateForCurator(input.profile, now);
  const requestErrors = validateProfileCuratorRequest(request);
  const versionMatches = deriveProfileVersion(profile) === request?.base_profile_version;
  const boundaryErrors = [
    ...requestErrors,
    ...(!versionMatches ? [error("base_profile_version", "profile_changed_since_request")] : []),
    ...(versionMatches && !requestMatchesProfile(request, profile)
      ? [error("hermes_input.current_profile", "request_payload_mismatch")]
      : []),
    ...(requestErrors.length === 0
      && isCanonicalIso(request?.response_due_at)
      && Date.parse(now) > Date.parse(request.response_due_at)
      ? [error("response_due_at", "request_expired")]
      : []),
    ...(requestErrors.length === 0
      && isCanonicalIso(input.hermesOutput?.generated_at)
      && Date.parse(input.hermesOutput.generated_at) > Date.parse(now)
      ? [error("generated_at", "after_resolution_time")]
      : []),
    ...(requestErrors.length === 0
      && isCanonicalIso(input.hermesOutput?.valid_until)
      && Date.parse(input.hermesOutput.valid_until) < Date.parse(now)
      ? [error("valid_until", "result_expired")]
      : [])
  ];
  const outputErrors = boundaryErrors.length > 0
    ? boundaryErrors
    : validateProfileCuratorOutput(input.hermesOutput, request);
  const adoptionGate = evaluateProfileCuratorAdoptionGate(input.qualityGate);
  if (outputErrors.length > 0) {
    return {
      accepted: false,
      source: "existing_profile_fallback",
      profile,
      patch: null,
      audit_entry: null,
      adoption_gate: adoptionGate,
      execution_mode: "shadow",
      formal_refresh_allowed: false,
      validation_errors: structuredClone(outputErrors),
      fallback_action: "keep_existing_profile",
      writes_formal_profile: false
    };
  }
  const preview = applyProfileCuratorPatch(profile, input.hermesOutput, request, { now });
  return {
    accepted: true,
    source: "hermes",
    profile: preview.profile,
    patch: structuredClone(input.hermesOutput),
    audit_entry: preview.audit_entry,
    adoption_gate: adoptionGate,
    execution_mode: adoptionGate.formal_refresh_allowed ? "approved_preview" : "shadow",
    formal_refresh_allowed: adoptionGate.formal_refresh_allowed,
    validation_errors: [],
    fallback_action: null,
    writes_formal_profile: false
  };
}

export function evaluateProfileCuratorAdoptionGate(input = {}) {
  const baselineScore = finiteScore(input.baselineScore);
  const candidateScore = finiteScore(input.candidateScore);
  const minimumScore = finiteScore(input.minimumScore) ?? 0.8;
  const minimumImprovement = finiteScore(input.minimumImprovement) ?? 0.1;
  const deploymentReadinessReady = input.deploymentReadinessReady
    ?? input.realEvidenceReady
    ?? input.task011RealBaselineReady;
  const improvement = baselineScore === null || candidateScore === null
    ? null
    : round(candidateScore - baselineScore);
  const checks = {
    deployment_readiness_ready: deploymentReadinessReady === true,
    same_evaluation_set: input.sameEvaluationSet === true,
    candidate_score_passed: candidateScore !== null && candidateScore >= minimumScore,
    improvement_passed: improvement !== null && improvement >= minimumImprovement,
    product_approved: input.productApproved === true
  };
  return {
    baseline_score: baselineScore,
    candidate_score: candidateScore,
    improvement,
    minimum_score: minimumScore,
    minimum_improvement: minimumImprovement,
    compatibility: {
      legacy_task011_input_used: input.task011RealBaselineReady !== undefined
        && input.deploymentReadinessReady === undefined
        && input.realEvidenceReady === undefined
    },
    checks,
    formal_refresh_allowed: Object.values(checks).every(Boolean),
    reasons: Object.entries(checks).filter(([, passed]) => !passed).map(([name]) => name)
  };
}

export function applyProfileCuratorPatch(profileValue, patch, request, options = {}) {
  const now = toIso(options.now ?? new Date());
  const profile = migrateForCurator(profileValue, now);
  const patchId = derivePatchId(patch);
  const appliedIds = new Set(profile.profile_metadata?.curator_applied_patch_ids ?? []);
  if (appliedIds.has(patchId)) {
    return {
      profile,
      audit_entry: {
        patch_id: patchId,
        status: "already_applied",
        applied_at: now,
        before_profile_version: deriveProfileVersion(profile),
        after_profile_version: deriveProfileVersion(profile),
        operations: [],
        changes: [],
        patch: structuredClone(patch)
      }
    };
  }
  const errors = validateProfileCuratorOutput(patch, request);
  if (deriveProfileVersion(profile) !== request?.base_profile_version) {
    errors.push(error("base_profile_version", "profile_changed_since_request"));
  }
  if (isCanonicalIso(patch?.valid_until) && Date.parse(patch.valid_until) < Date.parse(now)) {
    errors.push(error("valid_until", "result_expired"));
  }
  if (errors.length > 0) {
    const first = errors[0];
    throw new TypeError(`画像补丁无法应用：${first.path}/${first.code}`);
  }
  const beforeProfileVersion = deriveProfileVersion(profile);
  const changes = [];
  const operationResults = [];
  for (const operation of patch.operations) {
    if (operation.effective_until && Date.parse(operation.effective_until) < Date.parse(now)) {
      operationResults.push({ operation_id: operation.operation_id, status: "expired" });
      continue;
    }
    const changed = applyOperation(profile, operation, changes);
    operationResults.push({
      operation_id: operation.operation_id,
      status: changed ? "applied" : "no_change",
      shadowed_by_manual_override: operation.operation === "adjust_interest_weight"
        && Object.hasOwn(profile.manual_overrides?.[operation.group] ?? {}, operation.key)
    });
  }
  profile.interest_weights = composeInterestWeights(profile);
  const validationErrors = validateProfileV3(profile);
  if (validationErrors.length > 0) {
    const first = validationErrors[0];
    throw new TypeError(`画像补丁产生非法 Profile v3：${first.field}/${first.code}`);
  }
  const afterProfileVersion = deriveProfileVersion(profile);
  const auditEntry = {
    patch_id: patchId,
    status: "applied_preview",
    applied_at: now,
    before_profile_version: beforeProfileVersion,
    after_profile_version: afterProfileVersion,
    evidence_ref_ids: patch.evidence_refs.map((item) => item.ref_id),
    operations: operationResults,
    changes,
    patch: structuredClone(patch)
  };
  profile.profile_metadata.curator_applied_patch_ids = [...appliedIds, patchId].slice(-500);
  profile.profile_metadata.curator_patch_audit = [
    ...(profile.profile_metadata.curator_patch_audit ?? []),
    auditEntry
  ].slice(-100);
  return { profile, audit_entry: structuredClone(auditEntry) };
}

export function revertProfileCuratorPatch(profileValue, auditEntry, options = {}) {
  const now = toIso(options.now ?? new Date());
  const profile = migrateForCurator(profileValue, now);
  const patchId = cleanText(auditEntry?.patch_id);
  if (!patchId) throw new TypeError("撤销记录缺少 patch_id");
  const appliedIds = new Set(profile.profile_metadata?.curator_applied_patch_ids ?? []);
  if (!appliedIds.has(patchId)) {
    return { profile, reverted: false, reason: "patch_not_applied" };
  }
  const storedAudit = (profile.profile_metadata.curator_patch_audit ?? [])
    .find((entry) => entry?.patch_id === patchId);
  if (!storedAudit) throw new TypeError("画像缺少与 patch_id 匹配的内部审计记录");
  if (deriveProfileVersion(profile) !== storedAudit.after_profile_version) {
    throw new TypeError("画像在该补丁后已发生变化，拒绝用旧审计记录覆盖新状态");
  }
  for (const change of [...(storedAudit.changes ?? [])].reverse()) {
    if (!validAuditPath(change?.path)) throw new TypeError("撤销记录包含非法路径");
    if (change.before_present) setAtPath(profile, change.path, structuredClone(change.before));
    else deleteAtPath(profile, change.path);
  }
  profile.interest_weights = composeInterestWeights(profile);
  if (deriveProfileVersion(profile) !== storedAudit.before_profile_version) {
    throw new TypeError("撤销结果与补丁前画像版本不一致");
  }
  profile.profile_metadata.curator_applied_patch_ids = [...appliedIds].filter((id) => id !== patchId);
  profile.profile_metadata.curator_patch_audit = (profile.profile_metadata.curator_patch_audit ?? [])
    .filter((entry) => entry?.patch_id !== patchId);
  const validationErrors = validateProfileV3(profile);
  if (validationErrors.length > 0) {
    const first = validationErrors[0];
    throw new TypeError(`撤销后画像非法：${first.field}/${first.code}`);
  }
  return {
    profile,
    reverted: true,
    reason: null,
    reverted_at: now,
    profile_version: deriveProfileVersion(profile)
  };
}

export function replayProfileCuratorPatch(profile, auditEntry, request, options = {}) {
  if (!auditEntry?.patch) throw new TypeError("重放记录缺少原始结构化补丁");
  return applyProfileCuratorPatch(profile, auditEntry.patch, request, options);
}

function applyOperation(profile, operation, changes) {
  switch (operation.operation) {
    case "adjust_interest_weight": {
      const path = ["long_term_weights", operation.group, operation.key];
      const current = Number(getAtPath(profile, path) ?? 0);
      return recordSet(
        profile,
        path,
        round(clamp(current + operation.numeric_value, 0, 1)),
        changes
      );
    }
    case "add_avoidance":
      return recordArrayMembership(profile, ["avoidance", operation.group], operation.key, true, changes);
    case "remove_avoidance":
      return recordArrayMembership(profile, ["avoidance", operation.group], operation.key, false, changes);
    case "set_consumption_preference":
      return recordSet(
        profile,
        ["consumption_preferences", operation.key],
        operation.level_value,
        changes
      );
    case "set_creator_affinity":
      return recordSet(
        profile,
        ["creator_affinity", operation.key],
        round(operation.numeric_value),
        changes
      );
    case "add_scene_avoidance":
      return recordArrayMembership(
        profile,
        ["profile_metadata", "curator_scene_avoidance", operation.scene_id, operation.group],
        operation.key,
        true,
        changes
      );
    default:
      return false;
  }
}

function recordSet(target, path, nextValue, changes) {
  const beforePresent = hasAtPath(target, path);
  const before = beforePresent ? structuredClone(getAtPath(target, path)) : null;
  if (beforePresent && stableStringify(before) === stableStringify(nextValue)) return false;
  setAtPath(target, path, structuredClone(nextValue));
  changes.push({
    path: [...path],
    before_present: beforePresent,
    before,
    after: structuredClone(nextValue)
  });
  return true;
}

function recordArrayMembership(target, path, value, shouldInclude, changes) {
  const current = Array.isArray(getAtPath(target, path)) ? [...getAtPath(target, path)] : [];
  const next = shouldInclude
    ? [...new Set([...current, value])]
    : current.filter((item) => item !== value);
  if (stableStringify(current) === stableStringify(next)) return false;
  return recordSet(target, path, next, changes);
}

function validateOperationEvidence(value, request, errors) {
  const evidenceKinds = new Map(request.evidence_refs.map((item) => [item.ref_id, item.kind]));
  const currentAvoidance = request.hermes_input.protected_fields.user_avoidance;
  const currentCreatorAffinity = new Map(
    (request.hermes_input.current_profile.creator_affinity ?? [])
      .map((item) => [item.creator, item.affinity])
  );
  for (let index = 0; index < (value?.operations?.length ?? 0); index += 1) {
    const operation = value.operations[index];
    const path = `operations.${index}`;
    const kinds = new Set((operation?.evidence_ref_ids ?? []).map((refId) => evidenceKinds.get(refId)));
    const hasSubstantiveEvidence = [...kinds].some((kind) => kind && kind !== "profile_summary");
    if (!hasSubstantiveEvidence) errors.push(error(`${path}.evidence_ref_ids`, "substantive_evidence_required"));
    if (operation?.numeric_value < 0
      && !kinds.has("aggregated_feedback")
      && !kinds.has("user_request")) {
      errors.push(error(`${path}.numeric_value`, "negative_change_requires_explicit_negative_evidence"));
    }
    if (["add_avoidance", "remove_avoidance"].includes(operation?.operation)
      && !kinds.has("user_request")) {
      errors.push(error(`${path}.evidence_ref_ids`, "global_avoidance_requires_user_request"));
    }
    if (operation?.operation === "add_scene_avoidance"
      && !kinds.has("aggregated_feedback")
      && !kinds.has("user_request")) {
      errors.push(error(`${path}.evidence_ref_ids`, "scene_avoidance_requires_feedback"));
    }
    if (operation?.operation === "set_consumption_preference"
      && !kinds.has("aggregated_behavior")
      && !kinds.has("user_request")) {
      errors.push(error(`${path}.evidence_ref_ids`, "consumption_preference_requires_behavior"));
    }
    if (operation?.operation === "set_creator_affinity"
      && !kinds.has("aggregated_behavior")
      && !kinds.has("aggregated_feedback")
      && !kinds.has("user_request")) {
      errors.push(error(`${path}.evidence_ref_ids`, "creator_affinity_requires_evidence"));
    }
    if (operation?.operation === "set_creator_affinity"
      && Number.isFinite(currentCreatorAffinity.get(operation.key))
      && operation.numeric_value < currentCreatorAffinity.get(operation.key)
      && !kinds.has("aggregated_feedback")
      && !kinds.has("user_request")) {
      errors.push(error(
        `${path}.numeric_value`,
        "creator_affinity_decrease_requires_explicit_negative_evidence"
      ));
    }
    if (operation?.operation === "remove_avoidance"
      && !currentAvoidance.some((item) => item.group === operation.group && item.key === operation.key)) {
      errors.push(error(path, "avoidance_not_present"));
    }
    if (operation?.effective_until
      && Date.parse(operation.effective_until) > Date.parse(request.result_valid_until)) {
      errors.push(error(`${path}.effective_until`, "exceeds_result_validity"));
    }
  }
}

function profileSummary(profile, evidenceRefId) {
  return {
    evidence_ref_id: evidenceRefId,
    profile_id: profile.profile_id,
    long_term_weights: topWeightGroups(profile.long_term_weights, 12),
    short_term_weights: topWeightGroups(profile.short_term_weights, 12),
    feedback_adjustments: topWeightGroups(profile.feedback_adjustments, 12, true),
    effective_weights: topWeightGroups(profile.interest_weights, 12),
    manual_overrides: flattenManualOverrides(profile.manual_overrides),
    consumption_preferences: structuredClone(profile.consumption_preferences),
    creator_affinity: Object.entries(profile.creator_affinity ?? {})
      .sort((left, right) => right[1] - left[1])
      .slice(0, 20)
      .map(([creator, affinity]) => ({ creator, affinity })),
    avoidance: flattenAvoidance(profile.avoidance),
    data_sources: uniqueStrings(profile.profile_metadata?.data_sources ?? []),
    behavior_sample_count: Math.max(0, Number(profile.profile_metadata?.watch_history_count) || 0)
  };
}

function topWeightGroups(value, maximum, allowNegative = false) {
  return Object.fromEntries(WEIGHT_GROUPS.map((group) => [
    group,
    Object.entries(value?.[group] ?? {})
      .filter(([, weight]) => Number.isFinite(weight) && (allowNegative ? weight !== 0 : weight > 0))
      .sort((left, right) => Math.abs(right[1]) - Math.abs(left[1]))
      .slice(0, maximum)
      .map(([key, weight]) => ({ key, weight }))
  ]));
}

function flattenManualOverrides(value) {
  return WEIGHT_GROUPS.flatMap((group) =>
    Object.entries(value?.[group] ?? {}).map(([key, weight]) => ({ group, key, weight }))
  );
}

function flattenAvoidance(value = {}) {
  return WEIGHT_GROUPS.flatMap((group) =>
    (Array.isArray(value?.[group]) ? value[group] : []).map((key) => ({ group, key }))
  );
}

function normalizeEvidenceSummaries(value, now) {
  if (!Array.isArray(value)) throw new TypeError("evidenceSummaries 必须是数组");
  if (value.length > PROFILE_CURATOR_MAX_EVIDENCE_SUMMARIES) {
    throw new TypeError(`evidenceSummaries 最多 ${PROFILE_CURATOR_MAX_EVIDENCE_SUMMARIES} 项`);
  }
  let totalLength = 0;
  const seen = new Set();
  return value.map((item, index) => {
    if (!PROFILE_CURATOR_EVIDENCE_KINDS.includes(item?.kind)) {
      throw new TypeError(`evidenceSummaries.${index}.kind 不在允许范围`);
    }
    const sourceVersion = requiredText(item.source_version, `evidenceSummaries.${index}.source_version`, 120);
    const summary = requiredText(item.summary, `evidenceSummaries.${index}.summary`, 1200);
    totalLength += summary.length;
    if (totalLength > 8000) throw new TypeError("evidenceSummaries 总长度不能超过 8000 字符");
    const signature = `${item.kind}|${sourceVersion}|${summary}`;
    if (seen.has(signature)) throw new TypeError(`evidenceSummaries.${index} 重复`);
    seen.add(signature);
    return {
      kind: item.kind,
      source_version: sourceVersion,
      observed_at: toIso(item.observed_at ?? now),
      summary,
      ref_id: `${item.kind}:${sha256(signature).slice(0, 40)}`
    };
  });
}

function normalizeBehaviorEvidenceBatch(value, profileId) {
  if (value === undefined || value === null) return null;
  const errors = validateBehaviorEvidenceBatch(value);
  if (errors.length > 0) {
    throw new TypeError(`behaviorEvidenceBatch 无效：${errors[0].path}/${errors[0].code}`);
  }
  if (value.profile_id !== profileId) {
    throw new TypeError("behaviorEvidenceBatch.profile_id 与当前画像不一致");
  }
  return structuredClone(value);
}

function requestMatchesProfile(request, profile) {
  return stableStringify(request?.hermes_input?.current_profile)
    === stableStringify(profileSummary(
      profile,
      request?.hermes_input?.current_profile?.evidence_ref_id
    ));
}

function profileCuratorInstructions(context) {
  return [
    "你是 B站个人内容策展系统的画像策展员，只输出 ProfilePatch JSON。",
    context.hasBehaviorEvidenceBatch
      ? "只能依据规则精选的 behavior_evidence_batch、对应摘要和最小画像摘要；不得要求未筛选的完整历史，也不得推断身份、健康、宗教、政治、财务或其他敏感属性。"
      : "只能依据聚合摘要和最小画像摘要，不得要求或推断完整观看历史、身份、健康、宗教、政治、财务或其他敏感属性。",
    `profile_id 必须为 ${context.profile.profile_id}，base_profile_version 必须为 ${context.baseProfileVersion}。`,
    `generated_by.runtime=hermes、generated_by.role=profile_curator、generated_by.prompt_version=${PROFILE_CURATOR_PROMPT_VERSION}。`,
    `evidence_refs 必须原样复制全部引用：${context.evidenceRefs.map((item) => item.ref_id).join("、")}。`,
    "每个 operation 都必须引用至少一项非 profile_summary 的实质证据。",
    "adjust_interest_weight 是增量而不是目标值，绝对值不得超过 0.09；手动覆盖优先，不能修改 manual_overrides。",
    "不能从沉默或未观看推断不喜欢。负向权重必须有聚合负反馈或用户明确请求；全局回避增删必须有 user_request。",
    "场景负反馈只能使用 add_scene_avoidance，不得污染全局回避或长期兴趣。",
    "创作者只能使用允许列表，词表字段只能使用给定 taxonomy。",
    "证据不足时不要编造操作；当前只做影子预览，不写正式画像。",
    `generated_at 不得晚于 ${context.responseDueAt}，valid_until 和 operation.effective_until 不得晚于 ${context.resultValidUntil}。`,
    "explanation 和 patch_explanation 只写可核查短理由，不输出 Markdown 或隐藏思维过程。"
  ].join("\n");
}

function validateRequestTimeWindow(value, errors) {
  if (isCanonicalIso(value?.created_at) && isCanonicalIso(value?.response_due_at)) {
    const ttl = Date.parse(value.response_due_at) - Date.parse(value.created_at);
    if (ttl <= 0) errors.push(error("response_due_at", "invalid_time_order"));
    if (ttl > PROFILE_CURATOR_REQUEST_TTL_MINUTES * 60 * 1000) {
      errors.push(error("response_due_at", "ttl_exceeds_limit"));
    }
  }
  if (isCanonicalIso(value?.created_at) && isCanonicalIso(value?.result_valid_until)) {
    const ttl = Date.parse(value.result_valid_until) - Date.parse(value.created_at);
    if (ttl <= 0) errors.push(error("result_valid_until", "invalid_time_order"));
    if (ttl > PROFILE_CURATOR_RESULT_TTL_DAYS * 86_400_000) {
      errors.push(error("result_valid_until", "ttl_exceeds_limit"));
    }
  }
}

function assertTimeWindow(now, responseDueAt, resultValidUntil) {
  const requestTtl = Date.parse(responseDueAt) - Date.parse(now);
  const resultTtl = Date.parse(resultValidUntil) - Date.parse(now);
  if (requestTtl <= 0 || requestTtl > PROFILE_CURATOR_REQUEST_TTL_MINUTES * 60 * 1000) {
    throw new TypeError(`responseDueAt 必须在请求后 ${PROFILE_CURATOR_REQUEST_TTL_MINUTES} 分钟内`);
  }
  if (resultTtl <= 0 || resultTtl > PROFILE_CURATOR_RESULT_TTL_DAYS * 86_400_000) {
    throw new TypeError(`resultValidUntil 必须在请求后 ${PROFILE_CURATOR_RESULT_TTL_DAYS} 天内`);
  }
}

function migrateForCurator(value, now = "2000-01-01T00:00:00.000Z") {
  return migrateProfileToV3(value, { now });
}

function derivePatchId(patch) {
  return `profile-patch-v1-${sha256(stableStringify(patch))}`;
}

function validAuditPath(path) {
  if (!Array.isArray(path) || path.length < 2 || path.length > 5 || path.some((item) => !cleanText(item))) {
    return false;
  }
  const root = path[0];
  return ["long_term_weights", "avoidance", "consumption_preferences", "creator_affinity", "profile_metadata"].includes(root)
    && !(root === "profile_metadata" && path[1] !== "curator_scene_avoidance");
}

function getAtPath(target, path) {
  let current = target;
  for (const key of path) {
    if (!current || typeof current !== "object") return undefined;
    current = current[key];
  }
  return current;
}

function hasAtPath(target, path) {
  const parent = getAtPath(target, path.slice(0, -1));
  return Boolean(parent && typeof parent === "object" && Object.hasOwn(parent, path.at(-1)));
}

function setAtPath(target, path, value) {
  let current = target;
  for (const key of path.slice(0, -1)) {
    if (!current[key] || typeof current[key] !== "object" || Array.isArray(current[key])) current[key] = {};
    current = current[key];
  }
  current[path.at(-1)] = value;
}

function deleteAtPath(target, path) {
  const parent = getAtPath(target, path.slice(0, -1));
  if (parent && typeof parent === "object") delete parent[path.at(-1)];
  for (let index = path.length - 2; index >= 1; index -= 1) {
    const containerPath = path.slice(0, index + 1);
    const container = getAtPath(target, containerPath);
    if (!container
      || typeof container !== "object"
      || Array.isArray(container)
      || Object.keys(container).length > 0) {
      break;
    }
    const containerParent = getAtPath(target, containerPath.slice(0, -1));
    if (containerParent && typeof containerParent === "object") {
      delete containerParent[containerPath.at(-1)];
    }
  }
}

function finiteScore(value) {
  if (value === undefined || value === null) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 1 ? number : null;
}

function sameEvidenceReference(left, right) {
  return left?.ref_id === right?.ref_id
    && left?.kind === right?.kind
    && left?.source_version === right?.source_version
    && left?.observed_at === right?.observed_at
    && Object.keys(left ?? {}).length === Object.keys(right ?? {}).length;
}

function safeIdentifier(value, field) {
  const text = requiredText(value, field, 120);
  if (!/^[A-Za-z0-9._-]+$/.test(text)) {
    throw new TypeError(`${field} 只能包含字母、数字、点、下划线和连字符`);
  }
  return text;
}

function requiredText(value, field, maximum) {
  const text = cleanText(value);
  if (!text) throw new TypeError(`${field} 不能为空`);
  if (text.length > maximum) throw new TypeError(`${field} 最多 ${maximum} 个字符`);
  return text;
}

function cleanText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function uniqueStrings(values) {
  return [...new Set((Array.isArray(values) ? values : []).map(cleanText).filter(Boolean))];
}

function prefixSchemaError(finding, prefix) {
  const suffix = finding.path === "$" ? "" : finding.path.slice(1);
  return { ...finding, path: `${prefix}${suffix}` };
}

function isCanonicalIso(value) {
  if (typeof value !== "string") return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间必须是有效日期");
  return date.toISOString();
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, Number(value) || 0));
}

function round(value) {
  return Math.round((Number(value) || 0) * 1_000_000) / 1_000_000;
}

function error(path, code, detail = null) {
  return { path, code, ...(detail === null ? {} : { detail }) };
}

function uniqueErrors(errors) {
  const seen = new Set();
  return errors.filter((item) => {
    const signature = `${item.path}|${item.code}|${String(item.detail ?? "")}`;
    if (seen.has(signature)) return false;
    seen.add(signature);
    return true;
  });
}
