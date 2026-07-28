import { randomUUID } from "node:crypto";
import { CONTENT_TYPES, CREATOR_STYLES, TAXONOMY_VERSION, TOPICS } from "../recommendation-core/taxonomy.mjs";
import { ORDINAL_LEVELS } from "../recommendation-core/schema.mjs";
import {
  createSceneSpecFallback,
  EVIDENCE_REFERENCE_SCHEMA,
  PACE_VALUES,
  SCENE_SPEC_SCHEMA,
  validateContractStructure,
  validateHermesPayloadSafety,
  validateSceneSpec
} from "../hermes-contracts/index.mjs";

export const SCENE_COMPILER_SCHEMA_VERSION = "1.0";
export const SCENE_COMPILER_PROMPT_VERSION = "task-012-scene-compiler-v1";
export const SCENE_COMPILER_TTL_MINUTES = 30;
export const SCENE_COMPILER_PROFILE_SUMMARY_MAX_CHARS = 800;

const SCREEN_ASSUMPTION_FIELD = "context.screen_availability";
const SCREEN_NONE_PATTERNS = [
  /不(?:可以|能|会)看(?:手机|屏幕|画面)/u,
  /不看(?:手机|屏幕|画面)/u,
  /不能看(?:手机|屏幕|画面)/u,
  /没法看(?:手机|屏幕|画面)/u,
  /无需看(?:手机|屏幕|画面)|不用看(?:手机|屏幕|画面)/u,
  /只(?:想)?听/u,
  /闭眼/u,
  /无屏幕/u,
  /开车|驾驶/u,
  /\b(?:audio[- ]only|eyes closed|driving|without (?:a )?screen)\b/iu
];
const SCREEN_OCCASIONAL_PATTERNS = [
  /偶尔看(?:手机|屏幕|画面)/u,
  /不方便一直看|不能一直看|不能持续看/u,
  /间歇看/u,
  /\b(?:occasional|glance|sometimes watch)\b/iu
];
const SCREEN_AVAILABLE_PATTERNS = [
  /可以(?:持续)?看(?:手机|屏幕|画面)/u,
  /能(?:持续)?看(?:手机|屏幕|画面)/u,
  /会(?:持续)?看(?:手机|屏幕|画面)/u,
  /盯着(?:手机|屏幕|画面)/u,
  /看视频/u,
  /\b(?:screen available|can watch|watching the screen)\b/iu
];

export function buildSceneCompilationRequest(input = {}) {
  const userDescription = requiredText(input.userDescription, "userDescription", 280);
  const profileSummary = requiredText(
    input.profileSummary,
    "profileSummary",
    SCENE_COMPILER_PROFILE_SUMMARY_MAX_CHARS
  );
  const presetSceneCards = assertPresetSceneCards(input.presetSceneCards);
  const safetyFindings = validateHermesPayloadSafety({
    user_description: userDescription,
    profile_summary: profileSummary
  });
  if (safetyFindings.length > 0) {
    const first = safetyFindings[0];
    throw new TypeError(`场景编译输入包含禁止字段：${first.path}/${first.code}`);
  }

  const now = toIso(input.now ?? new Date());
  const requestId = safeIdentifier(input.requestId ?? `req_scene_${randomUUID()}`, "requestId");
  const sceneId = safeSceneId(input.sceneId ?? `scene_temp_${requestId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 90)}`);
  const profileId = safeIdentifier(input.profileId ?? "profile_summary", "profileId");
  const fallbackSceneId = input.fallbackSceneId === null || input.fallbackSceneId === undefined
    ? null
    : safeSceneId(input.fallbackSceneId);
  if (fallbackSceneId && !presetSceneCards.some((scene) => scene.scene_id === fallbackSceneId)) {
    throw new TypeError(`fallbackSceneId 不在固定场景模板中：${fallbackSceneId}`);
  }
  const expiresAt = toIso(input.expiresAt ?? new Date(Date.parse(now) + SCENE_COMPILER_TTL_MINUTES * 60 * 1000));
  if (Date.parse(expiresAt) <= Date.parse(now)) throw new TypeError("expiresAt 必须晚于请求时间");
  if (Date.parse(expiresAt) - Date.parse(now) > SCENE_COMPILER_TTL_MINUTES * 60 * 1000) {
    throw new TypeError(`expiresAt 不能超过请求时间 ${SCENE_COMPILER_TTL_MINUTES} 分钟`);
  }

  const evidenceRefs = [
    evidenceRef(`user_request:${requestId}`, "user_request", SCENE_COMPILER_SCHEMA_VERSION, now),
    evidenceRef(
      `profile_summary:${profileId}`,
      "profile_summary",
      String(input.profileSummaryVersion ?? "profile-summary-v1"),
      now
    ),
    ...presetSceneCards.map((scene) =>
      evidenceRef(`scene:${scene.scene_id}`, "scene_template", String(scene.schema_version ?? "2.0"), now))
  ];
  const screenConstraint = detectExplicitScreenConstraint(userDescription);
  const request = {
    schema_version: SCENE_COMPILER_SCHEMA_VERSION,
    request_id: requestId,
    scene_id: sceneId,
    created_at: now,
    expires_at: expiresAt,
    role: "scene_compiler",
    prompt_version: SCENE_COMPILER_PROMPT_VERSION,
    fallback_scene_id: fallbackSceneId,
    screen_condition: {
      explicit: screenConstraint !== null,
      required_maximum: screenConstraint
    },
    evidence_refs: evidenceRefs,
    hermes_input: {
      user_request: {
        evidence_ref_id: `user_request:${requestId}`,
        description: userDescription
      },
      profile_summary: {
        evidence_ref_id: `profile_summary:${profileId}`,
        summary: profileSummary
      },
      preset_scenes: presetSceneCards.map(sceneCardToTemplate),
      vocabulary: {
        taxonomy_version: TAXONOMY_VERSION,
        topics: TOPICS,
        content_types: CONTENT_TYPES,
        creator_styles: CREATOR_STYLES,
        ordinal_levels: ORDINAL_LEVELS,
        pace: PACE_VALUES
      }
    },
    output_schema: SCENE_SPEC_SCHEMA,
    instructions: sceneCompilerInstructions({
      sceneId,
      expiresAt,
      evidenceRefs,
      screenConstraint
    })
  };
  return structuredClone(request);
}

export function validateSceneCompilationOutput(value, request) {
  const requestErrors = validateSceneCompilationRequest(request);
  if (requestErrors.length > 0) {
    return requestErrors.map((item) => ({ ...item, path: `$request.${item.path}` }));
  }
  const allowedEvidenceRefIds = request.evidence_refs.map((item) => item.ref_id);
  const requiredEvidenceRefIds = [
    request.hermes_input.user_request.evidence_ref_id,
    request.hermes_input.profile_summary.evidence_ref_id
  ];
  const errors = validateSceneSpec(value, {
    expectedRuntime: "hermes",
    expectedPromptVersion: request.prompt_version,
    allowedEvidenceRefIds,
    requiredEvidenceRefIds
  });
  const expectedEvidenceRefs = new Map(request.evidence_refs.map((item) => [item.ref_id, item]));
  for (let index = 0; index < (value?.evidence_refs?.length ?? 0); index += 1) {
    const actual = value.evidence_refs[index];
    const expected = expectedEvidenceRefs.get(actual?.ref_id);
    if (expected && !sameEvidenceReference(actual, expected)) {
      errors.push(error(`evidence_refs.${index}`, "evidence_ref_mismatch"));
    }
  }
  if (value?.scene_type !== "temporary") errors.push(error("scene_type", "temporary_scene_required"));
  if (value?.scene_id !== request.scene_id) errors.push(error("scene_id", "scene_id_mismatch"));
  if (isCanonicalIso(value?.generated_at) && Date.parse(value.generated_at) < Date.parse(request.created_at)) {
    errors.push(error("generated_at", "before_request"));
  }
  if (isCanonicalIso(value?.valid_until) && Date.parse(value.valid_until) > Date.parse(request.expires_at)) {
    errors.push(error("valid_until", "exceeds_request_expiry"));
  }
  validateScreenConstraint(value, request, errors);
  return uniqueErrors(errors);
}

export function resolveSceneCompilation(input = {}) {
  const request = input.request;
  const output = input.hermesOutput;
  const errors = validateSceneCompilationOutput(output, request);
  if (errors.length === 0) {
    return {
      accepted: true,
      source: "hermes",
      scene_spec: structuredClone(output),
      scene_card: sceneSpecToSceneCard(output),
      persist_to_profile: false,
      validation_errors: [],
      fallback_action: null,
      clarification_prompt: null
    };
  }

  const fallbackScene = request?.fallback_scene_id
    ? (input.presetSceneCards ?? []).find((scene) => scene?.scene_id === request.fallback_scene_id)
    : null;
  if (fallbackScene) {
    try {
      const fallbackSpec = createSceneSpecFallback(fallbackScene, {
        now: request.created_at,
        validUntil: request.expires_at,
        evidenceRefs: request.evidence_refs
      }, errors);
      const fallbackErrors = validateSceneSpec(fallbackSpec);
      if (fallbackErrors.length === 0) {
        return {
          accepted: false,
          source: "preset_fallback",
          scene_spec: fallbackSpec,
          scene_card: sceneSpecToSceneCard(fallbackSpec),
          persist_to_profile: false,
          validation_errors: errors,
          fallback_action: "use_preset_scene",
          clarification_prompt: null
        };
      }
    } catch {
      // 固定模板损坏时继续走请求补充，不复制不可信输出。
    }
  }
  return {
    accepted: false,
    source: "clarification_required",
    scene_spec: null,
    scene_card: null,
    persist_to_profile: false,
    validation_errors: errors,
    fallback_action: "request_user_clarification",
    clarification_prompt: "我还不能可靠判断你现在是否方便看屏幕。请补充一句：可以持续看、只能偶尔看，还是完全不看？"
  };
}

export function sceneSpecToSceneCard(sceneSpec) {
  const errors = validateSceneSpec(sceneSpec);
  if (errors.length > 0) {
    const first = errors[0];
    throw new TypeError(`SceneSpec 无法转换为 Scene Card：${first.path}/${first.code}`);
  }
  return {
    schema_version: "2.0",
    scene_id: sceneSpec.scene_id,
    name: sceneSpec.name,
    type: sceneSpec.scene_type === "temporary" ? "temporary" : "preset",
    short_description: sceneSpec.short_description,
    intent: sceneSpec.intent,
    context: structuredClone(sceneSpec.context),
    preferences: {
      topics: weightsToMap(sceneSpec.soft_preferences.topics),
      content_types: weightsToMap(sceneSpec.soft_preferences.content_types),
      creator_styles: weightsToMap(sceneSpec.soft_preferences.creator_styles),
      duration_minutes: structuredClone(sceneSpec.soft_preferences.duration_minutes),
      information_density: sceneSpec.soft_preferences.information_density,
      minimum_listenability: sceneSpec.soft_preferences.minimum_listenability,
      maximum_visual_dependency: sceneSpec.soft_preferences.maximum_visual_dependency,
      maximum_emotional_intensity: sceneSpec.soft_preferences.maximum_emotional_intensity,
      pace: [...sceneSpec.soft_preferences.pace]
    },
    hard_constraints: structuredClone(sceneSpec.hard_constraints),
    ranking_weights: structuredClone(sceneSpec.ranking_weights),
    runtime_metadata: {
      source_contract: "SceneSpec",
      source_schema_version: sceneSpec.schema_version,
      prompt_version: sceneSpec.generated_by.prompt_version,
      generated_at: sceneSpec.generated_at,
      expires_at: sceneSpec.valid_until,
      temporary: sceneSpec.scene_type === "temporary",
      persist_to_profile: false
    }
  };
}

export function detectExplicitScreenConstraint(description) {
  const text = String(description ?? "").trim();
  if (!text) return null;
  if (SCREEN_NONE_PATTERNS.some((pattern) => pattern.test(text))) return "none";
  if (SCREEN_OCCASIONAL_PATTERNS.some((pattern) => pattern.test(text))) return "occasional";
  if (SCREEN_AVAILABLE_PATTERNS.some((pattern) => pattern.test(text))) return "available";
  return null;
}

export function validateSceneCompilationRequest(value) {
  const errors = [];
  if (value?.schema_version !== SCENE_COMPILER_SCHEMA_VERSION) errors.push(error("schema_version", "invalid_schema"));
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(value?.request_id ?? "")) errors.push(error("request_id", "invalid_identifier"));
  if (!/^scene_[A-Za-z0-9._-]{1,100}$/.test(value?.scene_id ?? "")) errors.push(error("scene_id", "invalid_identifier"));
  if (value?.role !== "scene_compiler") errors.push(error("role", "invalid_role"));
  if (value?.prompt_version !== SCENE_COMPILER_PROMPT_VERSION) errors.push(error("prompt_version", "invalid_prompt_version"));
  if (!isCanonicalIso(value?.created_at)) errors.push(error("created_at", "invalid_datetime"));
  if (!isCanonicalIso(value?.expires_at)) errors.push(error("expires_at", "invalid_datetime"));
  if (isCanonicalIso(value?.created_at) && isCanonicalIso(value?.expires_at)
    && Date.parse(value.expires_at) <= Date.parse(value.created_at)) {
    errors.push(error("expires_at", "invalid_time_order"));
  }
  if (isCanonicalIso(value?.created_at) && isCanonicalIso(value?.expires_at)
    && Date.parse(value.expires_at) - Date.parse(value.created_at) > SCENE_COMPILER_TTL_MINUTES * 60 * 1000) {
    errors.push(error("expires_at", "ttl_exceeds_limit"));
  }
  const evidenceIds = new Set();
  if (!Array.isArray(value?.evidence_refs) || value.evidence_refs.length < 3) {
    errors.push(error("evidence_refs", "missing"));
  } else {
    for (let index = 0; index < value.evidence_refs.length; index += 1) {
      const reference = value.evidence_refs[index];
      for (const finding of validateContractStructure(reference, EVIDENCE_REFERENCE_SCHEMA)) {
        const suffix = finding.path === "$" ? "" : finding.path.slice(1);
        errors.push({ ...finding, path: `evidence_refs.${index}${suffix}` });
      }
      if (evidenceIds.has(reference?.ref_id)) errors.push(error(`evidence_refs.${index}.ref_id`, "duplicate"));
      evidenceIds.add(reference?.ref_id);
    }
  }
  if (!cleanText(value?.hermes_input?.user_request?.description)) errors.push(error("hermes_input.user_request", "missing"));
  if (!cleanText(value?.hermes_input?.profile_summary?.summary)) errors.push(error("hermes_input.profile_summary", "missing"));
  if (!Array.isArray(value?.hermes_input?.preset_scenes) || value.hermes_input.preset_scenes.length === 0) {
    errors.push(error("hermes_input.preset_scenes", "missing"));
  }
  if (value?.output_schema !== SCENE_SPEC_SCHEMA
    && JSON.stringify(value?.output_schema) !== JSON.stringify(SCENE_SPEC_SCHEMA)) {
    errors.push(error("output_schema", "schema_mismatch"));
  }
  const userRefId = value?.hermes_input?.user_request?.evidence_ref_id;
  const profileRefId = value?.hermes_input?.profile_summary?.evidence_ref_id;
  if (!evidenceIds.has(userRefId)) errors.push(error("hermes_input.user_request.evidence_ref_id", "unknown_evidence_ref"));
  if (!evidenceIds.has(profileRefId)) errors.push(error("hermes_input.profile_summary.evidence_ref_id", "unknown_evidence_ref"));
  for (let index = 0; index < (value?.hermes_input?.preset_scenes?.length ?? 0); index += 1) {
    const preset = value.hermes_input.preset_scenes[index];
    if (!evidenceIds.has(preset?.evidence_ref_id)) {
      errors.push(error(`hermes_input.preset_scenes.${index}.evidence_ref_id`, "unknown_evidence_ref"));
    }
  }
  const requiredMaximum = value?.screen_condition?.required_maximum;
  if (typeof value?.screen_condition?.explicit !== "boolean") {
    errors.push(error("screen_condition.explicit", "invalid_type"));
  }
  if (![null, "none", "occasional", "available"].includes(requiredMaximum)) {
    errors.push(error("screen_condition.required_maximum", "invalid_enum"));
  }
  if (typeof value?.screen_condition?.explicit === "boolean"
    && value.screen_condition.explicit !== (requiredMaximum !== null)) {
    errors.push(error("screen_condition", "inconsistent_screen_condition"));
  }
  if (value?.fallback_scene_id !== null && value?.fallback_scene_id !== undefined
    && !(value?.hermes_input?.preset_scenes ?? []).some((scene) => scene?.scene_id === value.fallback_scene_id)) {
    errors.push(error("fallback_scene_id", "unknown_preset_scene"));
  }
  for (const finding of validateHermesPayloadSafety(value?.hermes_input)) errors.push(finding);
  return uniqueErrors(errors);
}

function validateScreenConstraint(value, request, errors) {
  const screen = value?.context?.screen_availability;
  const requiredMaximum = request?.screen_condition?.required_maximum ?? null;
  if (requiredMaximum === "none" && screen !== "none") {
    errors.push(error("context.screen_availability", "conflicts_with_explicit_no_screen"));
  }
  if (requiredMaximum === "occasional" && screen === "available") {
    errors.push(error("context.screen_availability", "exceeds_explicit_screen_availability"));
  }
  if (!request?.screen_condition?.explicit) {
    if (screen === "available") errors.push(error("context.screen_availability", "non_conservative_inference"));
    const assumption = (value?.assumptions ?? []).find((item) => item.field === SCREEN_ASSUMPTION_FIELD);
    if (!assumption) {
      errors.push(error("assumptions", "missing_screen_assumption"));
    } else if (!assumption.evidence_ref_ids?.includes(request.hermes_input.user_request.evidence_ref_id)) {
      errors.push(error("assumptions", "screen_assumption_missing_user_evidence"));
    }
  }
}

function sceneCardToTemplate(scene) {
  return {
    evidence_ref_id: `scene:${scene.scene_id}`,
    scene_id: scene.scene_id,
    name: scene.name,
    short_description: scene.short_description,
    intent: scene.intent,
    context: structuredClone(scene.context),
    preferences: {
      topics: weightsFromMap(scene.preferences?.topics),
      content_types: weightsFromMap(scene.preferences?.content_types),
      creator_styles: weightsFromMap(scene.preferences?.creator_styles),
      duration_minutes: structuredClone(scene.preferences?.duration_minutes),
      information_density: scene.preferences?.information_density,
      minimum_listenability: scene.preferences?.minimum_listenability,
      maximum_visual_dependency: scene.preferences?.maximum_visual_dependency,
      maximum_emotional_intensity: scene.preferences?.maximum_emotional_intensity,
      pace: [...(scene.preferences?.pace ?? [])]
    },
    hard_constraints: structuredClone(scene.hard_constraints),
    ranking_weights: structuredClone(scene.ranking_weights)
  };
}

function sceneCompilerInstructions(context) {
  const evidenceIds = context.evidenceRefs.map((item) => item.ref_id);
  return [
    "你是 B站个人内容策展系统的场景编译器，只把用户当前需求转换成临时 SceneSpec。",
    "只输出给定 JSON Schema；不要输出 Markdown、隐藏思维过程或完整用户画像。",
    `scene_id 必须原样使用 ${context.sceneId}，scene_type 必须为 temporary。`,
    `generated_by.runtime=hermes、generated_by.role=scene_compiler、generated_by.prompt_version=${SCENE_COMPILER_PROMPT_VERSION}。`,
    `evidence_refs 只能从本次输入复制，不得新增：${evidenceIds.join("、")}。`,
    "用户当前描述和画像摘要只用于这一轮；persist_to_profile 由程序固定为 false，不能把临时场景写成长长期偏好。",
    "硬约束只放确定不能接受的条件，主题、内容类型和创作者风格只能使用给定词表。",
    "必须明确注意力、屏幕可用性、时长、最低可听性、最高画面依赖、情绪强度和节奏。",
    context.screenConstraint === null
      ? "用户没有明确屏幕条件：screen_availability 只能推断为 none 或 occasional，并在 assumptions 中记录依据，引用 user_request 证据。"
      : `用户已明确屏幕上限为 ${context.screenConstraint}，不得生成更宽松的屏幕条件。`,
    "ranking_weights 五项之和必须严格等于 1；软偏好不得与硬排除冲突。",
    `generated_at 不得早于请求时间，valid_until 不得晚于 ${context.expiresAt}。`,
    "字段置信度必须覆盖 SceneSpec 规定的十个关键字段；证据不足时降低置信度，不得伪造 known。"
  ].join("\n");
}

function assertPresetSceneCards(value) {
  if (!Array.isArray(value) || value.length === 0) throw new TypeError("presetSceneCards 必须是非空数组");
  const ids = new Set();
  return value.map((scene, index) => {
    if (!scene || typeof scene !== "object" || Array.isArray(scene)) throw new TypeError(`presetSceneCards.${index} 必须是对象`);
    const sceneId = safeSceneId(scene.scene_id);
    if (ids.has(sceneId)) throw new TypeError(`presetSceneCards 包含重复场景：${sceneId}`);
    ids.add(sceneId);
    if (!cleanText(scene.name) || !scene.context || !scene.preferences || !scene.hard_constraints || !scene.ranking_weights) {
      throw new TypeError(`presetSceneCards.${index} 缺少 Scene Card 核心字段`);
    }
    const contractView = createSceneSpecFallback(scene, {
      now: "2026-01-01T00:00:00.000Z",
      validUntil: "2026-01-01T00:30:00.000Z"
    });
    const validationErrors = validateSceneSpec(contractView);
    if (validationErrors.length > 0) {
      const first = validationErrors[0];
      throw new TypeError(`presetSceneCards.${index} 不符合 Scene Card 契约：${first.path}/${first.code}`);
    }
    return structuredClone(scene);
  });
}

function evidenceRef(refId, kind, sourceVersion, observedAt) {
  return { ref_id: refId, kind, source_version: sourceVersion, observed_at: observedAt };
}

function weightsFromMap(value) {
  return Object.entries(value ?? {})
    .map(([item, weight]) => ({ value: item, weight }))
    .sort((left, right) => right.weight - left.weight || left.value.localeCompare(right.value, "zh-CN"));
}

function weightsToMap(value) {
  return Object.fromEntries(
    [...value].sort((left, right) => right.weight - left.weight || left.value.localeCompare(right.value, "zh-CN"))
      .map((item) => [item.value, item.weight])
  );
}

function requiredText(value, field, maxLength) {
  const text = cleanText(value);
  if (!text) throw new TypeError(`${field} 不能为空`);
  if (text.length > maxLength) throw new TypeError(`${field} 最多 ${maxLength} 个字符`);
  return text;
}

function safeIdentifier(value, field) {
  const text = requiredText(value, field, 120);
  if (!/^[A-Za-z0-9._-]+$/.test(text)) throw new TypeError(`${field} 只能包含字母、数字、点、下划线和连字符`);
  return text;
}

function safeSceneId(value) {
  const text = requiredText(value, "sceneId", 106);
  if (!/^scene_[A-Za-z0-9._-]{1,100}$/.test(text)) throw new TypeError(`场景 ID 不合法：${text}`);
  return text;
}

function cleanText(value) {
  return typeof value === "string" ? value.trim() : "";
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

function error(path, code) {
  return { path, code };
}

function sameEvidenceReference(left, right) {
  return left?.ref_id === right?.ref_id
    && left?.kind === right?.kind
    && left?.source_version === right?.source_version
    && left?.observed_at === right?.observed_at
    && Object.keys(left ?? {}).length === Object.keys(right ?? {}).length;
}

function uniqueErrors(errors) {
  const seen = new Set();
  return errors.filter((item) => {
    const signature = `${item.path}|${item.code}`;
    if (seen.has(signature)) return false;
    seen.add(signature);
    return true;
  });
}
