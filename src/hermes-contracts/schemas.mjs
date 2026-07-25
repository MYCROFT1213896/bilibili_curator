import { CONTENT_TYPES, CREATOR_STYLES, TOPICS } from "../recommendation-core/taxonomy.mjs";
import { ORDINAL_LEVELS } from "../recommendation-core/schema.mjs";

export const HERMES_CONTRACT_SCHEMA_VERSION = "1.0";
export const HERMES_CONTRACT_TYPES = Object.freeze({
  CONTENT_ANALYSIS_PATCH: "ContentAnalysisPatch",
  PROFILE_PATCH: "ProfilePatch",
  SCENE_SPEC: "SceneSpec",
  FINAL_SELECTION: "FinalSelection",
  RECOMMENDATION_STATE: "RecommendationState"
});
export const HERMES_ROLES = Object.freeze({
  CONTENT_ANALYST: "content_analyst",
  PROFILE_CURATOR: "profile_curator",
  SCENE_COMPILER: "scene_compiler",
  FINAL_CURATOR: "final_curator",
  ORCHESTRATOR: "orchestrator"
});
export const HERMES_RUNTIMES = Object.freeze(["hermes", "deterministic"]);
export const CONTRACT_CONFIDENCE_STATUSES = Object.freeze(["known", "low_confidence", "unknown"]);
export const PACE_VALUES = Object.freeze(["relaxed", "steady", "fast"]);
export const EVIDENCE_KINDS = Object.freeze([
  "public_video_metadata",
  "public_subtitle_summary",
  "public_audio_summary",
  "public_chapter_summary",
  "profile_summary",
  "aggregated_behavior",
  "aggregated_feedback",
  "user_request",
  "scene_template",
  "candidate_snapshot",
  "deterministic_rule"
]);

const nullable = (schema) => ({ anyOf: [schema, { type: "null" }] });
const stringArray = (values, maxItems, minItems = 0) => ({
  type: "array",
  minItems,
  maxItems,
  uniqueItems: true,
  items: values ? { type: "string", enum: values } : { type: "string", minLength: 1, maxLength: 160 }
});
const weightedValue = (values) => ({
  type: "object",
  additionalProperties: false,
  properties: {
    value: { type: "string", enum: values },
    weight: { type: "number", minimum: 0, maximum: 1 }
  },
  required: ["value", "weight"]
});
const weightedArray = (values, maxItems) => ({
  type: "array",
  maxItems,
  uniqueItems: true,
  items: weightedValue(values)
});

export const EVIDENCE_REFERENCE_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    ref_id: { type: "string", pattern: "^[a-z][a-z0-9_-]{1,31}:[A-Za-z0-9._-]{1,128}$" },
    kind: { type: "string", enum: EVIDENCE_KINDS },
    source_version: { type: "string", minLength: 1, maxLength: 120 },
    observed_at: { type: "string", format: "date-time" }
  },
  required: ["ref_id", "kind", "source_version", "observed_at"]
});

export const FIELD_CONFIDENCE_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    field: { type: "string", minLength: 1, maxLength: 120 },
    status: { type: "string", enum: CONTRACT_CONFIDENCE_STATUSES },
    score: { type: "number", minimum: 0, maximum: 1 },
    evidence_ref_ids: stringArray(null, 20)
  },
  required: ["field", "status", "score", "evidence_ref_ids"]
});

function commonProperties(contractType, role) {
  return {
    schema_version: { type: "string", const: HERMES_CONTRACT_SCHEMA_VERSION },
    contract_type: { type: "string", const: contractType },
    generated_by: {
      type: "object",
      additionalProperties: false,
      properties: {
        runtime: { type: "string", enum: HERMES_RUNTIMES },
        role: { type: "string", const: role },
        prompt_version: { type: "string", minLength: 1, maxLength: 120 }
      },
      required: ["runtime", "role", "prompt_version"]
    },
    evidence_refs: { type: "array", minItems: 1, maxItems: 50, items: EVIDENCE_REFERENCE_SCHEMA },
    field_confidence: { type: "array", minItems: 1, maxItems: 50, items: FIELD_CONFIDENCE_SCHEMA },
    generated_at: { type: "string", format: "date-time" },
    valid_until: { type: "string", format: "date-time" },
    fallback_reasons: stringArray(null, 20),
    review_reasons: stringArray(null, 20)
  };
}

const COMMON_REQUIRED = Object.freeze([
  "schema_version",
  "contract_type",
  "generated_by",
  "evidence_refs",
  "field_confidence",
  "generated_at",
  "valid_until",
  "fallback_reasons",
  "review_reasons"
]);

const CONTENT_CHANGES_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    topics: nullable(stringArray(TOPICS, 6, 1)),
    content_types: nullable(stringArray(CONTENT_TYPES, 4, 1)),
    creator_styles: nullable(stringArray(CREATOR_STYLES, 3, 1)),
    information_density: nullable({ type: "string", enum: ORDINAL_LEVELS }),
    listenability: nullable({ type: "string", enum: ORDINAL_LEVELS }),
    visual_dependency: nullable({ type: "string", enum: ORDINAL_LEVELS }),
    emotional_intensity: nullable({ type: "string", enum: ORDINAL_LEVELS }),
    pace: nullable({ type: "string", enum: PACE_VALUES }),
    suitable_scenes: nullable(stringArray(null, 20))
  },
  required: [
    "topics",
    "content_types",
    "creator_styles",
    "information_density",
    "listenability",
    "visual_dependency",
    "emotional_intensity",
    "pace",
    "suitable_scenes"
  ]
});

export const CONTENT_ANALYSIS_PATCH_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    ...commonProperties(HERMES_CONTRACT_TYPES.CONTENT_ANALYSIS_PATCH, HERMES_ROLES.CONTENT_ANALYST),
    video_id: { type: "string", minLength: 1, maxLength: 80 },
    base_content_version: { type: "string", minLength: 1, maxLength: 120 },
    changes: CONTENT_CHANGES_SCHEMA,
    change_reason: { type: "string", minLength: 1, maxLength: 280 }
  },
  required: [...COMMON_REQUIRED, "video_id", "base_content_version", "changes", "change_reason"]
});

export const PROFILE_OPERATION_TYPES = Object.freeze([
  "adjust_interest_weight",
  "add_avoidance",
  "remove_avoidance",
  "set_consumption_preference",
  "set_creator_affinity",
  "add_scene_avoidance"
]);
export const PROFILE_OPERATION_GROUPS = Object.freeze([
  "topics",
  "content_types",
  "creator_styles",
  "consumption_preferences",
  "creator_affinity"
]);

const PROFILE_OPERATION_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    operation_id: { type: "string", pattern: "^op_[A-Za-z0-9._-]{1,80}$" },
    operation: { type: "string", enum: PROFILE_OPERATION_TYPES },
    scope: { type: "string", enum: ["global", "scene"] },
    scene_id: nullable({ type: "string", minLength: 1, maxLength: 120 }),
    group: { type: "string", enum: PROFILE_OPERATION_GROUPS },
    key: { type: "string", minLength: 1, maxLength: 120 },
    numeric_value: nullable({ type: "number", minimum: -1, maximum: 1 }),
    level_value: nullable({ type: "string", enum: ORDINAL_LEVELS }),
    effective_until: nullable({ type: "string", format: "date-time" }),
    explanation: { type: "string", minLength: 1, maxLength: 280 },
    evidence_ref_ids: stringArray(null, 20, 1)
  },
  required: [
    "operation_id",
    "operation",
    "scope",
    "scene_id",
    "group",
    "key",
    "numeric_value",
    "level_value",
    "effective_until",
    "explanation",
    "evidence_ref_ids"
  ]
});

export const PROFILE_PATCH_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    ...commonProperties(HERMES_CONTRACT_TYPES.PROFILE_PATCH, HERMES_ROLES.PROFILE_CURATOR),
    profile_id: { type: "string", minLength: 1, maxLength: 120 },
    base_profile_version: { type: "string", minLength: 1, maxLength: 120 },
    operations: { type: "array", maxItems: 20, items: PROFILE_OPERATION_SCHEMA },
    patch_explanation: { type: "string", minLength: 1, maxLength: 500 }
  },
  required: [...COMMON_REQUIRED, "profile_id", "base_profile_version", "operations", "patch_explanation"]
});

const DURATION_RANGE_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    min: { type: "number", minimum: 0, maximum: 600 },
    max: { type: "number", minimum: 1, maximum: 600 }
  },
  required: ["min", "max"]
});

const RANKING_WEIGHTS_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    user_profile: { type: "number", minimum: 0, maximum: 1 },
    scene_fit: { type: "number", minimum: 0, maximum: 1 },
    quality: { type: "number", minimum: 0, maximum: 1 },
    freshness: { type: "number", minimum: 0, maximum: 1 },
    novelty: { type: "number", minimum: 0, maximum: 1 }
  },
  required: ["user_profile", "scene_fit", "quality", "freshness", "novelty"]
});

export const SCENE_SPEC_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    ...commonProperties(HERMES_CONTRACT_TYPES.SCENE_SPEC, HERMES_ROLES.SCENE_COMPILER),
    scene_id: { type: "string", pattern: "^scene_[A-Za-z0-9._-]{1,100}$" },
    scene_type: { type: "string", enum: ["temporary", "preset_fallback"] },
    name: { type: "string", minLength: 1, maxLength: 60 },
    short_description: { type: "string", minLength: 1, maxLength: 240 },
    intent: { type: "string", minLength: 1, maxLength: 280 },
    context: {
      type: "object",
      additionalProperties: false,
      properties: {
        attention_mode: { type: "string", enum: ["background", "low", "partial", "full"] },
        screen_availability: { type: "string", enum: ["none", "occasional", "available"] },
        desired_outcome: {
          type: "string",
          enum: ["informed", "relaxed", "sustained_focus", "accompanied", "entertained", "learned", "inspired"]
        }
      },
      required: ["attention_mode", "screen_availability", "desired_outcome"]
    },
    soft_preferences: {
      type: "object",
      additionalProperties: false,
      properties: {
        topics: weightedArray(TOPICS, 20),
        content_types: weightedArray(CONTENT_TYPES, 12),
        creator_styles: weightedArray(CREATOR_STYLES, 10),
        duration_minutes: DURATION_RANGE_SCHEMA,
        information_density: { type: "string", enum: ORDINAL_LEVELS },
        minimum_listenability: { type: "string", enum: ORDINAL_LEVELS },
        maximum_visual_dependency: { type: "string", enum: ORDINAL_LEVELS },
        maximum_emotional_intensity: { type: "string", enum: ORDINAL_LEVELS },
        pace: stringArray(PACE_VALUES, 3, 1)
      },
      required: [
        "topics",
        "content_types",
        "creator_styles",
        "duration_minutes",
        "information_density",
        "minimum_listenability",
        "maximum_visual_dependency",
        "maximum_emotional_intensity",
        "pace"
      ]
    },
    hard_constraints: {
      type: "object",
      additionalProperties: false,
      properties: {
        excluded_topics: stringArray(TOPICS, 20),
        excluded_content_types: stringArray(CONTENT_TYPES, 20),
        minimum_quality: { type: "number", minimum: 0, maximum: 1 }
      },
      required: ["excluded_topics", "excluded_content_types", "minimum_quality"]
    },
    ranking_weights: RANKING_WEIGHTS_SCHEMA,
    assumptions: {
      type: "array",
      maxItems: 20,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          field: { type: "string", minLength: 1, maxLength: 120 },
          assumed_value: { type: "string", minLength: 1, maxLength: 120 },
          reason: { type: "string", minLength: 1, maxLength: 280 },
          evidence_ref_ids: stringArray(null, 20, 1)
        },
        required: ["field", "assumed_value", "reason", "evidence_ref_ids"]
      }
    }
  },
  required: [
    ...COMMON_REQUIRED,
    "scene_id",
    "scene_type",
    "name",
    "short_description",
    "intent",
    "context",
    "soft_preferences",
    "hard_constraints",
    "ranking_weights",
    "assumptions"
  ]
});

const SELECTION_ITEM_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    rank: { type: "integer", minimum: 1, maximum: 3 },
    video_id: { type: "string", minLength: 1, maxLength: 80 },
    reason: { type: "string", minLength: 1, maxLength: 280 },
    evidence_ref_ids: stringArray(null, 20, 1)
  },
  required: ["rank", "video_id", "reason", "evidence_ref_ids"]
});

export const FINAL_SELECTION_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    ...commonProperties(HERMES_CONTRACT_TYPES.FINAL_SELECTION, HERMES_ROLES.FINAL_CURATOR),
    request_id: { type: "string", minLength: 1, maxLength: 120 },
    candidate_snapshot_hash: { type: "string", pattern: "^[a-f0-9]{64}$" },
    decision: { type: "string", enum: ["selected", "no_selection"] },
    selections: { type: "array", maxItems: 3, items: SELECTION_ITEM_SCHEMA },
    decision_reason: { type: "string", minLength: 1, maxLength: 500 }
  },
  required: [...COMMON_REQUIRED, "request_id", "candidate_snapshot_hash", "decision", "selections", "decision_reason"]
});

const NODE_STATUS_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    node: {
      type: "string",
      enum: ["scene_compiler", "content_analyst", "profile_curator", "hard_filter", "recall", "final_curator"]
    },
    status: { type: "string", enum: ["pending", "running", "succeeded", "degraded", "failed", "skipped"] },
    version: { type: "string", minLength: 1, maxLength: 120 },
    started_at: nullable({ type: "string", format: "date-time" }),
    completed_at: nullable({ type: "string", format: "date-time" }),
    fallback_reason: nullable({ type: "string", maxLength: 280 })
  },
  required: ["node", "status", "version", "started_at", "completed_at", "fallback_reason"]
});

export const RECOMMENDATION_STATE_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    ...commonProperties(HERMES_CONTRACT_TYPES.RECOMMENDATION_STATE, HERMES_ROLES.ORCHESTRATOR),
    run_id: { type: "string", minLength: 1, maxLength: 120 },
    request_id: { type: "string", minLength: 1, maxLength: 120 },
    status: {
      type: "string",
      enum: ["initialized", "scene_ready", "eligible_ready", "review_pending", "selection_ready", "completed", "degraded"]
    },
    input_versions: {
      type: "object",
      additionalProperties: false,
      properties: {
        content_pool: { type: "string", minLength: 1, maxLength: 160 },
        profile: { type: "string", minLength: 1, maxLength: 160 },
        feedback_state: { type: "string", minLength: 1, maxLength: 160 },
        scene_source: { type: "string", minLength: 1, maxLength: 160 }
      },
      required: ["content_pool", "profile", "feedback_state", "scene_source"]
    },
    scene_spec: nullable(SCENE_SPEC_SCHEMA),
    content_analysis_patches: { type: "array", maxItems: 50, items: CONTENT_ANALYSIS_PATCH_SCHEMA },
    profile_patch: nullable(PROFILE_PATCH_SCHEMA),
    eligible_candidate_ids: stringArray(null, 100),
    review_candidate_ids: stringArray(null, 100),
    final_selection: nullable(FINAL_SELECTION_SCHEMA),
    node_status: { type: "array", minItems: 6, maxItems: 6, items: NODE_STATUS_SCHEMA }
  },
  required: [
    ...COMMON_REQUIRED,
    "run_id",
    "request_id",
    "status",
    "input_versions",
    "scene_spec",
    "content_analysis_patches",
    "profile_patch",
    "eligible_candidate_ids",
    "review_candidate_ids",
    "final_selection",
    "node_status"
  ]
});

for (const schema of [
  EVIDENCE_REFERENCE_SCHEMA,
  FIELD_CONFIDENCE_SCHEMA,
  CONTENT_ANALYSIS_PATCH_SCHEMA,
  PROFILE_PATCH_SCHEMA,
  SCENE_SPEC_SCHEMA,
  FINAL_SELECTION_SCHEMA,
  RECOMMENDATION_STATE_SCHEMA
]) {
  deepFreeze(schema);
}

export const HERMES_CONTRACT_SCHEMAS = Object.freeze({
  [HERMES_CONTRACT_TYPES.CONTENT_ANALYSIS_PATCH]: CONTENT_ANALYSIS_PATCH_SCHEMA,
  [HERMES_CONTRACT_TYPES.PROFILE_PATCH]: PROFILE_PATCH_SCHEMA,
  [HERMES_CONTRACT_TYPES.SCENE_SPEC]: SCENE_SPEC_SCHEMA,
  [HERMES_CONTRACT_TYPES.FINAL_SELECTION]: FINAL_SELECTION_SCHEMA,
  [HERMES_CONTRACT_TYPES.RECOMMENDATION_STATE]: RECOMMENDATION_STATE_SCHEMA
});

function deepFreeze(value) {
  if (!value || typeof value !== "object") return value;
  if (!Object.isFrozen(value)) Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}
