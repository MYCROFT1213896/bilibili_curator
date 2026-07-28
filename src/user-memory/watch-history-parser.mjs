import { createHash } from "node:crypto";

const MAX_TEXT = Object.freeze({ title: 240, up_name: 100, category: 80, video_id: 80 });

export function parseWatchHistory(input, options = {}) {
  const rows = extractRows(input);
  const events = [];
  const warnings = [];
  for (let index = 0; index < rows.length; index += 1) {
    try {
      events.push(normalizeHistoryRow(rows[index], index));
    } catch (error) {
      warnings.push({ index, code: error.code ?? "invalid_row", message: safeMessage(error) });
    }
  }
  if (warnings.length > 0) options.logger?.(`观看历史有 ${warnings.length} 条无法解析，已跳过；其余 ${events.length} 条继续使用。`);
  return { events, warnings, total: rows.length, parsed: events.length, skipped: warnings.length };
}

export function normalizeHistoryRow(row, index = 0) {
  if (!row || typeof row !== "object" || Array.isArray(row)) throw parserError("invalid_row", "记录必须是对象");
  const title = text(row.title ?? row.video_title, MAX_TEXT.title);
  const upName = text(row.author_name ?? row.up_name ?? row.author, MAX_TEXT.up_name);
  const category = text(row.tag_name ?? row.category ?? row.tname ?? row.business, MAX_TEXT.category);
  // 画像时间只采用 B 站 view_at（或项目内已规范化的 watched_at/time）。
  // 不使用导出中的毫秒级 timestamp 猜测更高精度。
  const watchedAt = normalizeViewTimestamp(row.view_at ?? row.watched_at ?? row.time);
  if (!title) throw parserError("missing_title", "缺少视频标题");
  if (!watchedAt) throw parserError("missing_timestamp", "缺少有效观看时间");

  const videoId = firstNonEmptyText(
    [row.bvid, row.video_id, row.id, row.cid],
    MAX_TEXT.video_id
  ) || `unknown-${index}`;
  const durationSeconds = optionalNonNegative(row.duration ?? row.duration_seconds);
  const watchedSeconds = optionalNonNegative(row.progress ?? row.watched_duration ?? row.watched_duration_seconds);
  return {
    event_id: stableEventId(videoId, watchedAt, index),
    video_id: videoId,
    title,
    up_name: upName,
    category,
    watched_at: watchedAt,
    duration_seconds: durationSeconds,
    watched_duration_seconds: watchedSeconds,
    completion_ratio: durationSeconds > 0 && watchedSeconds !== null ? round(Math.min(1, watchedSeconds / durationSeconds)) : null,
    is_liked: optionalBoolean(row.is_liked ?? row.liked ?? row.like),
    is_favorite: optionalBoolean(row.is_fav ?? row.is_favorite ?? row.favorited),
    source: "watch_history"
  };
}

export function historyDecayFactor(watchedAt, referenceTime = new Date()) {
  const watched = new Date(watchedAt).getTime();
  const reference = new Date(referenceTime).getTime();
  if (Number.isNaN(watched) || Number.isNaN(reference)) throw new TypeError("衰减计算需要有效时间");
  const ageDays = Math.max(0, (reference - watched) / 86_400_000);
  if (ageDays <= 90) return 1;
  if (ageDays <= 180) return 0.5;
  return 0.2;
}

export function isShortTermEvent(event, referenceTime = new Date(), windowDays = 30) {
  const watched = new Date(event?.watched_at).getTime();
  const reference = new Date(referenceTime).getTime();
  return Number.isFinite(watched) && Number.isFinite(reference)
    && watched <= reference
    && reference - watched <= Math.max(1, Number(windowDays) || 30) * 86_400_000;
}

function extractRows(value) {
  if (Array.isArray(value)) return value;
  for (const candidate of [value?.data, value?.list, value?.history, value?.items]) {
    if (Array.isArray(candidate)) return candidate;
  }
  throw new TypeError("观看历史 JSON 必须是数组，或包含 data/list/history/items 数组");
}

function normalizeViewTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (Math.abs(value) > 10_000_000_000) return null;
    const date = new Date(Math.trunc(value) * 1000);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && /^\d+(?:\.\d+)?$/.test(value.trim())) {
      return normalizeViewTimestamp(numeric);
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    date.setUTCMilliseconds(0);
    return date.toISOString();
  }
  return null;
}

function stableEventId(videoId, watchedAt, index) {
  return `watch_${createHash("sha256").update(`${videoId}|${watchedAt}|${index}`).digest("hex").slice(0, 20)}`;
}

function text(value, maximum) {
  return typeof value === "string" || typeof value === "number" ? String(value).trim().slice(0, maximum) : "";
}

function firstNonEmptyText(values, maximum) {
  for (const value of values) {
    const normalized = text(value, maximum);
    if (normalized) return normalized;
  }
  return "";
}

function optionalNonNegative(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function optionalBoolean(value) {
  if (value === true || value === 1 || value === "1") return true;
  if (value === false || value === 0 || value === "0") return false;
  return null;
}

function parserError(code, message) {
  const error = new TypeError(message);
  error.code = code;
  return error;
}

function round(value) {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function safeMessage(error) {
  return String(error?.message ?? error).slice(0, 160);
}
