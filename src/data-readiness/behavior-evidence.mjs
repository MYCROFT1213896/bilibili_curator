import { createHash } from "node:crypto";
import { validateHermesPayloadSafety } from "../hermes-contracts/index.mjs";
import { parseWatchHistory } from "../user-memory/watch-history-parser.mjs";
import { assertDataUseAllowed } from "./authorization.mjs";

export const BEHAVIOR_EVIDENCE_SCHEMA_VERSION = "3.0";
export const BEHAVIOR_EVIDENCE_POLICY_VERSION = "task-014-behavior-evidence-v6";
const SUPPORTED_BEHAVIOR_EVIDENCE_POLICY_VERSIONS = Object.freeze([
  "task-014-behavior-evidence-v4",
  "task-014-behavior-evidence-v5",
  BEHAVIOR_EVIDENCE_POLICY_VERSION
]);
export const DEFAULT_BEHAVIOR_TIMEZONE = "Asia/Shanghai";
export const FILTER_SLICE_POLICY_VERSION = "ascending-session-aware-v1";
export const DEFAULT_FILTER_SLICE_TARGET_SIZE = 200;
export const DEFAULT_FILTER_SLICE_MAX_SIZE = 240;
export const DEFAULT_FILTER_SESSION_GAP_SECONDS = 30 * 60;

const ALLOWED_SOURCES = Object.freeze([
  "watch_history",
  "favorites",
  "follows",
  "likes",
  "project_feedback"
]);
const RECENCY_BANDS = Object.freeze(["last_30_days", "days_31_to_180", "older", "unknown"]);

export function buildBehaviorEvidenceBatch(input = {}) {
  const now = toDate(input.now ?? new Date());
  const analysisTimezone = normalizeTimeZone(
    input.timeZone ?? input.analysisTimezone ?? DEFAULT_BEHAVIOR_TIMEZONE
  );
  const profileId = clean(input.profileId, 120);
  if (!profileId) throw evidenceError("PROFILE_ID_REQUIRED", "生成行为证据必须提供 profileId");
  const sources = normalizeSources(input.sources ?? {}, now);
  const populatedSourceNames = ALLOWED_SOURCES.filter((source) => sources[source].length > 0);
  const exactTimestampAuthorized = (input.authorization?.hermes_fields ?? [])
    .includes("watched_at");
  const temporalDistributionAuthorized = (input.authorization?.hermes_fields ?? [])
    .includes("temporal_distribution");
  assertDataUseAllowed(input.authorization, {
    profileId,
    sources: populatedSourceNames,
    hermesFields: exactTimestampAuthorized
      ? ["watched_at", "watched_date", "analysis_timezone", "temporal_distribution"]
      : ["watched_date"]
  }, { now });
  // 点赞、收藏只保留来源计数；关注是创作者关系，不伪装成观看或偏好分值。
  const normalized = [
    ...sources.watch_history,
    ...sources.project_feedback
  ];
  const creatorRelationships = buildCreatorRelationships(sources.follows, now);
  const { uniqueEvents, duplicateCount } = deduplicateEvents(normalized);
  const repeatCounts = countRepeatedContent(uniqueEvents);
  const validEvents = [];
  const exclusions = {
    invalid_or_anomalous: 0,
    duplicate: duplicateCount
  };
  for (const event of uniqueEvents) {
    if (!event.title && !event.video_id) {
      exclusions.invalid_or_anomalous += 1;
      continue;
    }
    validEvents.push(event);
  }
  // 不分类、不打分、不抽样：白名单提取后的全部事实直接交给 Hermes。
  const semanticEvidence = validEvents.map((event) =>
    toPublicEvidence(event, repeatCounts.get(contentKey(event)) ?? 1, {
      timeZone: analysisTimezone,
      includeExactTimestamp: exactTimestampAuthorized
    })
  );
  const generatedAt = now.toISOString();
  const batchSeed = {
    profile_id: profileId,
    consent_receipt_id: input.authorization.consent_receipt_id,
    generated_at: generatedAt,
    evidence_ids: semanticEvidence.map((item) => item.evidence_id)
  };
  const populationSummary = buildPopulationSummary(validEvents, repeatCounts, {
    timeZone: analysisTimezone,
    includeTemporalDistribution: temporalDistributionAuthorized
  });
  const batch = {
    schema_version: BEHAVIOR_EVIDENCE_SCHEMA_VERSION,
    policy_version: BEHAVIOR_EVIDENCE_POLICY_VERSION,
    batch_id: `behavior_${sha256(stableStringify(batchSeed)).slice(0, 24)}`,
    consent_receipt_id: input.authorization.consent_receipt_id,
    profile_id: profileId,
    generated_at: generatedAt,
    ...(exactTimestampAuthorized ? { analysis_timezone: analysisTimezone } : {}),
    source_window: deriveSourceWindow(uniqueEvents),
    summary: {
      input_count: normalized.length,
      valid_event_count: validEvents.length,
      population_content_count: new Set(validEvents.map(contentKey)).size,
      semantic_evidence_count: semanticEvidence.length,
      aggregated_repeat_events: validEvents.length - new Set(validEvents.map(contentKey)).size,
      discarded_count: exclusions.invalid_or_anomalous + exclusions.duplicate,
      truncated_note: null,
      exclusions,
      source_counts: ALLOWED_SOURCES.map((source) => ({
        source,
        count: sources[source].length
      })),
      population: populationSummary
    },
    creator_relationships: creatorRelationships,
    evidence: semanticEvidence
  };
  const errors = validateBehaviorEvidenceBatch(batch);
  if (errors.length > 0) {
    throw evidenceError(
      "INVALID_BEHAVIOR_EVIDENCE_BATCH",
      `行为证据包无效：${errors[0].path}/${errors[0].code}`
    );
  }
  const safetyErrors = validateHermesPayloadSafety(batch);
  if (safetyErrors.length > 0) {
    throw evidenceError(
      "UNSAFE_BEHAVIOR_EVIDENCE_BATCH",
      `行为证据包包含禁止字段：${safetyErrors[0].path}/${safetyErrors[0].code}`
    );
  }
  return structuredClone(batch);
}

/**
 * 在原始观看历史已不再保留时，把本地关注动态快照作为“已关注”事实附加到现有证据包。
 * 不改写任何观看证据，也不把关注自动换算成兴趣权重。
 */
export function attachFollowRelationships(batch, followSource, options = {}) {
  const currentErrors = validateBehaviorEvidenceBatch(batch);
  if (currentErrors.length > 0) {
    throw evidenceError(
      "INVALID_BEHAVIOR_EVIDENCE_BATCH",
      `原证据包无效：${currentErrors[0].path}/${currentErrors[0].code}`
    );
  }
  const rows = extractList(followSource);
  const now = toDate(options.now ?? new Date());
  const normalizedFollows = normalizeFollows(rows, now);
  const relationships = buildCreatorRelationships(normalizedFollows, now);
  const next = structuredClone(batch);
  next.policy_version = BEHAVIOR_EVIDENCE_POLICY_VERSION;
  next.generated_at = now.toISOString();
  next.creator_relationships = relationships;
  next.summary.input_count = Number(next.summary.input_count ?? 0) + rows.length;
  next.summary.source_counts = next.summary.source_counts.map((item) =>
    item.source === "follows" ? { ...item, count: rows.length } : item
  );
  next.batch_id = `behavior_${sha256(stableStringify({
    source_batch_id: batch.batch_id,
    generated_at: next.generated_at,
    relationship_ids: relationships.map((item) => item.relationship_id)
  })).slice(0, 24)}`;
  const errors = validateBehaviorEvidenceBatch(next);
  if (errors.length > 0) {
    throw evidenceError(
      "INVALID_BEHAVIOR_EVIDENCE_BATCH",
      `附加关注事实后的证据包无效：${errors[0].path}/${errors[0].code}`
    );
  }
  return next;
}

export function validateBehaviorEvidenceBatch(value) {
  const errors = [];
  if (value?.schema_version !== BEHAVIOR_EVIDENCE_SCHEMA_VERSION) {
    errors.push(finding("schema_version", "invalid_schema_version"));
  }
  if (!SUPPORTED_BEHAVIOR_EVIDENCE_POLICY_VERSIONS.includes(value?.policy_version)) {
    errors.push(finding("policy_version", "invalid_policy_version"));
  }
  if (!/^behavior_[a-f0-9]{24}$/.test(value?.batch_id ?? "")) {
    errors.push(finding("batch_id", "invalid_identifier"));
  }
  if (!/^consent_[a-f0-9]{24}$/.test(value?.consent_receipt_id ?? "")) {
    errors.push(finding("consent_receipt_id", "invalid_identifier"));
  }
  if (!clean(value?.profile_id, 120)) errors.push(finding("profile_id", "missing"));
  if (!isIso(value?.generated_at)) errors.push(finding("generated_at", "invalid_datetime"));
  if (!Array.isArray(value?.evidence)) {
    errors.push(finding("evidence", "invalid_array"));
  }
  if (!Number.isInteger(value?.summary?.valid_event_count)
    || value.summary.valid_event_count < (value?.evidence?.length ?? 0)) {
    errors.push(finding("summary.valid_event_count", "invalid_count"));
  }
  if (!Number.isInteger(value?.summary?.population_content_count)
    || value.summary.population_content_count < 0) {
    errors.push(finding("summary.population_content_count", "invalid_count"));
  }
  if (value?.summary?.semantic_evidence_count !== (value?.evidence?.length ?? 0)) {
    errors.push(finding("summary.semantic_evidence_count", "count_mismatch"));
  }
  if (!Array.isArray(value?.summary?.population?.category_statistics)
    || !Array.isArray(value?.summary?.population?.creator_statistics)) {
    errors.push(finding("summary.population", "invalid_population_summary"));
  }
  validateCreatorRelationships(value?.creator_relationships ?? [], errors);
  const timeZone = value?.analysis_timezone ?? null;
  const hasExactTimestamps = (value?.evidence ?? []).some((item) =>
    Object.hasOwn(item ?? {}, "watched_at")
  );
  if (hasExactTimestamps && !isValidTimeZone(timeZone)) {
    errors.push(finding("analysis_timezone", "invalid_or_missing_timezone"));
  }
  validateEvidenceItems(value?.evidence, "evidence", errors, timeZone);
  validatePopulationTemporalDistributions(value?.summary?.population, errors, timeZone);
  for (const safetyError of validateHermesPayloadSafety(value)) errors.push(safetyError);
  return uniqueFindings(errors);
}

/**
 * 为语义去噪构建只读、升序、会话边界优先且有硬上限的输入切片。
 * row_key 只在本次批次内承担模型输出对齐，不写回原始证据包。
 */
export function buildFilterInputSlices(batch, options = {}) {
  const errors = validateBehaviorEvidenceBatch(batch);
  if (errors.length > 0) {
    throw evidenceError(
      "INVALID_BEHAVIOR_EVIDENCE_BATCH",
      `行为证据包无效：${errors[0].path}/${errors[0].code}`
    );
  }
  const targetSize = positiveInteger(
    options.targetSize,
    DEFAULT_FILTER_SLICE_TARGET_SIZE,
    "targetSize"
  );
  const maxSize = positiveInteger(
    options.maxSize,
    Math.max(DEFAULT_FILTER_SLICE_MAX_SIZE, targetSize),
    "maxSize"
  );
  if (maxSize < targetSize) {
    throw evidenceError(
      "INVALID_FILTER_SLICE_SIZE",
      "maxSize 不能小于 targetSize"
    );
  }
  const sessionGapSeconds = positiveInteger(
    options.sessionGapSeconds,
    DEFAULT_FILTER_SESSION_GAP_SECONDS,
    "sessionGapSeconds"
  );
  const originalIndexById = new Map(
    batch.evidence.map((item, index) => [item.evidence_id, index])
  );
  const creatorStatistics = new Map(
    (batch.summary.population.creator_statistics ?? [])
      .map((item) => [item.creator_name, item])
  );
  const titleCounts = new Map();
  for (const item of batch.evidence) {
    const title = clean(item.title, 240);
    if (title) titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
  }
  const ordered = [...batch.evidence].sort((left, right) =>
    evidenceTimestamp(left) - evidenceTimestamp(right)
      || left.evidence_id.localeCompare(right.evidence_id)
  );
  const rows = ordered.map((item, index) => {
    const creator = creatorStatistics.get(item.creator_name);
    const previous = ordered[index - 1];
    const secondsSincePrevious = previous
      ? elapsedSeconds(previous, item)
      : null;
    return {
      row_key: `r_${sha256(`${batch.batch_id}|${item.evidence_id}`).slice(0, 12)}`,
      evidence_id: item.evidence_id,
      source_index: originalIndexById.get(item.evidence_id),
      title: item.title,
      creator_name: item.creator_name,
      category: item.category,
      watched_at: item.watched_at ?? null,
      watched_date: item.watched_date ?? null,
      duration_seconds: item.duration_seconds ?? null,
      watched_duration_seconds: item.watched_duration_seconds ?? null,
      completion_ratio: item.completion_ratio ?? null,
      repeat_count: item.repeat_count ?? 1,
      explicit_project_feedback: item.explicit_project_feedback ?? null,
      creator_total_events: creator?.event_count ?? 0,
      creator_active_days: creator?.active_day_count ?? 0,
      title_total_events: titleCounts.get(clean(item.title, 240)) ?? 0,
      seconds_since_previous: secondsSincePrevious,
      previous_watched_duration_seconds:
        previous?.watched_duration_seconds ?? null,
      previous_completion_ratio: previous?.completion_ratio ?? null
    };
  });
  const rowKeys = new Set(rows.map((item) => item.row_key));
  if (rowKeys.size !== rows.length) {
    throw evidenceError("FILTER_ROW_KEY_COLLISION", "过滤输入 row_key 发生碰撞");
  }
  const slices = [];
  for (let start = 0; start < rows.length;) {
    const end = chooseFilterSliceEnd(rows, start, {
      targetSize,
      maxSize,
      sessionGapSeconds
    });
    const coreRows = rows.slice(start, end);
    const sliceId = `slice_${sha256([
      batch.batch_id,
      FILTER_SLICE_POLICY_VERSION,
      targetSize,
      maxSize,
      sessionGapSeconds,
      coreRows[0]?.row_key,
      coreRows.at(-1)?.row_key
    ].join("|")).slice(0, 20)}`;
    slices.push({
      slice_id: sliceId,
      policy_version: FILTER_SLICE_POLICY_VERSION,
      offset: start,
      count: coreRows.length,
      total_count: rows.length,
      target_size: targetSize,
      max_size: maxSize,
      session_gap_seconds: sessionGapSeconds,
      first_local_date: coreRows[0]?.watched_date ?? null,
      last_local_date: coreRows.at(-1)?.watched_date ?? null,
      previous_context: rows.slice(Math.max(0, start - 2), start)
        .map(toFilterBoundaryContext),
      next_context: rows.slice(end, Math.min(rows.length, end + 2))
        .map(toFilterBoundaryContext),
      rows: coreRows
    });
    start = end;
  }
  return slices;
}

/**
 * 对白名单证据子集做纯算术聚合。用于把“源数据覆盖统计”和
 * “实际参与画像判断的统计”分开，避免已过滤噪声通过全量聚合重新进入画像。
 */
export function buildEvidencePopulationSummary(evidence, options = {}) {
  if (!Array.isArray(evidence)) {
    throw new TypeError("evidence 必须是数组");
  }
  const timeZone = normalizeTimeZone(options.timeZone ?? DEFAULT_BEHAVIOR_TIMEZONE);
  const includeTemporalDistribution = options.includeTemporalDistribution !== false;
  const categories = new Map();
  const creators = new Map();
  const contentIds = new Set();
  const overallTemporal = createTemporalAccumulator();
  for (const item of evidence) {
    const categoryName = clean(item.category, 80) || "未分类";
    if (!categories.has(categoryName)) {
      categories.set(categoryName, {
        category: categoryName,
        event_count: 0,
        temporal: createTemporalAccumulator()
      });
    }
    const category = categories.get(categoryName);
    category.event_count += 1;
    recordTemporalFact(category.temporal, item.watched_at, timeZone);
    recordTemporalFact(overallTemporal, item.watched_at, timeZone);
    contentIds.add(clean(item.public_content_id, 160) || item.evidence_id);
    const creatorName = clean(item.creator_name, 100);
    if (!creatorName) continue;
    if (!creators.has(creatorName)) {
      creators.set(creatorName, {
        creator_name: creatorName,
        event_count: 0,
        content_keys: new Set(),
        active_days: new Set(),
        temporal: createTemporalAccumulator(),
        watched_seconds: 0
      });
    }
    const creator = creators.get(creatorName);
    creator.event_count += 1;
    creator.content_keys.add(clean(item.public_content_id, 160) || item.evidence_id);
    if (item.watched_at) {
      creator.active_days.add(formatDateInTimeZone(item.watched_at, timeZone));
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(item.watched_date ?? "")) {
      creator.active_days.add(item.watched_date);
    }
    recordTemporalFact(creator.temporal, item.watched_at, timeZone);
    if (Number.isFinite(item.watched_duration_seconds)) {
      const watchedSeconds = Number.isFinite(item.duration_seconds)
        && item.duration_seconds > 0
        ? Math.min(item.watched_duration_seconds, item.duration_seconds)
        : item.watched_duration_seconds;
      creator.watched_seconds += watchedSeconds;
    }
  }
  const validCount = evidence.length;
  return {
    valid_event_count: validCount,
    unique_content_count: contentIds.size,
    unique_creator_count: creators.size,
    unique_category_count: categories.size,
    known_completion_count: evidence.filter((item) =>
      Number.isFinite(item.completion_ratio)
    ).length,
    total_watched_hours: round(evidence.reduce((sum, item) =>
      sum + (Number.isFinite(item.watched_duration_seconds)
        ? item.watched_duration_seconds : 0), 0) / 3600),
    ...(includeTemporalDistribution
      ? {
          temporal_distribution: {
            timezone: timeZone,
            ...materializeTemporalDistribution(overallTemporal)
          }
        }
      : {}),
    category_statistics: [...categories.values()]
      .map((item) => ({
        category: item.category,
        event_count: item.event_count,
        event_share: round(validCount > 0 ? item.event_count / validCount : 0),
        ...(includeTemporalDistribution
          ? { temporal_distribution: materializeTemporalDistribution(item.temporal) }
          : {})
      }))
      .sort((left, right) =>
        right.event_count - left.event_count
          || left.category.localeCompare(right.category, "zh-CN")
      ),
    creator_statistics: [...creators.values()]
      .map((item) => ({
        creator_name: item.creator_name,
        event_count: item.event_count,
        unique_content_count: item.content_keys.size,
        active_day_count: item.active_days.size,
        repeated_content_count: 0,
        event_share: round(validCount > 0 ? item.event_count / validCount : 0),
        watched_hours: round(item.watched_seconds / 3600),
        ...(includeTemporalDistribution
          ? { temporal_distribution: materializeTemporalDistribution(item.temporal) }
          : {})
      }))
      .sort((left, right) =>
        right.event_count - left.event_count
          || left.creator_name.localeCompare(right.creator_name, "zh-CN")
      )
  };
}

function validateEvidenceItems(items, rootPath, errors, timeZone) {
  const evidenceIds = new Set();
  for (let index = 0; index < (items?.length ?? 0); index += 1) {
    const item = items[index];
    const path = `${rootPath}.${index}`;
    if (!/^evidence_[a-f0-9]{24}$/.test(item?.evidence_id ?? "")) {
      errors.push(finding(`${path}.evidence_id`, "invalid_identifier"));
    }
    if (evidenceIds.has(item?.evidence_id)) errors.push(finding(`${path}.evidence_id`, "duplicate"));
    evidenceIds.add(item?.evidence_id);
    if (!ALLOWED_SOURCES.includes(item?.source)) errors.push(finding(`${path}.source`, "invalid_source"));
    for (const field of ["title", "creator_name", "category"]) {
      if (typeof item?.[field] !== "string") errors.push(finding(`${path}.${field}`, "invalid_text"));
    }
    const legacyEvidence = item?.watched_date === undefined
      && typeof item?.completion_band === "string";
    const hasWatchedAt = Object.hasOwn(item ?? {}, "watched_at");
    const hasWatchedDate = Object.hasOwn(item ?? {}, "watched_date");
    if (!legacyEvidence && !hasWatchedAt && !hasWatchedDate) {
      errors.push(finding(path, "watch_time_required"));
    }
    if (hasWatchedAt && !isIso(item?.watched_at)) {
      errors.push(finding(`${path}.watched_at`, "invalid_datetime"));
    }
    if (hasWatchedDate && !/^\d{4}-\d{2}-\d{2}$/.test(item?.watched_date ?? "")) {
      errors.push(finding(`${path}.watched_date`, "invalid_date"));
    }
    if (hasWatchedAt && hasWatchedDate && isIso(item?.watched_at) && isValidTimeZone(timeZone)) {
      if (formatDateInTimeZone(item.watched_at, timeZone) !== item.watched_date) {
        errors.push(finding(path, "watched_at_date_mismatch"));
      }
    }
    if (!Number.isInteger(item?.repeat_count) || item.repeat_count < 1) {
      errors.push(finding(`${path}.repeat_count`, "invalid_count"));
    }
    for (const field of legacyEvidence
      ? []
      : ["duration_seconds", "watched_duration_seconds", "completion_ratio"]) {
      if (item?.[field] !== null
        && (!Number.isFinite(item?.[field])
          || item[field] < 0
          || (field === "completion_ratio" && item[field] > 1))) {
        errors.push(finding(`${path}.${field}`, "invalid_number"));
      }
    }
    if (Object.hasOwn(item ?? {}, "url")) {
      errors.push(finding(path, "raw_or_precise_field_not_allowed"));
    }
  }
}

export function toProfileEvidenceSummary(batch) {
  const errors = validateBehaviorEvidenceBatch(batch);
  if (errors.length > 0) {
    throw evidenceError(
      "INVALID_BEHAVIOR_EVIDENCE_BATCH",
      `行为证据包无效：${errors[0].path}/${errors[0].code}`
    );
  }
  const sources = batch.summary.source_counts
    .filter((item) => item.count > 0)
    .map((item) => item.source);
  return {
    ref_id: `behavior_batch:${batch.batch_id}`,
    kind: "aggregated_behavior",
    source_version: `${batch.policy_version}:${batch.batch_id}`,
    observed_at: batch.generated_at,
    summary: `本地代码从 ${batch.summary.valid_event_count} 条有效行为中只提取公开字段白名单，全部交给 Hermes 做语义分析；未做信号分级、偏好打分或抽样。来源：${sources.join("、") || "无"}。`
  };
}

function normalizeSources(sources, now) {
  return {
    watch_history: normalizeWatchHistory(sources.watch_history),
    favorites: normalizeList(sources.favorites, "favorites", now),
    follows: normalizeFollows(sources.follows, now),
    likes: normalizeList(sources.likes, "likes", now),
    project_feedback: normalizeFeedback(sources.project_feedback, now)
  };
}

function normalizeWatchHistory(value) {
  if (value === undefined || value === null) return [];
  const parsed = parseWatchHistory(value);
  return parsed.events.map((event) => ({
    ...event,
    is_coin: optionalBoolean(event.is_coin),
    feedback_action: null
  }));
}

function normalizeList(values, source, now) {
  const rows = extractList(values);
  return rows.map((item, index) => ({
    event_id: `${source}_${sha256(stableStringify({ item, index })).slice(0, 20)}`,
    video_id: clean(item?.bvid ?? item?.video_id, 80) || `${source}-${index}`,
    title: clean(item?.title ?? item?.video_title, 240),
    up_name: clean(item?.up_name ?? item?.author_name ?? item?.author, 100),
    category: clean(item?.category ?? item?.tag_name ?? item?.tname, 80),
    watched_at: optionalIso(item?.observed_at ?? item?.watched_at) ?? now.toISOString(),
    duration_seconds: optionalNonNegative(item?.duration_seconds ?? item?.duration),
    watched_duration_seconds: null,
    // 收藏列表只证明曾保存，不能伪造 100% 完成度或提高偏好权重。
    completion_ratio: null,
    is_liked: source === "likes" ? true : optionalBoolean(item?.is_liked),
    is_favorite: source === "favorites" ? true : optionalBoolean(item?.is_favorite),
    is_coin: optionalBoolean(item?.is_coin),
    feedback_action: null,
    source
  })).filter((item) => item.title || item.up_name);
}

function normalizeFollows(values, now) {
  const rows = extractList(values);
  return rows.flatMap((item, index) => {
    const titles = Array.isArray(item?.video_titles) && item.video_titles.length > 0
      ? item.video_titles.slice(0, 20)
      : [item?.title ?? item?.video_title ?? ""];
    const creatorName = clean(
      item?.name ?? item?.up_name ?? item?.owner?.name,
      100
    );
    return titles.map((title, titleIndex) => ({
      event_id: `follows_${sha256(`${index}|${titleIndex}|${creatorName}|${clean(title, 240)}`).slice(0, 20)}`,
      video_id: `follow-${index}-${titleIndex}`,
      title: clean(title, 240),
      up_name: creatorName,
      category: clean(item?.category, 80),
      watched_at: optionalIso(item?.observed_at),
      duration_seconds: null,
      watched_duration_seconds: null,
      completion_ratio: null,
      is_liked: null,
      is_favorite: null,
      is_coin: null,
      feedback_action: null,
      source: "follows"
    }));
  }).filter((item) => item.title || item.up_name);
}

function normalizeFeedback(values, now) {
  const rows = extractList(values);
  return rows.map((item, index) => ({
    event_id: `feedback_${sha256(stableStringify({ item, index })).slice(0, 20)}`,
    video_id: clean(item?.video_id, 80) || `feedback-${index}`,
    title: clean(item?.title, 240),
    up_name: clean(item?.up_name ?? item?.creator_name, 100),
    category: clean(item?.category, 80),
    watched_at: optionalIso(item?.occurred_at) ?? now.toISOString(),
    duration_seconds: optionalNonNegative(item?.duration_seconds),
    watched_duration_seconds: null,
    completion_ratio: optionalRatio(item?.completion_ratio),
    is_liked: item?.action === "like" ? true : null,
    is_favorite: null,
    is_coin: null,
    feedback_action: clean(item?.action, 40),
    source: "project_feedback"
  })).filter((item) => item.title || item.video_id);
}

function extractList(value) {
  if (Array.isArray(value)) return value;
  for (const candidate of [value?.data, value?.list, value?.items]) {
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
}

function toPublicEvidence(event, repeatCount, options = {}) {
  const watchedAt = optionalIso(event.watched_at);
  const watchedDate = watchedAt
    ? formatDateInTimeZone(watchedAt, options.timeZone ?? DEFAULT_BEHAVIOR_TIMEZONE)
    : null;
  return {
    evidence_id: `evidence_${sha256(`${event.source}|${event.event_id}|${event.video_id}|${event.title}`).slice(0, 24)}`,
    source: event.source,
    public_content_id: clean(event.video_id, 80),
    title: clean(event.title, 240),
    creator_name: clean(event.up_name, 100),
    category: clean(event.category, 80),
    ...(options.includeExactTimestamp && watchedAt ? { watched_at: watchedAt } : {}),
    ...(watchedDate ? { watched_date: watchedDate } : {}),
    duration_seconds: finiteOrNull(event.duration_seconds),
    watched_duration_seconds: finiteOrNull(event.watched_duration_seconds),
    completion_ratio: finiteOrNull(event.completion_ratio),
    repeat_count: repeatCount,
    explicit_project_feedback: clean(event.feedback_action, 40) || null
  };
}

function buildCreatorRelationships(values, now) {
  const byCreator = new Map();
  for (const item of Array.isArray(values) ? values : []) {
    const creatorName = clean(item?.up_name, 100);
    if (!creatorName) continue;
    const observedAt = optionalIso(item?.watched_at);
    const publicTitles = uniqueStrings(
      [
        ...(Array.isArray(item?.video_titles) ? item.video_titles : []),
        item?.title
      ].map((title) => clean(title, 240))
    ).slice(0, 20);
    const relationship = {
      relationship_id: `relationship_${sha256(`follow|${creatorName}`).slice(0, 24)}`,
      source: "follows",
      creator_name: creatorName,
      relation: "followed",
      recency_band: observedAt ? recencyBandFor(observedAt, now) : "unknown",
      public_titles: publicTitles
    };
    const current = byCreator.get(creatorName);
    if (!current) {
      byCreator.set(creatorName, relationship);
      continue;
    }
    current.public_titles = uniqueStrings([...current.public_titles, ...publicTitles]).slice(0, 20);
    if (current.recency_band === "unknown" && relationship.recency_band !== "unknown") {
      current.recency_band = relationship.recency_band;
    }
  }
  return [...byCreator.values()].sort((left, right) =>
    left.creator_name.localeCompare(right.creator_name, "zh-CN")
  );
}

function validateCreatorRelationships(values, errors) {
  if (!Array.isArray(values) || values.length > 2_000) {
    errors.push(finding("creator_relationships", "invalid_array"));
    return;
  }
  const ids = new Set();
  for (let index = 0; index < values.length; index += 1) {
    const item = values[index];
    const path = `creator_relationships.${index}`;
    if (!/^relationship_[a-f0-9]{24}$/.test(item?.relationship_id ?? "")) {
      errors.push(finding(`${path}.relationship_id`, "invalid_identifier"));
    }
    if (ids.has(item?.relationship_id)) errors.push(finding(`${path}.relationship_id`, "duplicate"));
    ids.add(item?.relationship_id);
    if (item?.source !== "follows" || item?.relation !== "followed") {
      errors.push(finding(path, "invalid_relationship"));
    }
    if (!clean(item?.creator_name, 100)) errors.push(finding(`${path}.creator_name`, "missing"));
    if (!RECENCY_BANDS.includes(item?.recency_band)) {
      errors.push(finding(`${path}.recency_band`, "invalid_enum"));
    }
    if (!Array.isArray(item?.public_titles)
      || item.public_titles.length > 20
      || item.public_titles.some((title) => !clean(title, 240))) {
      errors.push(finding(`${path}.public_titles`, "invalid_array"));
    }
  }
}

function deduplicateEvents(events) {
  const seen = new Set();
  const uniqueEvents = [];
  let duplicateCount = 0;
  for (const event of events) {
    const signature = `${event.source}|${event.video_id}|${event.watched_at}|${event.feedback_action ?? ""}`;
    if (seen.has(signature)) {
      duplicateCount += 1;
      continue;
    }
    seen.add(signature);
    uniqueEvents.push(event);
  }
  return { uniqueEvents, duplicateCount };
}

function countRepeatedContent(events) {
  const counts = new Map();
  for (const event of events) {
    const key = contentKey(event);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function contentKey(event) {
  const videoId = clean(event?.video_id, 80);
  if (videoId && !/^(?:unknown-|follow-|favorites-|likes-|feedback-)/.test(videoId)) {
    return `video:${videoId}`;
  }
  return `text:${clean(event?.title, 240).toLowerCase()}|${clean(event?.up_name, 100).toLowerCase()}`;
}

function recencyBandFor(value, now) {
  const timestamp = Date.parse(value ?? "");
  if (!Number.isFinite(timestamp) || timestamp > now.getTime()) return "unknown";
  const ageDays = (now.getTime() - timestamp) / 86_400_000;
  if (ageDays <= 30) return "last_30_days";
  if (ageDays <= 180) return "days_31_to_180";
  return "older";
}

function deriveSourceWindow(events) {
  const months = events
    .map((event) => optionalIso(event.watched_at))
    .filter(Boolean)
    .map((value) => value.slice(0, 7))
    .sort();
  return {
    granularity: "month",
    from: months[0] ?? null,
    to: months.at(-1) ?? null
  };
}

function buildPopulationSummary(events, repeatCounts, options = {}) {
  const validCount = events.length;
  const timeZone = options.timeZone ?? DEFAULT_BEHAVIOR_TIMEZONE;
  const includeTemporalDistribution = options.includeTemporalDistribution === true;
  const categories = new Map();
  const creators = new Map();
  const contentIds = new Set();
  const overallTemporal = createTemporalAccumulator();
  for (const event of events) {
    const category = clean(event.category, 80) || "未分类";
    if (!categories.has(category)) {
      categories.set(category, {
        category,
        event_count: 0,
        temporal: createTemporalAccumulator()
      });
    }
    const categoryStats = categories.get(category);
    categoryStats.event_count += 1;
    recordTemporalFact(categoryStats.temporal, event.watched_at, timeZone);
    recordTemporalFact(overallTemporal, event.watched_at, timeZone);
    contentIds.add(contentKey(event));
    const creatorName = clean(event.up_name, 100);
    if (!creatorName) continue;
    if (!creators.has(creatorName)) {
      creators.set(creatorName, {
        creator_name: creatorName,
        event_count: 0,
        content_keys: new Set(),
        active_days: new Set(),
        temporal: createTemporalAccumulator(),
        repeated_content_keys: new Set(),
        watched_seconds: 0
      });
    }
    const creator = creators.get(creatorName);
    const key = contentKey(event);
    creator.event_count += 1;
    creator.content_keys.add(key);
    const localDate = formatDateInTimeZone(event.watched_at, timeZone);
    if (localDate) creator.active_days.add(localDate);
    recordTemporalFact(creator.temporal, event.watched_at, timeZone);
    if ((repeatCounts.get(key) ?? 1) >= 2) creator.repeated_content_keys.add(key);
    if (Number.isFinite(event.watched_duration_seconds)) {
      const credibleWatchedSeconds = Number.isFinite(event.duration_seconds)
        && event.duration_seconds > 0
        ? Math.min(event.watched_duration_seconds, event.duration_seconds)
        : event.watched_duration_seconds;
      creator.watched_seconds += credibleWatchedSeconds;
    }
  }
  const creatorStatistics = [...creators.values()]
    .map((creator) => {
      const uniqueContentCount = creator.content_keys.size;
      const activeDayCount = creator.active_days.size;
      const share = validCount > 0 ? creator.event_count / validCount : 0;
      return {
        creator_name: creator.creator_name,
        event_count: creator.event_count,
        unique_content_count: uniqueContentCount,
        active_day_count: activeDayCount,
        repeated_content_count: creator.repeated_content_keys.size,
        event_share: round(share),
        watched_hours: round(creator.watched_seconds / 3600),
        ...(includeTemporalDistribution
          ? { temporal_distribution: materializeTemporalDistribution(creator.temporal) }
          : {})
      };
    })
    .sort((left, right) =>
      right.event_count - left.event_count
        || left.creator_name.localeCompare(right.creator_name, "zh-CN")
    );
  return {
    valid_event_count: validCount,
    unique_content_count: contentIds.size,
    unique_creator_count: creators.size,
    unique_category_count: categories.size,
    known_completion_count: events.filter((item) => Number.isFinite(item.completion_ratio)).length,
    total_watched_hours: round(events.reduce((sum, item) =>
      sum + (Number.isFinite(item.watched_duration_seconds)
        ? item.watched_duration_seconds : 0), 0) / 3600),
    ...(includeTemporalDistribution
      ? {
          temporal_distribution: {
            timezone: timeZone,
            ...materializeTemporalDistribution(overallTemporal)
          }
        }
      : {}),
    category_statistics: [...categories.values()]
      .map((item) => ({
        category: item.category,
        event_count: item.event_count,
        event_share: round(validCount > 0 ? item.event_count / validCount : 0),
        ...(includeTemporalDistribution
          ? { temporal_distribution: materializeTemporalDistribution(item.temporal) }
          : {})
      }))
      .sort((left, right) =>
        right.event_count - left.event_count
          || left.category.localeCompare(right.category, "zh-CN")
      ),
    creator_statistics: creatorStatistics
  };
}

function createTemporalAccumulator() {
  return {
    timestamps: [],
    eventsByLocalDate: new Map()
  };
}

function recordTemporalFact(accumulator, value, timeZone) {
  const watchedAt = optionalIso(value);
  if (!watchedAt) return;
  accumulator.timestamps.push(watchedAt);
  const localDate = formatDateInTimeZone(watchedAt, timeZone);
  accumulator.eventsByLocalDate.set(
    localDate,
    (accumulator.eventsByLocalDate.get(localDate) ?? 0) + 1
  );
}

function materializeTemporalDistribution(accumulator) {
  const timestamps = [...accumulator.timestamps].sort();
  return {
    first_watched_at: timestamps[0] ?? null,
    last_watched_at: timestamps.at(-1) ?? null,
    active_day_count: accumulator.eventsByLocalDate.size,
    events_by_local_date: [...accumulator.eventsByLocalDate.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([date, eventCount]) => ({
        date,
        event_count: eventCount
      }))
  };
}

function chooseFilterSliceEnd(rows, start, options) {
  const remaining = rows.length - start;
  if (remaining <= options.maxSize) return rows.length;
  const ideal = Math.min(rows.length, start + options.targetSize);
  const maximum = Math.min(rows.length, start + options.maxSize);
  const minimum = Math.max(start + 1, ideal - Math.min(24, Math.floor(options.targetSize / 4)));
  const candidates = [];
  for (let index = minimum; index <= maximum; index += 1) {
    const gap = rows[index]?.seconds_since_previous;
    if (Number.isFinite(gap) && gap >= options.sessionGapSeconds) {
      candidates.push(index);
    }
  }
  if (candidates.length === 0) return maximum;
  return candidates.sort((left, right) =>
    Math.abs(left - ideal) - Math.abs(right - ideal)
      || left - right
  )[0];
}

function toFilterBoundaryContext(row) {
  return {
    row_key: row.row_key,
    title: row.title,
    creator_name: row.creator_name,
    category: row.category,
    watched_at: row.watched_at,
    watched_date: row.watched_date,
    watched_duration_seconds: row.watched_duration_seconds,
    completion_ratio: row.completion_ratio
  };
}

function evidenceTimestamp(item) {
  const exact = Date.parse(item?.watched_at ?? "");
  if (Number.isFinite(exact)) return exact;
  const dateOnly = Date.parse(`${item?.watched_date ?? "1970-01-01"}T00:00:00.000Z`);
  return Number.isFinite(dateOnly) ? dateOnly : 0;
}

function elapsedSeconds(previous, current) {
  const left = evidenceTimestamp(previous);
  const right = evidenceTimestamp(current);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return null;
  return Math.max(0, Math.round((right - left) / 1000));
}

function positiveInteger(value, fallback, field) {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) {
    throw evidenceError("INVALID_FILTER_SLICE_OPTION", `${field} 必须是正整数`);
  }
  return number;
}

function validatePopulationTemporalDistributions(population, errors, timeZone) {
  const distributions = [];
  if (population?.temporal_distribution !== undefined) {
    distributions.push(["summary.population.temporal_distribution", population.temporal_distribution, true]);
  }
  for (let index = 0; index < (population?.category_statistics?.length ?? 0); index += 1) {
    const value = population.category_statistics[index]?.temporal_distribution;
    if (value !== undefined) {
      distributions.push([
        `summary.population.category_statistics.${index}.temporal_distribution`,
        value,
        false
      ]);
    }
  }
  for (let index = 0; index < (population?.creator_statistics?.length ?? 0); index += 1) {
    const value = population.creator_statistics[index]?.temporal_distribution;
    if (value !== undefined) {
      distributions.push([
        `summary.population.creator_statistics.${index}.temporal_distribution`,
        value,
        false
      ]);
    }
  }
  for (const [path, distribution, includesTimezone] of distributions) {
    if (!distribution || typeof distribution !== "object" || Array.isArray(distribution)) {
      errors.push(finding(path, "invalid_temporal_distribution"));
      continue;
    }
    if (includesTimezone && distribution.timezone !== timeZone) {
      errors.push(finding(`${path}.timezone`, "timezone_mismatch"));
    }
    if (!Number.isInteger(distribution.active_day_count)
      || distribution.active_day_count < 0) {
      errors.push(finding(`${path}.active_day_count`, "invalid_count"));
    }
    if (!Array.isArray(distribution.events_by_local_date)) {
      errors.push(finding(`${path}.events_by_local_date`, "invalid_array"));
      continue;
    }
    const dates = distribution.events_by_local_date.map((item) => item?.date);
    if (dates.some((date) => !/^\d{4}-\d{2}-\d{2}$/.test(date ?? ""))
      || dates.some((date, index) => index > 0 && date <= dates[index - 1])
      || distribution.events_by_local_date.some((item) =>
        !Number.isInteger(item?.event_count) || item.event_count < 1
      )
      || distribution.active_day_count !== dates.length) {
      errors.push(finding(`${path}.events_by_local_date`, "invalid_daily_counts"));
    }
    if (distribution.active_day_count === 0) {
      if (distribution.first_watched_at !== null || distribution.last_watched_at !== null) {
        errors.push(finding(path, "invalid_empty_time_range"));
      }
    } else if (!isIso(distribution.first_watched_at) || !isIso(distribution.last_watched_at)) {
      errors.push(finding(path, "invalid_time_range"));
    }
    for (const forbiddenField of [
      "burst_score",
      "stability_score",
      "preference_score",
      "peak_day_share",
      "is_burst"
    ]) {
      if (Object.hasOwn(distribution, forbiddenField)) {
        errors.push(finding(`${path}.${forbiddenField}`, "product_judgment_not_allowed"));
      }
    }
  }
}

export function formatDateInTimeZone(value, timeZone = DEFAULT_BEHAVIOR_TIMEZONE) {
  const watchedAt = optionalIso(value);
  if (!watchedAt) return null;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: normalizeTimeZone(timeZone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  const parts = Object.fromEntries(
    formatter.formatToParts(new Date(watchedAt))
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value])
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function normalizeTimeZone(value) {
  const timeZone = clean(value, 80);
  if (!isValidTimeZone(timeZone)) {
    throw evidenceError("INVALID_ANALYSIS_TIMEZONE", `分析时区无效：${timeZone || "<空>"}`);
  }
  return timeZone;
}

function isValidTimeZone(value) {
  if (!clean(value, 80)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function optionalBoolean(value) {
  if (value === true || value === 1 || value === "1") return true;
  if (value === false || value === 0 || value === "0") return false;
  return null;
}

function optionalNonNegative(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, number) : null;
}

function optionalRatio(value) {
  const number = Number(value);
  return Number.isFinite(number) ? clamp(number, 0, 1) : null;
}

function finiteOrNull(value) {
  return Number.isFinite(value) ? round(Number(value)) : null;
}

function optionalIso(value) {
  const timestamp = Date.parse(value ?? "");
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function toDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间无效");
  return date;
}

function isIso(value) {
  return optionalIso(value) === value;
}

function clean(value, maximum) {
  return typeof value === "string" || typeof value === "number"
    ? String(value).trim().slice(0, maximum)
    : "";
}

function uniqueStrings(values) {
  return [...new Set(values.filter(Boolean))];
}

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}

function round(value) {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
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

function evidenceError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
