import { validateTaxonomyTags } from "./taxonomy.mjs";

export const SCHEMA_VERSION = "4.0";
export const ORDINAL_LEVELS = Object.freeze(["very_low", "low", "medium", "high", "very_high"]);
export const INTRINSIC_STATUSES = Object.freeze(["available", "expired", "invalid"]);
export const TAG_CONFIDENCE_STATUSES = Object.freeze(["known", "low_confidence", "unknown"]);
export const DURATION_BUCKETS = Object.freeze(["short", "medium", "long", "extra_long", "unknown"]);
export const TAGGING_SOURCES = Object.freeze(["rule-v1", "llm-v1", "hermes-v1"]);

const REQUIRED_TAG_FIELDS = [
  "topics",
  "content_types",
  "creator_styles",
  "duration_bucket",
  "information_density",
  "listenability",
  "visual_dependency",
  "emotional_intensity"
];
const LEVEL_FIELDS = ["information_density", "listenability", "visual_dependency", "emotional_intensity"];
const ARRAY_TAG_FIELDS = ["topics", "content_types", "creator_styles"];
const TAG_CONFIDENCE_FIELDS = [...REQUIRED_TAG_FIELDS, "pace", "suitable_scenes"];

export function assertOrdinalLevel(value, field, context = "") {
  if (!ORDINAL_LEVELS.includes(value)) {
    const suffix = context ? ` (${context})` : "";
    throw new Error(`未知等级标签 ${field}=${String(value)}${suffix}`);
  }
  return value;
}

export function validateVideoItem(video) {
  const errors = [];
  if (!video || typeof video !== "object") return [{ code: "invalid_item", field: "video" }];
  if (!video.video_id) errors.push({ code: "missing_video_id", field: "video_id" });
  if (!video.title) errors.push({ code: "missing_title", field: "title" });
  if (!video.up_name) errors.push({ code: "missing_creator", field: "up_name" });
  if (video.description !== undefined && video.description !== null
    && (typeof video.description !== "string" || video.description.length > 2000)) {
    errors.push({ code: "invalid_description", field: "description" });
  }
  const durationUnknown = video.origin === "bilibili"
    && video.duration_seconds === null
    && video.ai_tags?.duration_bucket === "unknown"
    && video.ai_tags?.tagging_metadata?.field_confidence?.duration_bucket === "unknown"
    && video.capture_metadata?.field_confidence?.duration === "unknown";
  if ((!Number.isFinite(video.duration_seconds) || video.duration_seconds <= 0) && !durationUnknown) {
    errors.push({ code: "missing_duration", field: "duration_seconds" });
  }
  if (!isValidVideoUrl(video)) errors.push({ code: "invalid_url", field: "url" });
  if (!INTRINSIC_STATUSES.includes(video.availability)) {
    errors.push({ code: "unknown_availability", field: "availability", value: video.availability });
  }
  if (!video.ai_tags || typeof video.ai_tags !== "object") {
    errors.push({ code: "missing_tags", field: "ai_tags" });
    return errors;
  }

  for (const field of REQUIRED_TAG_FIELDS) {
    const value = video.ai_tags[field];
    if (value === undefined || value === null || (Array.isArray(value) && value.length === 0)) {
      errors.push({ code: "missing_tag_field", field });
    }
  }
  for (const field of ARRAY_TAG_FIELDS) {
    if (video.ai_tags[field] !== undefined && (!Array.isArray(video.ai_tags[field]) || video.ai_tags[field].some((value) => typeof value !== "string" || !value))) {
      errors.push({ code: "invalid_tag_array", field });
    }
  }
  errors.push(...validateTaxonomyTags(video.ai_tags));
  if (video.ai_tags.duration_bucket !== undefined && !DURATION_BUCKETS.includes(video.ai_tags.duration_bucket)) {
    errors.push({ code: "unknown_duration_bucket", field: "duration_bucket", value: video.ai_tags.duration_bucket });
  }
  for (const field of LEVEL_FIELDS) {
    const value = video.ai_tags[field];
    if (value !== undefined && !ORDINAL_LEVELS.includes(value)) {
      errors.push({ code: "unknown_level", field, value });
    }
  }
  if (video.origin === "bilibili") validateBilibiliFields(video, errors);
  return errors;
}

export function inspectContentPool(contentPool) {
  const rawItems = Array.isArray(contentPool?.items) ? contentPool.items : [];
  const inspected = rawItems.map((video, index) => ({ video, index, errors: validateVideoItem(video) }));
  const unknownLevelErrors = inspected.flatMap(({ video, errors }) =>
    errors.filter((error) => error.code === "unknown_level").map((error) => ({ video_id: video?.video_id, ...error }))
  );
  const schemaValid = inspected.filter(({ errors }) => errors.length === 0);
  const available = schemaValid.filter(({ video }) => video.availability === "available");
  const expired = schemaValid.filter(({ video }) => video.availability === "expired");
  const invalid = inspected.filter(({ video, errors }) => video?.availability === "invalid" || errors.length > 0);
  const deduped = deduplicateAvailable(available);
  const dirtyReasons = countValues(rawItems.map((video) => video?._mock?.fixture_kind ?? "normal"));

  return {
    rawCount: rawItems.length,
    schemaValidCount: schemaValid.length,
    availableCount: available.length,
    expiredCount: expired.length,
    invalidCount: invalid.length,
    duplicateRows: available.length - deduped.length,
    recommendableCount: deduped.length,
    unknownLevelErrors,
    validationErrors: inspected
      .filter(({ errors }) => errors.length > 0)
      .map(({ video, errors }) => ({ video_id: video?.video_id ?? null, fixture_kind: video?._mock?.fixture_kind ?? "normal", errors })),
    dirtyReasons,
    distributions: buildDistributions(deduped),
    items: deduped
  };
}

export function assertExpectedMockPool(contentPool) {
  const report = inspectContentPool(contentPool);
  if (report.unknownLevelErrors.length) {
    const first = report.unknownLevelErrors[0];
    throw new Error(`内容池包含未知等级：${first.video_id} ${first.field}=${first.value}`);
  }
  const expected = {
    rawCount: 500,
    availableCount: 484,
    expiredCount: 4,
    invalidCount: 12,
    duplicateRows: 4,
    recommendableCount: 480
  };
  for (const [field, value] of Object.entries(expected)) {
    if (report[field] !== value) throw new Error(`内容池 ${field} 期望 ${value}，实际 ${report[field]}`);
  }
  const expectedFixtures = { normal: 480, duplicate: 4, expired: 4, invalid_url: 4, missing_tags: 4, missing_duration: 4 };
  for (const [kind, count] of Object.entries(expectedFixtures)) {
    if (report.dirtyReasons[kind] !== count) {
      throw new Error(`脏样本 ${kind} 期望 ${count}，实际 ${report.dirtyReasons[kind] ?? 0}`);
    }
  }
  const unexpectedErrors = report.validationErrors.filter(({ fixture_kind, errors }) => {
    const allowed = {
      invalid_url: ["invalid_url"],
      missing_tags: ["missing_tags"],
      missing_duration: ["missing_duration"]
    }[fixture_kind];
    return !allowed || errors.some((error) => !allowed.includes(error.code));
  });
  if (unexpectedErrors.length) throw new Error(`发现非预期 schema 错误：${JSON.stringify(unexpectedErrors[0])}`);

  const documentary = report.distributions.byArchetype.documentary?.visual_dependency ?? {};
  if ((documentary.very_low ?? 0) > 0) throw new Error("纪录片被错误映射为 very_low 画面依赖");
  return report;
}

export function cleanContentPool(contentPool) {
  const report = inspectContentPool(contentPool);
  if (report.unknownLevelErrors.length) {
    const first = report.unknownLevelErrors[0];
    throw new Error(`内容池包含未知等级：${first.video_id} ${first.field}=${first.value}`);
  }
  return {
    metadata: {
      pool_id: contentPool?.pool_id ?? "unknown_pool",
      name: contentPool?.name ?? "未命名内容池",
      generated_at: contentPool?.generated_at ?? null,
      raw_count: report.rawCount,
      recommendable_count: report.recommendableCount
    },
    items: report.items,
    diagnostics: report
  };
}

function deduplicateAvailable(entries) {
  const byId = new Map();
  for (const entry of entries) {
    const existing = byId.get(entry.video.video_id);
    if (!existing || compareDuplicate(entry, existing) < 0) byId.set(entry.video.video_id, entry);
  }
  return [...byId.values()].sort((a, b) => a.index - b.index).map(({ video }) => video);
}

function compareDuplicate(left, right) {
  const timeDifference = safeTime(right.video.collected_at) - safeTime(left.video.collected_at);
  if (timeDifference !== 0) return timeDifference;
  const qualityDifference = (right.video.quality_score ?? 0) - (left.video.quality_score ?? 0);
  if (qualityDifference !== 0) return qualityDifference;
  return left.index - right.index;
}

function safeTime(value) {
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? 0 : time;
}

function buildDistributions(items) {
  const tagFields = [
    "topics",
    "content_types",
    "creator_styles",
    "duration_bucket",
    "information_density",
    "listenability",
    "visual_dependency",
    "emotional_intensity"
  ];
  const tags = {};
  for (const field of tagFields) {
    const values = items.flatMap((video) => {
      const value = video.ai_tags[field];
      return Array.isArray(value) ? value : [value];
    });
    tags[field] = countValues(values);
  }
  const byArchetype = {};
  for (const video of items) {
    const archetype = video._mock?.archetype_id ?? "unknown";
    byArchetype[archetype] ??= { count: 0, visual_dependency: {} };
    byArchetype[archetype].count += 1;
    const visual = video.ai_tags.visual_dependency;
    byArchetype[archetype].visual_dependency[visual] = (byArchetype[archetype].visual_dependency[visual] ?? 0) + 1;
  }
  return { tags, byArchetype };
}

function countValues(values) {
  const result = {};
  for (const value of values) result[value] = (result[value] ?? 0) + 1;
  return result;
}

function validateBilibiliFields(video, errors) {
  if (!/^BV[0-9A-Za-z]{10}$/.test(video.video_id ?? "")) {
    errors.push({ code: "invalid_bvid", field: "video_id" });
  }
  if (!Array.isArray(video.collection_sources) || video.collection_sources.length === 0) {
    errors.push({ code: "missing_collection_sources", field: "collection_sources" });
  }
  for (const field of ["first_collected_at", "last_collected_at"]) {
    if (!isIsoDate(video[field])) errors.push({ code: "invalid_timestamp", field });
  }
  const metadata = video.ai_tags?.tagging_metadata;
  if (!metadata || typeof metadata !== "object") {
    errors.push({ code: "missing_tagging_metadata", field: "ai_tags.tagging_metadata" });
    return;
  }
  if (video.content_kind !== "video") errors.push({ code: "non_video", field: "content_kind" });
  if (video.is_ad !== false) errors.push({ code: "ad", field: "is_ad" });
  if (video.capture_metadata) validateCaptureMetadata(video.capture_metadata, errors);
  if (!TAGGING_SOURCES.includes(metadata.source)) {
    errors.push({ code: "invalid_tagging_source", field: "ai_tags.tagging_metadata.source" });
  }
  if (!Number.isFinite(metadata.confidence) || metadata.confidence < 0 || metadata.confidence > 1) {
    errors.push({ code: "invalid_tagging_confidence", field: "ai_tags.tagging_metadata.confidence" });
  }
  if (typeof metadata.version !== "string" || !metadata.version) {
    errors.push({ code: "missing_tagging_version", field: "ai_tags.tagging_metadata.version" });
  }
  const expectedEnrichmentFlag = ["llm-v1", "hermes-v1"].includes(metadata.source) ? false : true;
  if (metadata.needs_llm_enrichment !== expectedEnrichmentFlag) {
    errors.push({ code: "invalid_enrichment_flag", field: "ai_tags.tagging_metadata.needs_llm_enrichment" });
  }
  if (!metadata.field_confidence || typeof metadata.field_confidence !== "object") {
    errors.push({ code: "missing_field_confidence", field: "ai_tags.tagging_metadata.field_confidence" });
    return;
  }
  for (const field of TAG_CONFIDENCE_FIELDS) {
    if (!TAG_CONFIDENCE_STATUSES.includes(metadata.field_confidence[field])) {
      errors.push({ code: "invalid_field_confidence", field: `ai_tags.tagging_metadata.field_confidence.${field}` });
    }
  }
}

function validateCaptureMetadata(metadata, errors) {
  const confidence = metadata.field_confidence;
  if (!confidence || typeof confidence !== "object") {
    errors.push({ code: "missing_capture_confidence", field: "capture_metadata.field_confidence" });
    return;
  }
  for (const field of ["title", "up_name", "duration"]) {
    if (!TAG_CONFIDENCE_STATUSES.includes(confidence[field])) {
      errors.push({ code: "invalid_capture_confidence", field: `capture_metadata.field_confidence.${field}` });
    }
  }
}

function isValidVideoUrl(video) {
  try {
    const url = new URL(video.url);
    if (url.protocol !== "https:") return false;
    if (url.hostname === "example.invalid") return video.origin !== "bilibili";
    if (video.origin !== "bilibili" || !["www.bilibili.com", "bilibili.com"].includes(url.hostname)) return false;
    return url.pathname.replace(/\/$/, "") === `/video/${video.video_id}`;
  } catch {
    return false;
  }
}

function isIsoDate(value) {
  return typeof value === "string" && !Number.isNaN(new Date(value).getTime());
}
