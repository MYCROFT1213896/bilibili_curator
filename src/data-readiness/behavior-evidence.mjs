import { createHash } from "node:crypto";
import { validateHermesPayloadSafety } from "../hermes-contracts/index.mjs";
import { parseWatchHistory } from "../user-memory/watch-history-parser.mjs";
import { assertDataUseAllowed } from "./authorization.mjs";

export const BEHAVIOR_EVIDENCE_SCHEMA_VERSION = "1.0";
export const BEHAVIOR_EVIDENCE_POLICY_VERSION = "task-014-behavior-evidence-v1";
export const MAX_BEHAVIOR_EVIDENCE_ITEMS = 80;

const ALLOWED_SOURCES = Object.freeze([
  "watch_history",
  "favorites",
  "follows",
  "likes",
  "project_feedback"
]);
const STRENGTHS = Object.freeze(["strong", "medium"]);
const COMPLETION_BANDS = Object.freeze(["high", "medium", "low", "unknown"]);
const RECENCY_BANDS = Object.freeze(["last_30_days", "days_31_to_180", "older", "unknown"]);

export function buildBehaviorEvidenceBatch(input = {}) {
  const now = toDate(input.now ?? new Date());
  const profileId = clean(input.profileId, 120);
  if (!profileId) throw evidenceError("PROFILE_ID_REQUIRED", "生成行为证据必须提供 profileId");
  const sources = normalizeSources(input.sources ?? {}, now);
  const populatedSourceNames = ALLOWED_SOURCES.filter((source) => sources[source].length > 0);
  assertDataUseAllowed(input.authorization, {
    profileId,
    sources: populatedSourceNames
  }, { now });
  const calibration = calibrateCompletion(sources.watch_history);
  const normalized = [
    ...sources.watch_history,
    ...sources.favorites,
    ...sources.follows,
    ...sources.likes,
    ...sources.project_feedback
  ];
  const { uniqueEvents, duplicateCount } = deduplicateEvents(normalized);
  const repeatCounts = countRepeatedContent(uniqueEvents);
  const selected = [];
  const exclusions = {
    invalid_or_anomalous: 0,
    weak_signal: 0,
    duplicate: duplicateCount,
    over_batch_limit: 0
  };
  for (const event of uniqueEvents) {
    const classified = classifyEvent(event, {
      now,
      repeatCount: repeatCounts.get(contentKey(event)) ?? 1,
      calibration
    });
    if (!classified.valid) {
      exclusions.invalid_or_anomalous += 1;
      continue;
    }
    if (!classified.selected) {
      exclusions.weak_signal += 1;
      continue;
    }
    selected.push(toPublicEvidence(event, classified));
  }
  const compacted = aggregateRepeatedEvidence(selected);
  compacted.sort(compareEvidence);
  if (compacted.length > MAX_BEHAVIOR_EVIDENCE_ITEMS) {
    exclusions.over_batch_limit = compacted.length - MAX_BEHAVIOR_EVIDENCE_ITEMS;
    compacted.length = MAX_BEHAVIOR_EVIDENCE_ITEMS;
  }
  const generatedAt = now.toISOString();
  const batchSeed = {
    profile_id: profileId,
    consent_receipt_id: input.authorization.consent_receipt_id,
    generated_at: generatedAt,
    selected_ids: compacted.map((item) => item.evidence_id)
  };
  const batch = {
    schema_version: BEHAVIOR_EVIDENCE_SCHEMA_VERSION,
    policy_version: BEHAVIOR_EVIDENCE_POLICY_VERSION,
    batch_id: `behavior_${sha256(stableStringify(batchSeed)).slice(0, 24)}`,
    consent_receipt_id: input.authorization.consent_receipt_id,
    profile_id: profileId,
    generated_at: generatedAt,
    source_window: deriveSourceWindow(uniqueEvents),
    calibration: {
      method: "observed_completion_distribution_v1",
      sample_size: calibration.sampleSize,
      median_completion: calibration.median,
      high_completion_threshold: calibration.highThreshold
    },
    summary: {
      input_count: normalized.length,
      selected_count: compacted.length,
      strong_count: compacted.filter((item) => item.evidence_strength === "strong").length,
      medium_count: compacted.filter((item) => item.evidence_strength === "medium").length,
      aggregated_repeat_events: selected.length - compacted.length,
      excluded_count: Object.values(exclusions).reduce((sum, count) => sum + count, 0),
      exclusions,
      source_counts: ALLOWED_SOURCES.map((source) => ({
        source,
        count: sources[source].length
      }))
    },
    evidence: compacted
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

export function validateBehaviorEvidenceBatch(value) {
  const errors = [];
  if (value?.schema_version !== BEHAVIOR_EVIDENCE_SCHEMA_VERSION) {
    errors.push(finding("schema_version", "invalid_schema_version"));
  }
  if (value?.policy_version !== BEHAVIOR_EVIDENCE_POLICY_VERSION) {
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
  if (!Array.isArray(value?.evidence)
    || value.evidence.length > MAX_BEHAVIOR_EVIDENCE_ITEMS) {
    errors.push(finding("evidence", "invalid_array"));
  }
  const evidenceIds = new Set();
  for (let index = 0; index < (value?.evidence?.length ?? 0); index += 1) {
    const item = value.evidence[index];
    const path = `evidence.${index}`;
    if (!/^evidence_[a-f0-9]{24}$/.test(item?.evidence_id ?? "")) {
      errors.push(finding(`${path}.evidence_id`, "invalid_identifier"));
    }
    if (evidenceIds.has(item?.evidence_id)) errors.push(finding(`${path}.evidence_id`, "duplicate"));
    evidenceIds.add(item?.evidence_id);
    if (!ALLOWED_SOURCES.includes(item?.source)) errors.push(finding(`${path}.source`, "invalid_source"));
    for (const field of ["title", "creator_name", "category"]) {
      if (typeof item?.[field] !== "string") errors.push(finding(`${path}.${field}`, "invalid_text"));
    }
    if (!COMPLETION_BANDS.includes(item?.completion_band)) {
      errors.push(finding(`${path}.completion_band`, "invalid_enum"));
    }
    if (!RECENCY_BANDS.includes(item?.recency_band)) {
      errors.push(finding(`${path}.recency_band`, "invalid_enum"));
    }
    if (!STRENGTHS.includes(item?.evidence_strength)) {
      errors.push(finding(`${path}.evidence_strength`, "invalid_enum"));
    }
    if (!Number.isInteger(item?.repeat_count) || item.repeat_count < 1) {
      errors.push(finding(`${path}.repeat_count`, "invalid_count"));
    }
    if (!Number.isFinite(item?.rule_confidence)
      || item.rule_confidence < 0
      || item.rule_confidence > 1) {
      errors.push(finding(`${path}.rule_confidence`, "invalid_score"));
    }
    for (const field of ["interaction_signals", "selection_reasons"]) {
      if (!Array.isArray(item?.[field])
        || item[field].length === 0
        || new Set(item[field]).size !== item[field].length) {
        errors.push(finding(`${path}.${field}`, "invalid_non_empty_unique_array"));
      }
    }
    if (Object.hasOwn(item ?? {}, "watched_at")
      || Object.hasOwn(item ?? {}, "duration_seconds")
      || Object.hasOwn(item ?? {}, "completion_ratio")
      || Object.hasOwn(item ?? {}, "url")) {
      errors.push(finding(path, "raw_or_precise_field_not_allowed"));
    }
  }
  for (const safetyError of validateHermesPayloadSafety(value)) errors.push(safetyError);
  return uniqueFindings(errors);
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
    summary: `规则从 ${batch.summary.input_count} 条行为中精选 ${batch.summary.selected_count} 条（强信号 ${batch.summary.strong_count}、中等信号 ${batch.summary.medium_count}），来源：${sources.join("、") || "无"}。逐条公开证据见 behavior_evidence_batch；弱信号仅被丢弃，不推断为不喜欢。`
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
  if (!Array.isArray(values)) return [];
  return values.map((item, index) => ({
    event_id: `${source}_${sha256(stableStringify({ item, index })).slice(0, 20)}`,
    video_id: clean(item?.bvid ?? item?.video_id, 80) || `${source}-${index}`,
    title: clean(item?.title ?? item?.video_title, 240),
    up_name: clean(item?.up_name ?? item?.author_name ?? item?.author, 100),
    category: clean(item?.category ?? item?.tag_name ?? item?.tname, 80),
    watched_at: optionalIso(item?.observed_at ?? item?.watched_at) ?? now.toISOString(),
    duration_seconds: optionalNonNegative(item?.duration_seconds ?? item?.duration),
    watched_duration_seconds: null,
    completion_ratio: source === "favorites" ? 1 : null,
    is_liked: source === "likes" ? true : optionalBoolean(item?.is_liked),
    is_favorite: source === "favorites" ? true : optionalBoolean(item?.is_favorite),
    is_coin: optionalBoolean(item?.is_coin),
    feedback_action: null,
    source
  })).filter((item) => item.title || item.up_name);
}

function normalizeFollows(values, now) {
  if (!Array.isArray(values)) return [];
  return values.flatMap((item, index) => {
    const titles = Array.isArray(item?.video_titles) && item.video_titles.length > 0
      ? item.video_titles.slice(0, 20)
      : [""];
    return titles.map((title, titleIndex) => ({
      event_id: `follows_${sha256(`${index}|${titleIndex}|${clean(item?.name, 100)}|${clean(title, 240)}`).slice(0, 20)}`,
      video_id: `follow-${index}-${titleIndex}`,
      title: clean(title, 240),
      up_name: clean(item?.name ?? item?.up_name, 100),
      category: clean(item?.category, 80),
      watched_at: optionalIso(item?.observed_at) ?? now.toISOString(),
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
  if (!Array.isArray(values)) return [];
  return values.map((item, index) => ({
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

function calibrateCompletion(events) {
  const values = events
    .map((event) => event.completion_ratio)
    .filter((value) => Number.isFinite(value) && value >= 0 && value <= 1)
    .sort((left, right) => left - right);
  if (values.length === 0) return { sampleSize: 0, median: null, highThreshold: 0.8 };
  const median = percentile(values, 0.5);
  const upperQuartile = percentile(values, 0.75);
  return {
    sampleSize: values.length,
    median: round(median),
    highThreshold: round(clamp(Math.max(0.6, Math.min(0.9, upperQuartile)), 0, 1))
  };
}

function classifyEvent(event, context) {
  if (!event.title && !event.up_name) return { valid: false };
  if (Number.isFinite(event.duration_seconds)
    && Number.isFinite(event.watched_duration_seconds)
    && event.duration_seconds > 0
    && event.watched_duration_seconds > event.duration_seconds * 1.15) {
    return { valid: false };
  }
  const interactions = uniqueStrings([
    event.is_favorite ? "favorite" : null,
    event.is_liked ? "like" : null,
    event.is_coin ? "coin" : null,
    event.source === "follows" ? "follow" : null,
    context.repeatCount >= 2 ? "repeat_view" : null,
    ["played", "like"].includes(event.feedback_action) ? "positive_project_feedback" : null,
    event.feedback_action === "dislike" ? "explicit_dislike" : null,
    event.feedback_action === "not_fit_scene" ? "scene_mismatch" : null
  ]);
  const completionBand = completionBandFor(event.completion_ratio, context.calibration);
  const reasons = [];
  let score = 0;
  if (interactions.includes("favorite")) {
    score += 5;
    reasons.push("explicit_favorite");
  }
  if (interactions.includes("like")) {
    score += 4;
    reasons.push("explicit_like");
  }
  if (interactions.includes("coin")) {
    score += 4;
    reasons.push("explicit_coin");
  }
  if (interactions.includes("follow")) {
    score += 4;
    reasons.push("explicit_follow");
  }
  if (interactions.includes("repeat_view")) {
    score += Math.min(4, context.repeatCount);
    reasons.push("repeated_consumption");
  }
  if (interactions.includes("positive_project_feedback")) {
    score += 4;
    reasons.push("explicit_positive_feedback");
  }
  if (interactions.includes("explicit_dislike")) {
    score += 4;
    reasons.push("explicit_negative_feedback");
  }
  if (interactions.includes("scene_mismatch")) {
    score += 3;
    reasons.push("explicit_scene_feedback");
  }
  if (completionBand === "high") {
    score += 3;
    reasons.push("high_completion_relative_to_history");
  } else if (completionBand === "medium") {
    score += 1;
    reasons.push("normal_completion");
  }
  const selected = score >= 2;
  if (!selected) {
    return {
      valid: true,
      selected: false,
      completionBand,
      interactions: interactions.length ? interactions : ["none"],
      reasons: ["weak_or_ambiguous_signal"]
    };
  }
  return {
    valid: true,
    selected: true,
    completionBand,
    interactions: interactions.length ? interactions : ["none"],
    reasons,
    evidenceStrength: score >= 3 ? "strong" : "medium",
    confidence: round(clamp(0.55 + Math.min(score, 8) * 0.05, 0, 0.95)),
    repeatCount: context.repeatCount,
    recencyBand: recencyBandFor(event.watched_at, context.now)
  };
}

function toPublicEvidence(event, classified) {
  return {
    evidence_id: `evidence_${sha256(`${event.source}|${event.event_id}|${event.video_id}|${event.title}`).slice(0, 24)}`,
    source: event.source,
    public_content_id: clean(event.video_id, 80),
    title: clean(event.title, 240),
    creator_name: clean(event.up_name, 100),
    category: clean(event.category, 80),
    completion_band: classified.completionBand,
    interaction_signals: classified.interactions,
    recency_band: classified.recencyBand,
    repeat_count: classified.repeatCount,
    selection_reasons: classified.reasons,
    evidence_strength: classified.evidenceStrength,
    rule_confidence: classified.confidence
  };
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

function completionBandFor(value, calibration) {
  if (!Number.isFinite(value)) return "unknown";
  if (value >= calibration.highThreshold) return "high";
  if (value >= Math.max(0.3, (calibration.median ?? 0.5) * 0.7)) return "medium";
  return "low";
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

function compareEvidence(left, right) {
  const strength = { strong: 2, medium: 1 };
  return strength[right.evidence_strength] - strength[left.evidence_strength]
    || right.rule_confidence - left.rule_confidence
    || left.evidence_id.localeCompare(right.evidence_id);
}

function aggregateRepeatedEvidence(values) {
  const byContent = new Map();
  const strength = { strong: 2, medium: 1 };
  const recency = { last_30_days: 3, days_31_to_180: 2, older: 1, unknown: 0 };
  for (const item of values) {
    const key = `${item.source}|${item.public_content_id || item.title}|${item.creator_name}`;
    const current = byContent.get(key);
    if (!current) {
      byContent.set(key, structuredClone(item));
      continue;
    }
    current.repeat_count = Math.max(current.repeat_count, item.repeat_count);
    current.interaction_signals = uniqueStrings([
      ...current.interaction_signals,
      ...item.interaction_signals
    ]);
    current.selection_reasons = uniqueStrings([
      ...current.selection_reasons,
      ...item.selection_reasons
    ]);
    current.rule_confidence = Math.max(current.rule_confidence, item.rule_confidence);
    if (strength[item.evidence_strength] > strength[current.evidence_strength]) {
      current.evidence_strength = item.evidence_strength;
    }
    if (recency[item.recency_band] > recency[current.recency_band]) {
      current.recency_band = item.recency_band;
    }
    if (item.completion_band === "high"
      || (item.completion_band === "medium" && current.completion_band === "low")) {
      current.completion_band = item.completion_band;
    }
  }
  return [...byContent.values()];
}

function percentile(values, fraction) {
  return values[Math.min(values.length - 1, Math.max(0, Math.floor((values.length - 1) * fraction)))];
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
