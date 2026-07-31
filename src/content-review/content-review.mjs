import { createHash, randomUUID } from "node:crypto";
import {
  CONTENT_ANALYSIS_PATCH_SCHEMA,
  EVIDENCE_REFERENCE_SCHEMA,
  validateContentAnalysisPatch,
  validateContractStructure,
  validateHermesPayloadSafety
} from "../hermes-contracts/index.mjs";
import { CONTENT_TYPES, CREATOR_STYLES, TAXONOMY_VERSION, TOPICS } from "../recommendation-core/taxonomy.mjs";
import {
  DEFAULT_ELIGIBILITY_PROFILE as DEFAULT_USER_PROFILE,
  ELIGIBILITY_MODES,
  evaluateEligibility
} from "../recommendation-core/eligibility.mjs";
import {
  ORDINAL_LEVELS,
  validateVideoItem
} from "../recommendation-core/schema.mjs";

export const CONTENT_REVIEW_SCHEMA_VERSION = "1.0";
export const CONTENT_REVIEW_PROMPT_VERSION = "task-012-content-review-v1";
export const CONTENT_REVIEW_REQUEST_TTL_MINUTES = 30;
export const CONTENT_REVIEW_RESULT_TTL_DAYS = 30;
export const DEFAULT_MAX_DEEP_REVIEWS = 20;

export const CONTENT_REVIEW_FIELDS = Object.freeze([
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
export const DEEP_REVIEW_FIELDS = Object.freeze([
  "listenability",
  "visual_dependency",
  "suitable_scenes"
]);
export const PUBLIC_REVIEW_EVIDENCE_KINDS = Object.freeze([
  "public_subtitle_summary",
  "public_audio_summary",
  "public_chapter_summary"
]);

const REVIEW_DEPTHS = Object.freeze(["metadata", "deep"]);
const PACE_VALUES = Object.freeze(["relaxed", "steady", "fast"]);
const REVIEW_TRIGGER_CODES = new Set([
  "listenability_review_required",
  "visual_dependency_review_required"
]);
const CRITICAL_FIELDS = new Set(["listenability", "visual_dependency"]);

export function deriveContentVersion(video) {
  assertReviewableVideo(video);
  const stableInput = {
    video_id: video.video_id,
    title: video.title,
    description: video.description ?? null,
    up_name: video.up_name,
    duration_seconds: video.duration_seconds,
    published_at: video.published_at ?? null,
    platform_category: video.capture_metadata?.platform_category ?? null,
    content_kind: video.content_kind ?? null
  };
  return `content-v1-${sha256(stableStringify(stableInput))}`;
}

export function buildContentAnalysisRequest(input = {}) {
  const video = structuredClone(input.video);
  assertReviewableVideo(video);
  const reviewDepth = input.reviewDepth ?? "metadata";
  if (!REVIEW_DEPTHS.includes(reviewDepth)) throw new TypeError(`reviewDepth 不合法：${String(reviewDepth)}`);
  const sceneCards = normalizeSceneCards(input.sceneCards);
  const evidenceSummaries = normalizeEvidenceSummaries(input.evidenceSummaries, input.now);
  if (reviewDepth === "metadata" && evidenceSummaries.length > 0) {
    throw new TypeError("metadata review 不接收字幕、音频或章节摘要");
  }
  if (reviewDepth === "deep" && evidenceSummaries.length === 0) {
    throw new TypeError("deep review 至少需要一项已合法取得的公开视频摘要证据");
  }

  const now = toIso(input.now ?? new Date());
  const responseDueAt = toIso(input.responseDueAt
    ?? new Date(Date.parse(now) + CONTENT_REVIEW_REQUEST_TTL_MINUTES * 60 * 1000));
  const resultValidUntil = toIso(input.resultValidUntil
    ?? new Date(Date.parse(now) + CONTENT_REVIEW_RESULT_TTL_DAYS * 24 * 60 * 60 * 1000));
  assertTimeWindow(now, responseDueAt, resultValidUntil);
  const requestId = safeIdentifier(input.requestId ?? `req_content_${randomUUID()}`, "requestId");
  const baseContentVersion = deriveContentVersion(video);
  const metadataDigest = baseContentVersion.replace(/^content-v1-/, "");
  const metadataRef = {
    ref_id: `video_metadata:${metadataDigest}`,
    kind: "public_video_metadata",
    source_version: baseContentVersion,
    observed_at: now
  };
  const evidenceRefs = [
    metadataRef,
    ...evidenceSummaries.map((item) => ({
      ref_id: item.ref_id,
      kind: item.kind,
      source_version: item.source_version,
      observed_at: item.observed_at
    }))
  ];
  const requiredReviewFields = reviewDepth === "deep"
    ? [...DEEP_REVIEW_FIELDS]
    : [...CONTENT_REVIEW_FIELDS];
  const allowedSceneIds = sceneCards.map((scene) => scene.scene_id);
  const request = {
    schema_version: CONTENT_REVIEW_SCHEMA_VERSION,
    request_id: requestId,
    video_id: video.video_id,
    base_content_version: baseContentVersion,
    review_depth: reviewDepth,
    created_at: now,
    response_due_at: responseDueAt,
    result_valid_until: resultValidUntil,
    role: "content_analyst",
    prompt_version: CONTENT_REVIEW_PROMPT_VERSION,
    cache_key: contentReviewCacheKey({
      videoId: video.video_id,
      baseContentVersion,
      reviewDepth,
      evidenceRefs
    }),
    required_review_fields: requiredReviewFields,
    allowed_scene_ids: allowedSceneIds,
    evidence_refs: evidenceRefs,
    hermes_input: {
      public_video: publicVideoInput(video, metadataRef.ref_id),
      coarse_analysis: coarseAnalysisInput(video),
      review_context: {
        review_depth: reviewDepth,
        strict_scene_ids: uniqueStrings(input.strictSceneIds ?? []),
        trigger_codes: uniqueStrings(input.triggerCodes ?? [])
      },
      evidence_summaries: evidenceSummaries.map((item) => ({
        evidence_ref_id: item.ref_id,
        kind: item.kind,
        summary: item.summary
      })),
      vocabulary: {
        taxonomy_version: TAXONOMY_VERSION,
        topics: TOPICS,
        content_types: CONTENT_TYPES,
        creator_styles: CREATOR_STYLES,
        ordinal_levels: ORDINAL_LEVELS,
        pace: PACE_VALUES,
        scene_ids: allowedSceneIds
      }
    },
    output_schema: CONTENT_ANALYSIS_PATCH_SCHEMA,
    instructions: contentReviewInstructions({
      reviewDepth,
      videoId: video.video_id,
      baseContentVersion,
      responseDueAt,
      resultValidUntil,
      evidenceRefs,
      requiredReviewFields
    })
  };
  const safetyErrors = validateHermesPayloadSafety(request.hermes_input);
  if (safetyErrors.length > 0) {
    const first = safetyErrors[0];
    throw new TypeError(`内容复审输入包含禁止字段：${first.path}/${first.code}`);
  }
  return structuredClone(request);
}

export function validateContentAnalysisRequest(value) {
  const errors = [];
  if (value?.schema_version !== CONTENT_REVIEW_SCHEMA_VERSION) errors.push(error("schema_version", "invalid_schema"));
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(value?.request_id ?? "")) errors.push(error("request_id", "invalid_identifier"));
  if (!cleanText(value?.video_id)) errors.push(error("video_id", "missing"));
  if (!/^content-v1-[a-f0-9]{64}$/.test(value?.base_content_version ?? "")) {
    errors.push(error("base_content_version", "invalid_content_version"));
  }
  if (!REVIEW_DEPTHS.includes(value?.review_depth)) errors.push(error("review_depth", "invalid_review_depth"));
  if (value?.role !== "content_analyst") errors.push(error("role", "invalid_role"));
  if (value?.prompt_version !== CONTENT_REVIEW_PROMPT_VERSION) errors.push(error("prompt_version", "invalid_prompt_version"));
  for (const field of ["created_at", "response_due_at", "result_valid_until"]) {
    if (!isCanonicalIso(value?.[field])) errors.push(error(field, "invalid_datetime"));
  }
  if (isCanonicalIso(value?.created_at) && isCanonicalIso(value?.response_due_at)) {
    const requestTtl = Date.parse(value.response_due_at) - Date.parse(value.created_at);
    if (requestTtl <= 0) errors.push(error("response_due_at", "invalid_time_order"));
    if (requestTtl > CONTENT_REVIEW_REQUEST_TTL_MINUTES * 60 * 1000) {
      errors.push(error("response_due_at", "ttl_exceeds_limit"));
    }
  }
  if (isCanonicalIso(value?.created_at) && isCanonicalIso(value?.result_valid_until)) {
    const resultTtl = Date.parse(value.result_valid_until) - Date.parse(value.created_at);
    if (resultTtl <= 0) errors.push(error("result_valid_until", "invalid_time_order"));
    if (resultTtl > CONTENT_REVIEW_RESULT_TTL_DAYS * 24 * 60 * 60 * 1000) {
      errors.push(error("result_valid_until", "ttl_exceeds_limit"));
    }
  }

  const expectedFields = value?.review_depth === "deep" ? DEEP_REVIEW_FIELDS : CONTENT_REVIEW_FIELDS;
  if (!sameStringSet(value?.required_review_fields, expectedFields)) {
    errors.push(error("required_review_fields", "review_fields_mismatch"));
  }
  if (!Array.isArray(value?.allowed_scene_ids) || value.allowed_scene_ids.some((item) => !cleanText(item))) {
    errors.push(error("allowed_scene_ids", "invalid_scene_ids"));
  }
  if (value?.output_schema !== CONTENT_ANALYSIS_PATCH_SCHEMA
    && JSON.stringify(value?.output_schema) !== JSON.stringify(CONTENT_ANALYSIS_PATCH_SCHEMA)) {
    errors.push(error("output_schema", "schema_mismatch"));
  }

  const evidenceIds = new Set();
  let metadataEvidenceCount = 0;
  let deepEvidenceCount = 0;
  if (!Array.isArray(value?.evidence_refs) || value.evidence_refs.length === 0) {
    errors.push(error("evidence_refs", "missing"));
  } else {
    for (let index = 0; index < value.evidence_refs.length; index += 1) {
      const reference = value.evidence_refs[index];
      for (const finding of validateContractStructure(reference, EVIDENCE_REFERENCE_SCHEMA)) {
        errors.push(prefixSchemaError(finding, `evidence_refs.${index}`));
      }
      if (evidenceIds.has(reference?.ref_id)) errors.push(error(`evidence_refs.${index}.ref_id`, "duplicate"));
      evidenceIds.add(reference?.ref_id);
      if (reference?.kind === "public_video_metadata") metadataEvidenceCount += 1;
      if (PUBLIC_REVIEW_EVIDENCE_KINDS.includes(reference?.kind)) deepEvidenceCount += 1;
    }
  }
  if (metadataEvidenceCount !== 1) errors.push(error("evidence_refs", "metadata_evidence_required"));
  if (value?.review_depth === "deep" && deepEvidenceCount === 0) {
    errors.push(error("evidence_refs", "deep_evidence_required"));
  }
  const publicVideoRef = value?.hermes_input?.public_video?.evidence_ref_id;
  if (!evidenceIds.has(publicVideoRef)) {
    errors.push(error("hermes_input.public_video.evidence_ref_id", "unknown_evidence_ref"));
  }
  for (let index = 0; index < (value?.hermes_input?.evidence_summaries?.length ?? 0); index += 1) {
    const summary = value.hermes_input.evidence_summaries[index];
    const evidence = (value?.evidence_refs ?? []).find((item) => item?.ref_id === summary?.evidence_ref_id);
    if (!evidenceIds.has(summary?.evidence_ref_id)) {
      errors.push(error(`hermes_input.evidence_summaries.${index}.evidence_ref_id`, "unknown_evidence_ref"));
    }
    if (!PUBLIC_REVIEW_EVIDENCE_KINDS.includes(summary?.kind)) {
      errors.push(error(`hermes_input.evidence_summaries.${index}.kind`, "invalid_evidence_kind"));
    }
    if (evidence && evidence.kind !== summary?.kind) {
      errors.push(error(`hermes_input.evidence_summaries.${index}.kind`, "evidence_kind_mismatch"));
    }
    if (!cleanText(summary?.summary) || summary.summary.length > 4000) {
      errors.push(error(`hermes_input.evidence_summaries.${index}.summary`, "invalid_summary"));
    }
  }
  if (value?.review_depth === "metadata" && (value?.hermes_input?.evidence_summaries?.length ?? 0) > 0) {
    errors.push(error("hermes_input.evidence_summaries", "metadata_review_cannot_use_deep_evidence"));
  }
  if (value?.review_depth === "deep"
    && (value?.hermes_input?.evidence_summaries?.length ?? 0) !== deepEvidenceCount) {
    errors.push(error("hermes_input.evidence_summaries", "deep_evidence_summary_mismatch"));
  }
  const strictSceneIds = value?.hermes_input?.review_context?.strict_scene_ids;
  if (!Array.isArray(strictSceneIds)
    || strictSceneIds.some((sceneId) => !value.allowed_scene_ids?.includes(sceneId))) {
    errors.push(error("hermes_input.review_context.strict_scene_ids", "unknown_scene"));
  }
  const triggerCodes = value?.hermes_input?.review_context?.trigger_codes;
  if (!Array.isArray(triggerCodes) || triggerCodes.some((code) => !REVIEW_TRIGGER_CODES.has(code))) {
    errors.push(error("hermes_input.review_context.trigger_codes", "invalid_trigger_code"));
  }
  const expectedCacheKey = contentReviewCacheKey({
    videoId: value?.video_id,
    baseContentVersion: value?.base_content_version,
    reviewDepth: value?.review_depth,
    evidenceRefs: value?.evidence_refs ?? []
  });
  if (value?.cache_key !== expectedCacheKey) errors.push(error("cache_key", "cache_key_mismatch"));
  for (const finding of validateHermesPayloadSafety(value?.hermes_input)) errors.push(finding);
  return uniqueErrors(errors);
}

export function validateContentAnalysisOutput(value, request) {
  const requestErrors = validateContentAnalysisRequest(request);
  if (requestErrors.length > 0) {
    return requestErrors.map((item) => ({ ...item, path: `$request.${item.path}` }));
  }
  const allowedEvidenceRefIds = request.evidence_refs.map((item) => item.ref_id);
  const requiredEvidenceRefIds = [...allowedEvidenceRefIds];
  const errors = validateContentAnalysisPatch(value, {
    expectedRuntime: "hermes",
    expectedPromptVersion: request.prompt_version,
    expectedVideoId: request.video_id,
    expectedBaseContentVersion: request.base_content_version,
    allowedEvidenceRefIds,
    requiredEvidenceRefIds,
    allowedSceneIds: request.allowed_scene_ids
  });
  const expectedEvidenceRefs = new Map(request.evidence_refs.map((item) => [item.ref_id, item]));
  for (let index = 0; index < (value?.evidence_refs?.length ?? 0); index += 1) {
    const actual = value.evidence_refs[index];
    const expected = expectedEvidenceRefs.get(actual?.ref_id);
    if (expected && !sameEvidenceReference(actual, expected)) {
      errors.push(error(`evidence_refs.${index}`, "evidence_ref_mismatch"));
    }
  }
  for (const field of request.required_review_fields) {
    if (value?.changes?.[field] === null || value?.changes?.[field] === undefined) {
      errors.push(error(`changes.${field}`, "required_review_field_missing"));
    }
    if (!(value?.field_confidence ?? []).some((item) => item?.field === field)) {
      errors.push(error("field_confidence", "missing_field_confidence", field));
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
  validateCriticalEvidence(value, request, errors);
  return uniqueErrors(errors);
}

export function resolveContentAnalysisReview(input = {}) {
  const request = input.request;
  const video = input.video;
  const now = toIso(input.now ?? new Date());
  const requestErrors = validateContentAnalysisRequest(request);
  const versionMatches = safeDeriveContentVersion(video) === request?.base_content_version;
  const boundaryErrors = [
    ...requestErrors,
    ...(!versionMatches ? [error("base_content_version", "video_changed_since_request")] : []),
    ...(versionMatches && !requestMatchesVideo(request, video)
      ? [error("hermes_input.public_video", "request_payload_mismatch")]
      : [])
  ];
  if (boundaryErrors.length === 0) {
    const cached = findCachedReview(input.cacheEntries, request, now);
    if (cached) {
      return acceptedReview("cache", video, cached.patch, request, cached);
    }
  }

  const outputBoundaryErrors = [
    ...boundaryErrors,
    ...(boundaryErrors.length === 0
      && isCanonicalIso(request?.response_due_at)
      && Date.parse(now) > Date.parse(request.response_due_at)
      ? [error("response_due_at", "request_expired")]
      : []),
    ...(boundaryErrors.length === 0
      && isCanonicalIso(input.hermesOutput?.generated_at)
      && Date.parse(input.hermesOutput.generated_at) > Date.parse(now)
      ? [error("generated_at", "after_resolution_time")]
      : [])
  ];
  const outputErrors = outputBoundaryErrors.length > 0
    ? outputBoundaryErrors
    : validateContentAnalysisOutput(input.hermesOutput, request);
  if (outputErrors.length > 0) {
    return {
      accepted: false,
      source: "existing_tags_fallback",
      video: structuredClone(video),
      patch: null,
      cache_entry: null,
      validation_errors: structuredClone(outputErrors),
      fallback_action: "keep_existing_tags",
      blocks_pool_publication: false
    };
  }
  const cacheEntry = createContentReviewCacheEntry(request, input.hermesOutput, now);
  return acceptedReview("hermes", video, input.hermesOutput, request, cacheEntry);
}

export function applyContentAnalysisPatch(video, patch, request) {
  const errors = validateContentAnalysisOutput(patch, request);
  if (safeDeriveContentVersion(video) !== request?.base_content_version) {
    errors.push(error("base_content_version", "video_changed_since_request"));
  }
  if (errors.length > 0) {
    const first = errors[0];
    throw new TypeError(`内容分析补丁无法应用：${first.path}/${first.code}`);
  }
  return applyValidatedContentAnalysisPatch(video, patch, request);
}

function applyValidatedContentAnalysisPatch(video, patch, request) {
  const reviewed = structuredClone(video);
  const fieldConfidence = {
    ...(reviewed.ai_tags.tagging_metadata?.field_confidence ?? {})
  };
  for (const field of CONTENT_REVIEW_FIELDS) {
    const nextValue = patch.changes[field];
    if (nextValue === null || nextValue === undefined) continue;
    reviewed.ai_tags[field] = structuredClone(nextValue);
    const confidence = patch.field_confidence.find((item) => item.field === field);
    if (confidence) fieldConfidence[field] = confidence.status;
  }
  if (patch.changes.listenability !== null && patch.changes.listenability !== undefined) {
    reviewed.ai_tags.listenability_score = ordinalScore(patch.changes.listenability);
  }
  const confidence = averageTagConfidence(fieldConfidence);
  reviewed.ai_tags.tag_confidence = confidence;
  reviewed.ai_tags.tagging_metadata = {
    ...reviewed.ai_tags.tagging_metadata,
    source: "hermes-v1",
    version: request.prompt_version,
    confidence,
    needs_llm_enrichment: false,
    enriched_at: patch.generated_at,
    reasoning: patch.change_reason,
    field_confidence: fieldConfidence,
    review_depth: request.review_depth,
    base_content_version: request.base_content_version,
    review_cache_key: request.cache_key,
    evidence_ref_ids: patch.evidence_refs.map((item) => item.ref_id)
  };
  const validationErrors = validateVideoItem(reviewed);
  if (validationErrors.length > 0) {
    const first = validationErrors[0];
    throw new TypeError(`内容分析补丁产生非法 VideoItem：${first.field}/${first.code}`);
  }
  return reviewed;
}

export function planDeepContentReviews(input = {}) {
  if (!Array.isArray(input.videos)) throw new TypeError("videos 必须是数组");
  const sceneCards = normalizeSceneCards(input.sceneCards);
  const strictScenes = sceneCards.filter((scene) => scene.context?.screen_availability === "none");
  const explicitHighValueIds = Array.isArray(input.highValueCandidateIds)
    ? new Set(input.highValueCandidateIds)
    : null;
  const minimumQuality = Number.isFinite(input.minimumQuality) ? input.minimumQuality : 0.65;
  if (minimumQuality < 0 || minimumQuality > 1) throw new TypeError("minimumQuality 必须在 0 到 1 之间");
  const maxReviews = input.maxReviews ?? DEFAULT_MAX_DEEP_REVIEWS;
  if (!Number.isInteger(maxReviews) || maxReviews < 0) throw new TypeError("maxReviews 必须是非负整数");
  const now = toIso(input.now ?? new Date());
  const requests = [];
  const cacheHits = [];
  const skipped = [];

  for (const video of input.videos) {
    const highValue = explicitHighValueIds
      ? explicitHighValueIds.has(video.video_id)
      : Number.isFinite(video.quality_score) && video.quality_score >= minimumQuality;
    if (!highValue) {
      skipped.push(skip(video, "not_high_value"));
      continue;
    }
    const triggers = [];
    const strictSceneIds = [];
    try {
      for (const scene of strictScenes) {
        const result = evaluateEligibility(
          video,
          scene,
          input.userProfile ?? DEFAULT_USER_PROFILE,
          input.feedbackState ?? null,
          { eligibilityMode: ELIGIBILITY_MODES.REALTIME_HARD }
        );
        if (REVIEW_TRIGGER_CODES.has(result.code)) {
          triggers.push(result.code);
          strictSceneIds.push(scene.scene_id);
        }
      }
    } catch (reviewError) {
      skipped.push(skip(video, "invalid_review_input", { error: safeErrorCode(reviewError) }));
      continue;
    }
    if (triggers.length === 0) {
      skipped.push(skip(video, "not_a_strict_low_confidence_candidate"));
      continue;
    }
    const evidenceSummaries = evidenceForVideo(input.evidenceByVideo, video.video_id);
    if (evidenceSummaries.length === 0) {
      skipped.push(skip(video, "public_evidence_unavailable", { trigger_codes: uniqueStrings(triggers) }));
      continue;
    }
    let request;
    try {
      request = buildContentAnalysisRequest({
        video,
        reviewDepth: "deep",
        evidenceSummaries,
        sceneCards,
        strictSceneIds: uniqueStrings(strictSceneIds),
        triggerCodes: uniqueStrings(triggers),
        now,
        requestId: `req_deep_${sha256(`${video.video_id}|${now}`).slice(0, 32)}`
      });
    } catch (reviewError) {
      skipped.push(skip(video, "invalid_review_input", {
        error: safeErrorCode(reviewError)
      }));
      continue;
    }
    const cached = findCachedReview(input.cacheEntries, request, now);
    if (cached) {
      cacheHits.push({ video_id: video.video_id, cache_key: request.cache_key, cache_entry: cached });
      continue;
    }
    if (requests.length >= maxReviews) {
      skipped.push(skip(video, "review_budget_exhausted", { cache_key: request.cache_key }));
      continue;
    }
    requests.push({ video_id: video.video_id, cache_key: request.cache_key, request });
  }
  return {
    schema_version: CONTENT_REVIEW_SCHEMA_VERSION,
    policy_version: "task-012-deep-review-routing-v1",
    requests,
    cache_hits: cacheHits,
    skipped,
    diagnostics: {
      input_count: input.videos.length,
      strict_scene_count: strictScenes.length,
      requested_count: requests.length,
      cache_hit_count: cacheHits.length,
      skipped_count: skipped.length,
      max_reviews: maxReviews,
      blocks_pool_publication: false
    }
  };
}

export function createContentReviewCacheEntry(request, patch, storedAt = new Date()) {
  const errors = validateContentAnalysisOutput(patch, request);
  if (errors.length > 0) {
    const first = errors[0];
    throw new TypeError(`不能缓存非法内容复审结果：${first.path}/${first.code}`);
  }
  return {
    schema_version: CONTENT_REVIEW_SCHEMA_VERSION,
    cache_key: request.cache_key,
    video_id: request.video_id,
    base_content_version: request.base_content_version,
    review_depth: request.review_depth,
    prompt_version: request.prompt_version,
    stored_at: toIso(storedAt),
    valid_until: patch.valid_until,
    patch: structuredClone(patch)
  };
}

export function findCachedReview(entries, request, now = new Date()) {
  const list = Array.isArray(entries) ? entries : [];
  const timestamp = Date.parse(toIso(now));
  const entry = list.find((item) =>
    item?.schema_version === CONTENT_REVIEW_SCHEMA_VERSION
    && item?.cache_key === request?.cache_key
    && item?.video_id === request?.video_id
    && item?.base_content_version === request?.base_content_version
    && item?.review_depth === request?.review_depth
    && item?.prompt_version === request?.prompt_version
    && isCanonicalIso(item?.valid_until)
    && Date.parse(item.valid_until) >= timestamp
    && item.valid_until === item?.patch?.valid_until
  );
  if (!entry || validateCachedPatch(entry.patch, request).length > 0) return null;
  return structuredClone(entry);
}

function acceptedReview(source, video, patch, request, cacheEntry) {
  return {
    accepted: true,
    source,
    video: source === "cache"
      ? applyValidatedContentAnalysisPatch(video, patch, request)
      : applyContentAnalysisPatch(video, patch, request),
    patch: structuredClone(patch),
    cache_entry: structuredClone(cacheEntry),
    validation_errors: [],
    fallback_action: null,
    blocks_pool_publication: false
  };
}

function validateCachedPatch(patch, request) {
  const errors = validateContentAnalysisPatch(patch, {
    expectedRuntime: "hermes",
    expectedPromptVersion: request.prompt_version,
    expectedVideoId: request.video_id,
    expectedBaseContentVersion: request.base_content_version,
    allowedEvidenceRefIds: request.evidence_refs.map((item) => item.ref_id),
    requiredEvidenceRefIds: request.evidence_refs.map((item) => item.ref_id),
    allowedSceneIds: request.allowed_scene_ids
  });
  for (const field of request.required_review_fields) {
    if (patch?.changes?.[field] === null || patch?.changes?.[field] === undefined) {
      errors.push(error(`changes.${field}`, "required_review_field_missing"));
    }
  }
  const expectedEvidence = new Map(request.evidence_refs.map((item) => [item.ref_id, item]));
  for (let index = 0; index < (patch?.evidence_refs?.length ?? 0); index += 1) {
    const actual = patch.evidence_refs[index];
    const expected = expectedEvidence.get(actual?.ref_id);
    if (expected && (actual.kind !== expected.kind || actual.source_version !== expected.source_version)) {
      errors.push(error(`evidence_refs.${index}`, "cached_evidence_version_mismatch"));
    }
  }
  if (isCanonicalIso(patch?.valid_until)
    && isCanonicalIso(request?.result_valid_until)
    && Date.parse(patch.valid_until) > Date.parse(request.result_valid_until)) {
    errors.push(error("valid_until", "cached_result_exceeds_request_validity"));
  }
  validateCriticalEvidence(patch, request, errors);
  return uniqueErrors(errors);
}

function validateCriticalEvidence(value, request, errors) {
  const deepEvidenceIds = new Set(
    request.evidence_refs
      .filter((item) => PUBLIC_REVIEW_EVIDENCE_KINDS.includes(item.kind))
      .map((item) => item.ref_id)
  );
  for (const field of CRITICAL_FIELDS) {
    if (value?.changes?.[field] === null || value?.changes?.[field] === undefined) continue;
    const confidence = (value?.field_confidence ?? []).find((item) => item.field === field);
    if (confidence?.status !== "known") continue;
    if (request.review_depth !== "deep") {
      errors.push(error(`field_confidence.${field}`, "critical_known_requires_deep_review"));
      continue;
    }
    if (!confidence.evidence_ref_ids?.some((refId) => deepEvidenceIds.has(refId))) {
      errors.push(error(`field_confidence.${field}`, "critical_known_missing_deep_evidence"));
    }
  }
}

function normalizeEvidenceSummaries(value, nowInput) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new TypeError("evidenceSummaries 必须是数组");
  if (value.length > 3) throw new TypeError("evidenceSummaries 最多三项");
  const now = toIso(nowInput ?? new Date());
  let totalLength = 0;
  const seen = new Set();
  return value.map((item, index) => {
    if (!PUBLIC_REVIEW_EVIDENCE_KINDS.includes(item?.kind)) {
      throw new TypeError(`evidenceSummaries.${index}.kind 不在允许范围`);
    }
    const sourceVersion = requiredText(item.source_version, `evidenceSummaries.${index}.source_version`, 120);
    const summary = requiredText(item.summary, `evidenceSummaries.${index}.summary`, 4000);
    totalLength += summary.length;
    if (totalLength > 8000) throw new TypeError("evidenceSummaries 总长度不能超过 8000 字符");
    const observedAt = toIso(item.observed_at ?? now);
    const signature = `${item.kind}|${sourceVersion}`;
    if (seen.has(signature)) throw new TypeError(`evidenceSummaries.${index} 重复`);
    seen.add(signature);
    const prefix = {
      public_subtitle_summary: "subtitle_summary",
      public_audio_summary: "audio_summary",
      public_chapter_summary: "chapter_summary"
    }[item.kind];
    return {
      kind: item.kind,
      source_version: sourceVersion,
      observed_at: observedAt,
      summary,
      ref_id: `${prefix}:${sha256(`${sourceVersion}|${summary}`).slice(0, 40)}`
    };
  });
}

function normalizeSceneCards(value) {
  if (!Array.isArray(value)) throw new TypeError("sceneCards 必须是数组");
  const ids = new Set();
  return value.map((scene, index) => {
    const sceneId = cleanText(scene?.scene_id);
    if (!sceneId) throw new TypeError(`sceneCards.${index}.scene_id 缺失`);
    if (ids.has(sceneId)) throw new TypeError(`sceneCards 包含重复场景：${sceneId}`);
    ids.add(sceneId);
    return structuredClone(scene);
  });
}

function publicVideoInput(video, evidenceRefId) {
  return {
    evidence_ref_id: evidenceRefId,
    video_id: video.video_id,
    title: video.title,
    description: video.description ?? null,
    up_name: video.up_name,
    duration_seconds: video.duration_seconds,
    published_at: video.published_at ?? null,
    platform_category: video.capture_metadata?.platform_category ?? null,
    basic_stats: structuredClone(video.basic_stats ?? {})
  };
}

function coarseAnalysisInput(video) {
  const tags = video.ai_tags;
  return {
    source: tags.tagging_metadata?.source ?? "unknown",
    source_version: tags.tagging_metadata?.version ?? "unknown",
    topics: [...(tags.topics ?? [])],
    content_types: [...(tags.content_types ?? [])],
    creator_styles: [...(tags.creator_styles ?? [])],
    information_density: tags.information_density,
    listenability: tags.listenability,
    visual_dependency: tags.visual_dependency,
    emotional_intensity: tags.emotional_intensity,
    pace: tags.pace,
    suitable_scenes: [...(tags.suitable_scenes ?? [])],
    field_confidence: structuredClone(tags.tagging_metadata?.field_confidence ?? {})
  };
}

function contentReviewInstructions(context) {
  const evidenceIds = context.evidenceRefs.map((item) => item.ref_id);
  return [
    "你是 B站个人内容策展系统的内容分析员，只输出 ContentAnalysisPatch JSON。",
    "只依据给定的公开视频字段和证据摘要；不得声称看过未提供的字幕、音频、章节或画面。",
    "不要输出 Markdown、隐藏思维过程、用户画像或观看历史。",
    `video_id 必须为 ${context.videoId}，base_content_version 必须为 ${context.baseContentVersion}。`,
    `generated_by.runtime=hermes、generated_by.role=content_analyst、generated_by.prompt_version=${CONTENT_REVIEW_PROMPT_VERSION}。`,
    `evidence_refs 必须原样复制全部本次引用，不得新增或改写：${evidenceIds.join("、")}。`,
    `本次 review_depth=${context.reviewDepth}，必须给出字段：${context.requiredReviewFields.join("、")}。`,
    "主题、形式和创作者风格只使用给定词表；suitable_scenes 只能使用给定场景 ID。",
    "listenability 表示只听声音能否理解主体，visual_dependency 表示错过画面会损失多少关键信息，两者必须独立判断。",
    context.reviewDepth === "metadata"
      ? "普通元数据复审不能把 listenability 或 visual_dependency 标为 known；证据不足时使用 low_confidence 或 unknown。"
      : "深度复审可使用提供的公开视频摘要；若把 listenability 或 visual_dependency 标为 known，对应 field_confidence 必须引用至少一项深度摘要证据。",
    "教程步骤、图表、字幕梗、游戏操作、舞蹈、混剪和微电影通常需要看画面；稳定播客、人声访谈、叙事音频和环境音通常更适合听，但仍以证据为准。",
    `generated_at 不得晚于 ${context.responseDueAt}，valid_until 不得晚于 ${context.resultValidUntil}。`,
    "change_reason 只写不超过 280 字的可核查短理由；不确定时不要伪造 known。"
  ].join("\n");
}

function contentReviewCacheKey(context) {
  const evidenceVersions = (context.evidenceRefs ?? [])
    .map((item) => `${item.kind}:${item.source_version}:${item.ref_id}`)
    .sort();
  return `review-v1-${sha256(stableStringify({
    video_id: context.videoId,
    base_content_version: context.baseContentVersion,
    review_depth: context.reviewDepth,
    prompt_version: CONTENT_REVIEW_PROMPT_VERSION,
    evidence_versions: evidenceVersions
  }))}`;
}

function assertReviewableVideo(video) {
  if (!video || typeof video !== "object" || Array.isArray(video)) throw new TypeError("video 必须是对象");
  if (!cleanText(video.video_id) || !cleanText(video.title) || !cleanText(video.up_name) || !video.ai_tags) {
    throw new TypeError("video 缺少 video_id、title、up_name 或 ai_tags");
  }
  const errors = validateVideoItem(video);
  if (errors.length > 0) {
    const first = errors[0];
    throw new TypeError(`video 不符合 VideoItem：${first.field}/${first.code}`);
  }
}

function assertTimeWindow(now, responseDueAt, resultValidUntil) {
  const responseTtl = Date.parse(responseDueAt) - Date.parse(now);
  const resultTtl = Date.parse(resultValidUntil) - Date.parse(now);
  if (responseTtl <= 0 || responseTtl > CONTENT_REVIEW_REQUEST_TTL_MINUTES * 60 * 1000) {
    throw new TypeError(`responseDueAt 必须在请求后 ${CONTENT_REVIEW_REQUEST_TTL_MINUTES} 分钟内`);
  }
  if (resultTtl <= 0 || resultTtl > CONTENT_REVIEW_RESULT_TTL_DAYS * 24 * 60 * 60 * 1000) {
    throw new TypeError(`resultValidUntil 必须在请求后 ${CONTENT_REVIEW_RESULT_TTL_DAYS} 天内`);
  }
}

function sameEvidenceReference(left, right) {
  return left?.ref_id === right?.ref_id
    && left?.kind === right?.kind
    && left?.source_version === right?.source_version
    && left?.observed_at === right?.observed_at
    && Object.keys(left ?? {}).length === Object.keys(right ?? {}).length;
}

function requestMatchesVideo(request, video) {
  const evidenceRefId = request?.hermes_input?.public_video?.evidence_ref_id;
  return stableStringify(request?.hermes_input?.public_video)
      === stableStringify(publicVideoInput(video, evidenceRefId))
    && stableStringify(request?.hermes_input?.coarse_analysis)
      === stableStringify(coarseAnalysisInput(video));
}

function evidenceForVideo(value, videoId) {
  if (value instanceof Map) return value.get(videoId) ?? [];
  if (value && typeof value === "object" && !Array.isArray(value)) return value[videoId] ?? [];
  return [];
}

function skip(video, reason, details = {}) {
  return {
    video_id: video?.video_id ?? null,
    reason,
    ...details,
    blocks_pool_publication: false
  };
}

function safeDeriveContentVersion(video) {
  try {
    return deriveContentVersion(video);
  } catch {
    return null;
  }
}

function prefixSchemaError(finding, prefix) {
  const suffix = finding.path === "$" ? "" : finding.path.slice(1);
  return { ...finding, path: `${prefix}${suffix}` };
}

function safeIdentifier(value, field) {
  const text = requiredText(value, field, 120);
  if (!/^[A-Za-z0-9._-]+$/.test(text)) {
    throw new TypeError(`${field} 只能包含字母、数字、点、下划线和连字符`);
  }
  return text;
}

function requiredText(value, field, maxLength) {
  const text = cleanText(value);
  if (!text) throw new TypeError(`${field} 不能为空`);
  if (text.length > maxLength) throw new TypeError(`${field} 最多 ${maxLength} 个字符`);
  return text;
}

function cleanText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function uniqueStrings(values) {
  return [...new Set((Array.isArray(values) ? values : []).map(cleanText).filter(Boolean))];
}

function sameStringSet(left, right) {
  if (!Array.isArray(left) || left.length !== right.length) return false;
  return new Set(left).size === left.length && right.every((item) => left.includes(item));
}

function averageTagConfidence(fieldConfidence) {
  const values = Object.values(fieldConfidence);
  if (values.length === 0) return 0.3;
  const scores = values.map((value) => ({
    known: 0.95,
    low_confidence: 0.62,
    unknown: 0.3
  })[value] ?? 0.3);
  return round(scores.reduce((sum, value) => sum + value, 0) / scores.length);
}

function ordinalScore(value) {
  return {
    very_low: 0.1,
    low: 0.3,
    medium: 0.5,
    high: 0.75,
    very_high: 0.95
  }[value] ?? 0.5;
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

function safeErrorCode(errorValue) {
  return String(errorValue?.message ?? errorValue).slice(0, 160);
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
