import { createHash } from "node:crypto";
import { isTaxonomyValue } from "../recommendation-core/taxonomy.mjs";
import { ORDINAL_LEVELS } from "../recommendation-core/schema.mjs";
import {
  CONTENT_ANALYSIS_PATCH_SCHEMA,
  FINAL_SELECTION_SCHEMA,
  HERMES_CONTRACT_SCHEMAS,
  HERMES_CONTRACT_TYPES,
  PROFILE_PATCH_SCHEMA,
  RECOMMENDATION_STATE_SCHEMA,
  SCENE_SPEC_SCHEMA
} from "./schemas.mjs";

const SENSITIVE_KEY_PATTERN = /(?:^|_)(?:api_?key|access_?token|refresh_?token|authorization|cookie|sessdata|bili_jct|password|secret|raw_watch_history|full_watch_history|watch_history|private_messages?|sensitive_attributes?|health_status|religion|ethnicity|sexual_orientation|political_affiliation|precise_location)(?:$|_)/i;
const CREDENTIAL_VALUE_PATTERN = /(?:SESSDATA|bili_jct|access[_-]?token|refresh[_-]?token|api[_-]?key|authorization|cookie|password)\s*[:=]\s*\S+/i;
const CONTENT_CHANGE_FIELDS = Object.freeze([
  "topics",
  "content_types",
  "creator_styles",
  "information_density",
  "listenability",
  "visual_dependency",
  "emotional_intensity",
  "pace",
  "suitable_scenes"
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
const CONSUMPTION_KEYS = new Set([
  "information_density",
  "minimum_listenability",
  "maximum_visual_dependency",
  "maximum_emotional_intensity"
]);

export function validateContentAnalysisPatch(value, context = {}) {
  const errors = validateContractStructure(value, CONTENT_ANALYSIS_PATCH_SCHEMA);
  validateCommonContract(value, errors, context);
  if (context.expectedVideoId && value?.video_id !== context.expectedVideoId) {
    errors.push(error("video_id", "video_id_mismatch"));
  }
  if (context.expectedBaseContentVersion && value?.base_content_version !== context.expectedBaseContentVersion) {
    errors.push(error("base_content_version", "content_version_mismatch"));
  }
  for (const field of ["topics", "content_types", "creator_styles"]) {
    for (const [index, item] of (value?.changes?.[field] ?? []).entries()) {
      if (!isTaxonomyValue(field, item)) errors.push(error(`changes.${field}.${index}`, "unknown_taxonomy"));
    }
  }
  if (Array.isArray(context.allowedSceneIds) && Array.isArray(value?.changes?.suitable_scenes)) {
    const allowedScenes = new Set(context.allowedSceneIds);
    for (let index = 0; index < value.changes.suitable_scenes.length; index += 1) {
      if (!allowedScenes.has(value.changes.suitable_scenes[index])) {
        errors.push(error(`changes.suitable_scenes.${index}`, "unknown_scene"));
      }
    }
  }
  const changedFields = CONTENT_CHANGE_FIELDS.filter((field) => value?.changes?.[field] !== null && value?.changes?.[field] !== undefined);
  if (changedFields.length === 0 && value?.generated_by?.runtime !== "deterministic") {
    errors.push(error("changes", "empty_patch"));
  }
  requireConfidenceFields(value, changedFields.length > 0 ? changedFields : ["changes"], errors);
  return uniqueErrors(errors);
}

export function validateProfilePatch(value, context = {}) {
  const errors = validateContractStructure(value, PROFILE_PATCH_SCHEMA);
  validateCommonContract(value, errors, context);
  if (context.expectedProfileId && value?.profile_id !== context.expectedProfileId) {
    errors.push(error("profile_id", "profile_id_mismatch"));
  }
  if (context.expectedBaseProfileVersion && value?.base_profile_version !== context.expectedBaseProfileVersion) {
    errors.push(error("base_profile_version", "profile_version_mismatch"));
  }
  const allowedScenes = Array.isArray(context.allowedSceneIds)
    ? new Set(context.allowedSceneIds)
    : null;
  const allowedCreators = Array.isArray(context.allowedCreatorKeys)
    ? new Set(context.allowedCreatorKeys)
    : null;
  const operationIds = new Set();
  for (let index = 0; index < (value?.operations?.length ?? 0); index += 1) {
    const operation = value.operations[index];
    const path = `operations.${index}`;
    if (operationIds.has(operation?.operation_id)) errors.push(error(`${path}.operation_id`, "duplicate"));
    operationIds.add(operation?.operation_id);
    validateProfileOperation(operation, path, value, errors);
    if (allowedScenes && operation?.scene_id && !allowedScenes.has(operation.scene_id)) {
      errors.push(error(`${path}.scene_id`, "unknown_scene"));
    }
    if (allowedCreators
      && operation?.operation === "set_creator_affinity"
      && !allowedCreators.has(operation.key)) {
      errors.push(error(`${path}.key`, "unknown_creator"));
    }
  }
  if ((value?.operations?.length ?? 0) === 0 && value?.generated_by?.runtime !== "deterministic") {
    errors.push(error("operations", "empty_patch"));
  }
  requireConfidenceFields(
    value,
    value?.operations?.length > 0 ? value.operations.map((operation) => operation.operation_id) : ["operations"],
    errors
  );
  return uniqueErrors(errors);
}

export function validateSceneSpec(value, context = {}) {
  const errors = validateContractStructure(value, SCENE_SPEC_SCHEMA);
  validateCommonContract(value, errors, context);
  const duration = value?.soft_preferences?.duration_minutes;
  if (Number.isFinite(duration?.min) && Number.isFinite(duration?.max) && duration.min > duration.max) {
    errors.push(error("soft_preferences.duration_minutes", "invalid_range"));
  }
  for (const field of ["topics", "content_types", "creator_styles"]) {
    validateUniqueWeightedValues(value?.soft_preferences?.[field], `soft_preferences.${field}`, errors);
  }
  const preferredTopics = new Set((value?.soft_preferences?.topics ?? []).map((item) => item.value));
  const preferredTypes = new Set((value?.soft_preferences?.content_types ?? []).map((item) => item.value));
  if ((value?.hard_constraints?.excluded_topics ?? []).some((item) => preferredTopics.has(item))) {
    errors.push(error("hard_constraints.excluded_topics", "conflicts_with_soft_preference"));
  }
  if ((value?.hard_constraints?.excluded_content_types ?? []).some((item) => preferredTypes.has(item))) {
    errors.push(error("hard_constraints.excluded_content_types", "conflicts_with_soft_preference"));
  }
  const weights = Object.values(value?.ranking_weights ?? {});
  if (weights.length === 5 && weights.every(Number.isFinite)) {
    const total = weights.reduce((sum, item) => sum + item, 0);
    if (Math.abs(total - 1) > 0.000001) errors.push(error("ranking_weights", "sum_must_equal_one"));
  }
  validateReferenceUsers(value?.assumptions, "assumptions", value, errors);
  requireConfidenceFields(value, SCENE_CONFIDENCE_FIELDS, errors);
  return uniqueErrors(errors);
}

export function validateFinalSelection(value, context = {}) {
  const errors = validateContractStructure(value, FINAL_SELECTION_SCHEMA);
  validateCommonContract(value, errors, context);
  if (context.expectedRequestId && value?.request_id !== context.expectedRequestId) {
    errors.push(error("request_id", "request_mismatch"));
  }
  const allowedCandidateIds = Array.isArray(context.allowedCandidateIds) ? context.allowedCandidateIds : null;
  if (!allowedCandidateIds) {
    errors.push(error("$context.allowedCandidateIds", "missing_validation_context"));
  }
  const allowed = new Set(allowedCandidateIds ?? []);
  const expectedHash = context.candidateSnapshotHash ?? (allowedCandidateIds ? hashCandidateIds(allowedCandidateIds) : null);
  if (expectedHash && value?.candidate_snapshot_hash !== expectedHash) {
    errors.push(error("candidate_snapshot_hash", "snapshot_mismatch"));
  }
  if (value?.decision === "selected" && !(value?.selections?.length >= 1 && value.selections.length <= 3)) {
    errors.push(error("selections", "selected_requires_one_to_three"));
  }
  if (value?.decision === "no_selection" && (value?.selections?.length ?? 0) !== 0) {
    errors.push(error("selections", "no_selection_requires_empty"));
  }
  const ids = new Set();
  for (let index = 0; index < (value?.selections?.length ?? 0); index += 1) {
    const selection = value.selections[index];
    if (selection.rank !== index + 1) errors.push(error(`selections.${index}.rank`, "non_sequential_rank"));
    if (ids.has(selection.video_id)) errors.push(error(`selections.${index}.video_id`, "duplicate"));
    ids.add(selection.video_id);
    if (allowedCandidateIds && !allowed.has(selection.video_id)) {
      errors.push(error(`selections.${index}.video_id`, "candidate_outside_snapshot"));
    }
    validateReferenceIds(selection.evidence_ref_ids, `selections.${index}.evidence_ref_ids`, value, errors);
  }
  requireConfidenceFields(
    value,
    value?.selections?.length > 0
      ? value.selections.map((selection) => `selection:${selection.video_id}`)
      : ["selection"],
    errors
  );
  return uniqueErrors(errors);
}

export function validateRecommendationState(value) {
  const errors = validateContractStructure(value, RECOMMENDATION_STATE_SCHEMA);
  validateCommonContract(value, errors);
  if (value?.scene_spec) {
    errors.push(...prefixErrors(validateSceneSpec(value.scene_spec), "scene_spec"));
  }
  for (let index = 0; index < (value?.content_analysis_patches?.length ?? 0); index += 1) {
    errors.push(...prefixErrors(validateContentAnalysisPatch(value.content_analysis_patches[index]), `content_analysis_patches.${index}`));
  }
  if (value?.profile_patch) {
    errors.push(...prefixErrors(validateProfilePatch(value.profile_patch), "profile_patch"));
  }
  if (value?.final_selection) {
    errors.push(...prefixErrors(validateFinalSelection(value.final_selection, {
      allowedCandidateIds: value.eligible_candidate_ids
    }), "final_selection"));
    if (value.final_selection.request_id !== value.request_id) {
      errors.push(error("final_selection.request_id", "request_mismatch"));
    }
  }
  const nodes = new Set();
  for (let index = 0; index < (value?.node_status?.length ?? 0); index += 1) {
    const node = value.node_status[index];
    if (nodes.has(node?.node)) errors.push(error(`node_status.${index}.node`, "duplicate"));
    nodes.add(node?.node);
    if (node?.started_at && node?.completed_at && new Date(node.started_at) > new Date(node.completed_at)) {
      errors.push(error(`node_status.${index}`, "invalid_time_order"));
    }
  }
  if (["selection_ready", "completed"].includes(value?.status) && !value?.final_selection) {
    errors.push(error("final_selection", "required_for_state"));
  }
  requireConfidenceFields(value, ["state"], errors);
  return uniqueErrors(errors);
}

export function validateHermesContract(value, context = {}) {
  switch (value?.contract_type) {
    case HERMES_CONTRACT_TYPES.CONTENT_ANALYSIS_PATCH:
      return validateContentAnalysisPatch(value);
    case HERMES_CONTRACT_TYPES.PROFILE_PATCH:
      return validateProfilePatch(value);
    case HERMES_CONTRACT_TYPES.SCENE_SPEC:
      return validateSceneSpec(value);
    case HERMES_CONTRACT_TYPES.FINAL_SELECTION:
      return validateFinalSelection(value, context);
    case HERMES_CONTRACT_TYPES.RECOMMENDATION_STATE:
      return validateRecommendationState(value);
    default:
      return [error("contract_type", "unknown_contract")];
  }
}

export function assertValidHermesContract(value, context = {}) {
  const errors = validateHermesContract(value, context);
  if (errors.length > 0) {
    const first = errors[0];
    throw new TypeError(`Hermes 契约校验失败：${first.path}/${first.code}`);
  }
  return value;
}

export function validateHermesPayloadSafety(value) {
  const findings = [];
  scanSensitiveData(value, "$", findings, new Set());
  return findings;
}

export function assertSafeHermesPayload(value) {
  const findings = validateHermesPayloadSafety(value);
  if (findings.length > 0) {
    const first = findings[0];
    throw new TypeError(`Hermes 输入或日志包含禁止字段：${first.path}/${first.code}`);
  }
  return value;
}

export function hashCandidateIds(candidateIds) {
  if (!Array.isArray(candidateIds)) throw new TypeError("candidateIds 必须是数组");
  return createHash("sha256").update(candidateIds.join("\n")).digest("hex");
}

export function validateContractStructure(value, schema) {
  const errors = [];
  validateSchemaNode(value, schema, "$", errors);
  return errors;
}

function validateCommonContract(value, errors, context = {}) {
  for (const finding of validateHermesPayloadSafety(value)) errors.push(finding);
  if (context.expectedRuntime && value?.generated_by?.runtime !== context.expectedRuntime) {
    errors.push(error("generated_by.runtime", "runtime_mismatch"));
  }
  if (context.expectedPromptVersion && value?.generated_by?.prompt_version !== context.expectedPromptVersion) {
    errors.push(error("generated_by.prompt_version", "prompt_version_mismatch"));
  }
  const generatedAt = parseIso(value?.generated_at);
  const validUntil = parseIso(value?.valid_until);
  if (generatedAt !== null && validUntil !== null && validUntil <= generatedAt) {
    errors.push(error("valid_until", "must_be_after_generated_at"));
  }
  const evidenceIds = new Set();
  for (let index = 0; index < (value?.evidence_refs?.length ?? 0); index += 1) {
    const refId = value.evidence_refs[index]?.ref_id;
    if (evidenceIds.has(refId)) errors.push(error(`evidence_refs.${index}.ref_id`, "duplicate"));
    evidenceIds.add(refId);
  }
  if (Array.isArray(context.allowedEvidenceRefIds)) {
    const allowed = new Set(context.allowedEvidenceRefIds);
    for (let index = 0; index < (value?.evidence_refs?.length ?? 0); index += 1) {
      if (!allowed.has(value.evidence_refs[index]?.ref_id)) {
        errors.push(error(`evidence_refs.${index}.ref_id`, "untrusted_evidence_ref"));
      }
    }
  }
  if (Array.isArray(context.requiredEvidenceRefIds)) {
    for (const refId of context.requiredEvidenceRefIds) {
      if (!evidenceIds.has(refId)) errors.push(error("evidence_refs", "missing_required_evidence_ref", refId));
    }
  }
  const confidenceFields = new Set();
  for (let index = 0; index < (value?.field_confidence?.length ?? 0); index += 1) {
    const entry = value.field_confidence[index];
    if (confidenceFields.has(entry?.field)) errors.push(error(`field_confidence.${index}.field`, "duplicate"));
    confidenceFields.add(entry?.field);
    validateReferenceIds(entry?.evidence_ref_ids, `field_confidence.${index}.evidence_ref_ids`, value, errors);
  }
}

function validateProfileOperation(operation, path, contract, errors) {
  validateReferenceIds(operation?.evidence_ref_ids, `${path}.evidence_ref_ids`, contract, errors);
  if (operation?.effective_until && parseIso(operation.effective_until) !== null
    && parseIso(contract?.generated_at) !== null
    && parseIso(operation.effective_until) <= parseIso(contract.generated_at)) {
    errors.push(error(`${path}.effective_until`, "must_be_future"));
  }
  const taxonomyGroup = ["topics", "content_types", "creator_styles"].includes(operation?.group);
  if (taxonomyGroup && !isTaxonomyValue(operation.group, operation.key)) {
    errors.push(error(`${path}.key`, "unknown_taxonomy"));
  }
  switch (operation?.operation) {
    case "adjust_interest_weight":
      if (!taxonomyGroup) errors.push(error(`${path}.group`, "invalid_for_operation"));
      if (operation.scope !== "global" || operation.scene_id !== null) errors.push(error(path, "invalid_scope"));
      if (!Number.isFinite(operation.numeric_value) || operation.numeric_value === 0 || Math.abs(operation.numeric_value) > 0.09) {
        errors.push(error(`${path}.numeric_value`, "change_limit_exceeded"));
      }
      if (operation.level_value !== null) errors.push(error(`${path}.level_value`, "must_be_null"));
      break;
    case "add_avoidance":
    case "remove_avoidance":
      if (!taxonomyGroup) errors.push(error(`${path}.group`, "invalid_for_operation"));
      if (operation.scope !== "global" || operation.scene_id !== null) errors.push(error(path, "invalid_scope"));
      requireNullValues(operation, path, errors);
      break;
    case "set_consumption_preference":
      if (operation.group !== "consumption_preferences" || !CONSUMPTION_KEYS.has(operation.key)) {
        errors.push(error(path, "invalid_consumption_preference"));
      }
      if (!ORDINAL_LEVELS.includes(operation.level_value) || operation.numeric_value !== null) {
        errors.push(error(path, "invalid_operation_value"));
      }
      if (operation.scope !== "global" || operation.scene_id !== null) errors.push(error(path, "invalid_scope"));
      break;
    case "set_creator_affinity":
      if (operation.group !== "creator_affinity") errors.push(error(`${path}.group`, "invalid_for_operation"));
      if (!Number.isFinite(operation.numeric_value) || operation.numeric_value < 0 || operation.numeric_value > 1 || operation.level_value !== null) {
        errors.push(error(path, "invalid_operation_value"));
      }
      if (operation.scope !== "global" || operation.scene_id !== null) errors.push(error(path, "invalid_scope"));
      break;
    case "add_scene_avoidance":
      if (!taxonomyGroup) errors.push(error(`${path}.group`, "invalid_for_operation"));
      if (operation.scope !== "scene" || !operation.scene_id) errors.push(error(path, "invalid_scope"));
      requireNullValues(operation, path, errors);
      break;
    default:
      break;
  }
}

function requireNullValues(operation, path, errors) {
  if (operation.numeric_value !== null || operation.level_value !== null) {
    errors.push(error(path, "operation_values_must_be_null"));
  }
}

function validateUniqueWeightedValues(values, path, errors) {
  const seen = new Set();
  for (let index = 0; index < (values?.length ?? 0); index += 1) {
    if (seen.has(values[index]?.value)) errors.push(error(`${path}.${index}.value`, "duplicate"));
    seen.add(values[index]?.value);
  }
}

function validateReferenceUsers(items, path, contract, errors) {
  for (let index = 0; index < (items?.length ?? 0); index += 1) {
    validateReferenceIds(items[index]?.evidence_ref_ids, `${path}.${index}.evidence_ref_ids`, contract, errors);
  }
}

function validateReferenceIds(referenceIds, path, contract, errors) {
  const known = new Set((contract?.evidence_refs ?? []).map((item) => item.ref_id));
  for (let index = 0; index < (referenceIds?.length ?? 0); index += 1) {
    if (!known.has(referenceIds[index])) errors.push(error(`${path}.${index}`, "unknown_evidence_ref"));
  }
}

function requireConfidenceFields(value, fields, errors) {
  const available = new Set((value?.field_confidence ?? []).map((entry) => entry.field));
  for (const field of fields) {
    if (!available.has(field)) errors.push(error("field_confidence", "missing_field_confidence", field));
  }
}

function validateSchemaNode(value, schema, path, errors) {
  if (!schema) return;
  if (Array.isArray(schema.anyOf)) {
    const branches = schema.anyOf.map((branch) => {
      const branchErrors = [];
      validateSchemaNode(value, branch, path, branchErrors);
      return branchErrors;
    });
    if (!branches.some((branch) => branch.length === 0)) errors.push(error(path, "no_any_of_match"));
    return;
  }
  if (Object.hasOwn(schema, "const") && value !== schema.const) errors.push(error(path, "invalid_const"));
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) errors.push(error(path, "invalid_enum"));
  if (schema.type && !matchesType(value, schema.type)) {
    errors.push(error(path, "invalid_type"));
    return;
  }
  if (schema.type === "string") validateString(value, schema, path, errors);
  if (schema.type === "number" || schema.type === "integer") validateNumber(value, schema, path, errors);
  if (schema.type === "array") validateArray(value, schema, path, errors);
  if (schema.type === "object") validateObject(value, schema, path, errors);
}

function validateString(value, schema, path, errors) {
  if (typeof value !== "string") return;
  if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(error(path, "too_short"));
  if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(error(path, "too_long"));
  if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(error(path, "invalid_pattern"));
  if (schema.format === "date-time" && parseIso(value) === null) errors.push(error(path, "invalid_datetime"));
}

function validateNumber(value, schema, path, errors) {
  if (!Number.isFinite(value)) return;
  if (schema.type === "integer" && !Number.isInteger(value)) errors.push(error(path, "invalid_integer"));
  if (schema.minimum !== undefined && value < schema.minimum) errors.push(error(path, "below_minimum"));
  if (schema.maximum !== undefined && value > schema.maximum) errors.push(error(path, "above_maximum"));
}

function validateArray(value, schema, path, errors) {
  if (!Array.isArray(value)) return;
  if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(error(path, "too_few_items"));
  if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(error(path, "too_many_items"));
  if (schema.uniqueItems) {
    const signatures = value.map(stableStringify);
    if (new Set(signatures).size !== signatures.length) errors.push(error(path, "duplicate_items"));
  }
  value.forEach((item, index) => validateSchemaNode(item, schema.items, `${path}.${index}`, errors));
}

function validateObject(value, schema, path, errors) {
  if (!isPlainObject(value)) return;
  for (const field of schema.required ?? []) {
    if (!Object.hasOwn(value, field)) errors.push(error(`${path}.${field}`, "missing_required"));
  }
  const properties = schema.properties ?? {};
  for (const [field, fieldValue] of Object.entries(value)) {
    if (Object.hasOwn(properties, field)) validateSchemaNode(fieldValue, properties[field], `${path}.${field}`, errors);
    else if (schema.additionalProperties === false) errors.push(error(`${path}.${field}`, "unknown_field"));
    else if (isPlainObject(schema.additionalProperties)) validateSchemaNode(fieldValue, schema.additionalProperties, `${path}.${field}`, errors);
  }
}

function matchesType(value, type) {
  if (type === "null") return value === null;
  if (type === "array") return Array.isArray(value);
  if (type === "object") return isPlainObject(value);
  if (type === "integer") return Number.isInteger(value);
  if (type === "number") return Number.isFinite(value);
  return typeof value === type;
}

function scanSensitiveData(value, path, findings, seen) {
  if (value && typeof value === "object") {
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach((item, index) => scanSensitiveData(item, `${path}.${index}`, findings, seen));
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      const childPath = `${path}.${key}`;
      if (SENSITIVE_KEY_PATTERN.test(key)) findings.push(error(childPath, "sensitive_field"));
      scanSensitiveData(child, childPath, findings, seen);
    }
    return;
  }
  if (typeof value === "string" && CREDENTIAL_VALUE_PATTERN.test(value)) {
    findings.push(error(path, "credential_like_value"));
  }
}

function parseIso(value) {
  if (typeof value !== "string") return null;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== value) return null;
  return timestamp;
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function prefixErrors(errors, prefix) {
  return errors.map((item) => ({ ...item, path: item.path === "$" ? prefix : `${prefix}.${item.path.replace(/^\$\./, "")}` }));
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

export const CONTRACT_VALIDATORS = Object.freeze({
  [HERMES_CONTRACT_TYPES.CONTENT_ANALYSIS_PATCH]: validateContentAnalysisPatch,
  [HERMES_CONTRACT_TYPES.PROFILE_PATCH]: validateProfilePatch,
  [HERMES_CONTRACT_TYPES.SCENE_SPEC]: validateSceneSpec,
  [HERMES_CONTRACT_TYPES.FINAL_SELECTION]: validateFinalSelection,
  [HERMES_CONTRACT_TYPES.RECOMMENDATION_STATE]: validateRecommendationState
});

export { HERMES_CONTRACT_SCHEMAS };
