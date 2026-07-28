import { createHash } from "node:crypto";
import {
  buildInitialProfilePreviewRequest,
  buildHermesProfilePreviewPrompt,
  materializeInitialProfileInsight,
  resolveInitialProfilePreview,
  validateInitialProfileInsight,
  validateInitialProfileInsightDraft
} from "./profile-preview.mjs";
import { validateBehaviorEvidenceBatch } from "./behavior-evidence.mjs";

export const PROFILE_ADJUDICATION_SCHEMA_VERSION = "1.0";
export const PROFILE_ADJUDICATION_CONFIRMATION = "SUBMIT_PROFILE_ADJUDICATION";
export const PROFILE_ACCEPTANCE_CONFIRMATION = "ACCEPT_PROFILE_PREVIEW_FOR_INITIALIZATION";
export const PROFILE_REVISION_PROMPT_VERSION = "task-014-profile-revision-v1";

export const PROFILE_ADJUDICATION_VERDICTS = Object.freeze([
  "accurate",
  "partial",
  "wrong-induction",
  "overreach",
  "wrong-number",
  "not-actionable"
]);
const DIMENSIONS = Object.freeze([
  "stable_interests",
  "emerging_interests",
  "content_form_preferences",
  "scene_preferences",
  "exploration_tendencies",
  "creator_observations"
]);

export function buildAdjudicationReview(preview) {
  if (!preview?.insight?.dimensions) {
    throw adjudicationError("INVALID_PREVIEW", "预览缺少可裁决的 insight");
  }
  return {
    schema_version: PROFILE_ADJUDICATION_SCHEMA_VERSION,
    profile_id: preview.profile_id,
    batch_id: preview.batch_id,
    preview_schema_version: preview.schema_version,
    claims: flattenClaims(preview),
    verdict_options: [...PROFILE_ADJUDICATION_VERDICTS],
    coverage_check: {
      known_interests: [],
      known_scenes: [],
      missing_from_profile: []
    }
  };
}

export function validateProfileAdjudication(value, preview, options = {}) {
  const errors = [];
  const expectedClaims = flattenClaims(preview);
  const expectedById = new Map(expectedClaims.map((claim) => [claim.claim_id, claim]));
  if (value?.schema_version !== PROFILE_ADJUDICATION_SCHEMA_VERSION) {
    errors.push(finding("schema_version", "invalid"));
  }
  if (value?.profile_id !== preview?.profile_id) errors.push(finding("profile_id", "scope_mismatch"));
  if (value?.batch_id !== preview?.batch_id) errors.push(finding("batch_id", "scope_mismatch"));
  if (!isIso(value?.adjudicated_at)) errors.push(finding("adjudicated_at", "invalid"));
  if (!Array.isArray(value?.claim_verdicts)) {
    errors.push(finding("claim_verdicts", "invalid_array"));
    return uniqueFindings(errors);
  }
  if (options.requireAny !== false && value.claim_verdicts.length === 0) {
    errors.push(finding("claim_verdicts", "non_empty_required"));
  }
  const seen = new Set();
  for (let index = 0; index < value.claim_verdicts.length; index += 1) {
    const verdict = value.claim_verdicts[index];
    const path = `claim_verdicts.${index}`;
    const claimId = clean(verdict?.claim_id, 100);
    const expected = expectedById.get(claimId)
      ?? expectedClaims.find((claim) =>
        claim.dimension === verdict?.dimension
          && labelsReferToSameClaim(claim.label, verdict?.label));
    if (!expected) {
      errors.push(finding(`${path}.claim_id`, "outside_preview"));
      continue;
    }
    if (seen.has(expected.claim_id)) {
      errors.push(finding(`${path}.claim_id`, "duplicate"));
    }
    seen.add(expected.claim_id);
    if (claimId && claimId !== expected.claim_id) {
      errors.push(finding(`${path}.claim_id`, "mismatch"));
    }
    if (verdict?.dimension !== expected.dimension) {
      errors.push(finding(`${path}.dimension`, "mismatch"));
    }
    if (!labelsReferToSameClaim(expected.label, verdict?.label)) {
      errors.push(finding(`${path}.label`, "mismatch"));
    }
    if (!PROFILE_ADJUDICATION_VERDICTS.includes(verdict?.verdict)) {
      errors.push(finding(`${path}.verdict`, "invalid"));
    }
    if (["partial", "wrong-induction", "overreach", "wrong-number"].includes(verdict?.verdict)
      && options.requireComments
      && !clean(verdict?.comment, 1000)) {
      errors.push(finding(`${path}.comment`, "required_for_revision"));
    }
  }
  if (options.requireComplete === true) {
    for (const claim of expectedClaims) {
      if (!seen.has(claim.claim_id)) {
        errors.push(finding("claim_verdicts", `missing:${claim.claim_id}`));
      }
    }
  }
  validateCoverage(value?.coverage_check, errors);
  return uniqueFindings(errors);
}

export function canonicalizeAdjudication(value, preview, options = {}) {
  const candidate = value?.schema_version
    ? value
    : { ...value, schema_version: PROFILE_ADJUDICATION_SCHEMA_VERSION };
  const errors = validateProfileAdjudication(candidate, preview, options);
  if (errors.length > 0) {
    throw adjudicationError(
      "INVALID_PROFILE_ADJUDICATION",
      `画像裁决无效：${errors[0].path}/${errors[0].code}`
    );
  }
  const expected = new Map(flattenClaims(preview).map((claim) => [claim.claim_id, claim]));
  return {
    schema_version: PROFILE_ADJUDICATION_SCHEMA_VERSION,
    profile_id: preview.profile_id,
    batch_id: preview.batch_id,
    adjudicated_at: new Date(candidate.adjudicated_at).toISOString(),
    claim_verdicts: [...candidate.claim_verdicts]
      .map((verdict) => {
        const claim = expected.get(verdict.claim_id)
          ?? [...expected.values()].find((item) =>
            item.dimension === verdict.dimension
              && labelsReferToSameClaim(item.label, verdict.label));
        return {
          claim_id: claim.claim_id,
          dimension: claim.dimension,
          label: claim.label,
          verdict: verdict.verdict,
          comment: clean(verdict.comment, 1000)
        };
      })
      .sort((left, right) => left.claim_id.localeCompare(right.claim_id)),
    coverage_check: normalizeCoverage(candidate.coverage_check),
    source_preview_generated_at: preview.insight.generated_at
  };
}

/**
 * 把裁决变成下一轮 Hermes 的输入。错误结论不会被静默当成正确；
 * partial 和用户补充的缺失项会明确进入 revision_feedback。
 */
export function buildProfileRevisionRequest(input = {}) {
  const batchErrors = validateBehaviorEvidenceBatch(input.behaviorEvidenceBatch);
  if (batchErrors.length > 0) {
    throw adjudicationError(
      "INVALID_BEHAVIOR_EVIDENCE_BATCH",
      `${batchErrors[0].path}/${batchErrors[0].code}`
    );
  }
  const preview = input.preview;
  if (input.behaviorEvidenceBatch.profile_id !== preview?.profile_id) {
    throw adjudicationError("PROFILE_REVISION_SCOPE_MISMATCH", "新证据包与原画像不属于同一 profile");
  }
  const adjudication = canonicalizeAdjudication(input.adjudication, preview, {
    requireComplete: false,
    requireComments: true
  });
  const base = buildInitialProfilePreviewRequest({
    behaviorEvidenceBatch: input.behaviorEvidenceBatch,
    sceneCards: input.sceneCards,
    requestId: `revision_${sha256(`${preview.batch_id}|${adjudication.adjudicated_at}`)}`,
    now: input.now ?? new Date()
  }).request;
  return {
    schema_version: PROFILE_ADJUDICATION_SCHEMA_VERSION,
    request_type: "ProfileInsightRevisionRequest",
    revision_id: `profile_revision_${sha256(`${preview.batch_id}|${adjudication.adjudicated_at}`).slice(0, 24)}`,
    profile_id: preview.profile_id,
    batch_id: base.batch_id,
    original_preview_batch_id: preview.batch_id,
    created_at: base.created_at,
    result_valid_until: base.result_valid_until,
    prompt_version: PROFILE_REVISION_PROMPT_VERSION,
    base_request: base,
    original_insight: structuredClone(preview.insight),
    adjudication,
    revision_feedback: {
      rejected_claims: adjudication.claim_verdicts
        .filter((item) => ["wrong-induction", "overreach", "wrong-number", "not-actionable"].includes(item.verdict)),
      partial_claims: adjudication.claim_verdicts.filter((item) => item.verdict === "partial"),
      accepted_claims: adjudication.claim_verdicts.filter((item) => item.verdict === "accurate"),
      coverage_check: structuredClone(adjudication.coverage_check)
    },
    output_contract: base.output_contract
  };
}

export function buildHermesProfileRevisionPrompt(request) {
  return [
    "根据产品负责人逐条裁决，修订 B站用户初始画像。",
    `修订提示版本：${PROFILE_REVISION_PROMPT_VERSION}。`,
    "不得调用工具、访问网络、读写文件或索取新的用户数据。",
    "只依据 base_request 的 fact sheet、全量 semantic_evidence、原始画像和 revision_feedback。",
    "输出必须是 base_request.output_contract 要求的草案 JSON，不要 Markdown 或 bookkeeping 字段。",
    "这是可选的选择性裁决；未出现在 adjudication 中的原结论不是 accurate，也不是 rejected，必须结合完整证据重新分析。",
    "accurate 结论可以保留；partial 不是错误，必须结合 comment 和新证据修正其边界、表述或归类，保留仍有证据支持的部分。",
    "wrong、overreach、wrong-number、not-actionable 的 comment 说明了原结论为什么有问题；理解原因后重新分析，避免生成同类越界结论。",
    "coverage_check 和关注关系是新增分析上下文，允许 Hermes 基于全部事实形成不同于原画像的新结论。",
    "关注只证明用户关注了该创作者，不等于喜欢其全部内容；点赞、收藏不作为偏好权重。",
    "在现有维度内区分长期兴趣、近期事件、一次性问题解决需求、系列/剧集追更和创作者观看观察，不新增独立必填维度。",
    "场景证据不足时明确写入 uncertainty_notes，不硬凑场景结论。",
    "",
    JSON.stringify(request)
  ].join("\n");
}

export function validateProfileRevisionDraft(value, request) {
  // 本地只做 Schema、值域与事实一致性校验；如何吸收裁决由 Hermes 判断。
  return validateInitialProfileInsightDraft(value, request.base_request);
}

export function resolveProfileRevision(input = {}) {
  const validationErrors = validateInitialProfileInsight(
    input.hermesOutput,
    input.request.base_request
  );
  const preview = resolveInitialProfilePreview({
    request: input.request.base_request,
    hermesOutput: input.hermesOutput,
    behaviorEvidenceBatch: input.behaviorEvidenceBatch,
    now: input.now
  });
  preview.revision = {
    revision_id: input.request.revision_id,
    source_preview_generated_at: input.request.original_insight.generated_at,
    adjudication_at: input.request.adjudication.adjudicated_at,
    rejected_claim_count: input.request.revision_feedback.rejected_claims.length,
    partial_claim_count: input.request.revision_feedback.partial_claims.length
  };
  preview.original_insight = structuredClone(input.request.original_insight);
  preview.validation_errors = uniqueFindings([
    ...preview.validation_errors,
    ...validationErrors
  ]);
  preview.status = preview.validation_errors.length === 0 ? "ready" : "rejected";
  preview.product_review = {
    required: false,
    decision: null,
    reasons: []
  };
  return preview;
}

export function buildAdjudicatedInsight(preview, adjudication) {
  const canonical = canonicalizeAdjudication(adjudication, preview, {
    requireComplete: true
  });
  const requiresRevision = canonical.claim_verdicts.some((item) => item.verdict !== "accurate");
  if (requiresRevision) {
    throw adjudicationError(
      "PROFILE_REVISION_REQUIRED",
      "存在 partial 或被否决结论，必须先交给 Hermes 修订，不能由代码删除后直接接受"
    );
  }
  const verdictByClaim = new Map(canonical.claim_verdicts.map((item) => [item.claim_id, item]));
  const dimensions = {};
  for (const dimension of DIMENSIONS) {
    dimensions[dimension] = (preview.insight.dimensions?.[dimension] ?? []).map((claim) => {
      const verdict = verdictByClaim.get(claimId(preview, dimension, claim));
      return {
        ...structuredClone(claim),
        adjudication: {
          claim_id: verdict.claim_id,
          verdict: verdict.verdict
        }
      };
    });
  }
  return {
    ...structuredClone(preview.insight),
    dimensions,
    uncertainty_notes: [
      ...new Set([
        ...(preview.insight.uncertainty_notes ?? []),
        ...canonical.coverage_check.missing_from_profile.map((item) => `用户指出待补充：${item}`)
      ])
    ]
  };
}

export function summarizeAdjudication(value) {
  const verdicts = value?.claim_verdicts ?? [];
  const count = (verdict) => verdicts.filter((item) => item.verdict === verdict).length;
  return {
    total: verdicts.length,
    accurate: count("accurate"),
    partial: count("partial"),
    rejected: verdicts.filter((item) =>
      ["wrong-induction", "overreach", "wrong-number", "not-actionable"].includes(item.verdict)
    ).length,
    complete: verdicts.length > 0 && verdicts.every((item) => item.verdict)
  };
}

function flattenClaims(preview) {
  const dimensions = preview?.insight?.dimensions ?? {};
  const claims = [];
  for (const dimension of DIMENSIONS) {
    for (const item of dimensions[dimension] ?? []) {
      const label = clean(item?.label ?? item?.scene_id ?? item?.creator_name, 200);
      if (!label) continue;
      claims.push({
        claim_id: claimId(preview, dimension, item),
        dimension,
        label,
        basis: clean(item?.basis, 40) || "unknown",
        confidence: Number.isFinite(item?.confidence) ? item.confidence : null,
        explanation: clean(item?.explanation ?? item?.recommendation, 600),
        supporting_refs: uniqueSupportingRefs(item?.supporting_refs)
      });
    }
  }
  return claims;
}

function claimId(preview, dimension, item) {
  return `claim_${sha256(stableStringify({
    profile_id: preview?.profile_id,
    batch_id: preview?.batch_id,
    dimension,
    label: item?.label ?? item?.scene_id ?? item?.creator_name,
    supporting_refs: uniqueSupportingRefs(item?.supporting_refs)
  })).slice(0, 24)}`;
}

function uniqueSupportingRefs(value) {
  const unique = new Map();
  for (const item of Array.isArray(value) ? value : []) {
    unique.set(stableStringify(item), structuredClone(item));
  }
  return [...unique.values()];
}

function validateCoverage(value, errors) {
  for (const field of ["known_interests", "known_scenes", "missing_from_profile"]) {
    if (value?.[field] !== undefined
      && (!Array.isArray(value[field]) || value[field].length > 20
        || value[field].some((item) => !clean(item, 200)))) {
      errors.push(finding(`coverage_check.${field}`, "invalid_array"));
    }
  }
}

function normalizeCoverage(value = {}) {
  return {
    known_interests: normalizeStrings(value.known_interests),
    known_scenes: normalizeStrings(value.known_scenes),
    missing_from_profile: normalizeStrings(value.missing_from_profile)
  };
}

function normalizeStrings(value) {
  return [...new Set((Array.isArray(value) ? value : [])
    .map((item) => clean(item, 200)).filter(Boolean))].slice(0, 20);
}

function labelsReferToSameClaim(expected, actual) {
  const left = clean(expected, 200);
  const right = clean(actual, 200);
  if (left === right) return true;
  // 兼容早期裁决模板把场景名显示为 “scene_id（中文名）” 的格式。
  return clean(right.split("（")[0], 200) === left;
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function isIso(value) {
  return typeof value === "string"
    && !Number.isNaN(Date.parse(value))
    && new Date(value).toISOString() === value;
}

function clean(value, maximum) {
  return typeof value === "string" || typeof value === "number"
    ? String(value).trim().slice(0, maximum)
    : "";
}

function finding(path, code) {
  return { path, code };
}

function uniqueFindings(values) {
  const seen = new Set();
  return values.filter((item) => {
    const key = `${item.path}/${item.code}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function adjudicationError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
