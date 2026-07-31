import { createHash } from "node:crypto";
import { parseWatchHistory } from "../user-memory/watch-history-parser.mjs";

const DAY_MS = 86_400_000;
const MAX_EXAMPLES_PER_GROUP = 3;
const MAX_GROUPS = 16;

export function buildMinimalProfileFacts(input, options = {}) {
  assertPlainObject(input, "input");
  const referenceAt = toIso(options.referenceAt ?? input.reference_at ?? new Date());
  const timeZone = options.timeZone ?? input.timezone ?? "Asia/Shanghai";
  const parsed = parseWatchHistory(input.watch_history ?? []);
  const events = parsed.events
    .map((event) => normalizeEvent(event))
    .sort((left, right) => left.watched_at.localeCompare(right.watched_at));
  const behaviorEvents = events.filter(hasWatchSeconds);
  const metadataOnlyEvents = events.filter((event) => !hasWatchSeconds(event));
  const follows = normalizeFollows(input.follows ?? []);
  const followedNames = new Set(follows.map((item) => item.creator_name));
  const explicitPreferences = normalizeStatements(
    input.explicit_preferences,
    "explicit_preferences"
  );
  const feedback = normalizeFeedback(input.project_feedback ?? []);
  const manualCorrections = normalizeStatements(
    input.manual_corrections,
    "manual_corrections"
  );

  const categoryGroups = groupEvents(
    behaviorEvents,
    (item) => item.category || "未标注"
  );
  const creatorGroups = groupEvents(
    behaviorEvents,
    (item) => item.up_name || "未知创作者"
  );
  const categoryStatistics = summarizeGroups(categoryGroups, {
    referenceAt,
    includeFollowed: false
  });
  const creatorStatistics = summarizeGroups(creatorGroups, {
    referenceAt,
    includeFollowed: true,
    followedNames
  });
  const watchedCreators = new Set(
    behaviorEvents.map((item) => item.up_name).filter(Boolean)
  );
  const watchedAndFollowed = follows
    .filter((item) => watchedCreators.has(item.creator_name))
    .map((item) => item.creator_name);

  const facts = {
    schema_version: "minimal-profile-facts.v1",
    generated_at: referenceAt,
    timezone: timeZone,
    data_coverage: {
      sources: [
        ...(parsed.total > 0 ? ["watch_history"] : []),
        ...(follows.length > 0 ? ["follows"] : []),
        ...(explicitPreferences.length > 0 ? ["explicit_preferences"] : []),
        ...(feedback.length > 0 ? ["project_feedback"] : [])
      ],
      watch_rows_total: parsed.total,
      watch_rows_parsed: parsed.parsed,
      watch_rows_skipped: parsed.skipped,
      watch_from: events.at(0)?.watched_at ?? null,
      watch_to: events.at(-1)?.watched_at ?? null,
      follow_count: follows.length,
      behavior_evidence_count: behaviorEvents.length,
      metadata_only_count: metadataOnlyEvents.length,
      known_watch_duration_count: behaviorEvents.length,
      known_completion_count: events.filter(hasCompletion).length,
      limitations: coverageLimitations({
        parsed,
        events,
        follows,
        metadataOnlyEvents
      })
    },
    behavior: summarizeBehavior(behaviorEvents, referenceAt, timeZone, {
      observedEventCount: events.length,
      metadataOnlyEventCount: metadataOnlyEvents.length
    }),
    category_statistics: categoryStatistics,
    creator_statistics: creatorStatistics,
    relationship_summary: {
      watched_and_followed_creators: watchedAndFollowed,
      followed_creators: follows.map((item) => ({
        creator_name: item.creator_name,
        followed_at: item.followed_at,
        public_summary: item.public_summary
      }))
    },
    explicit_preferences: explicitPreferences,
    project_feedback: feedback,
    manual_corrections: manualCorrections,
    guardrails: [
      "点击、展示、关注、低完播或单次跳过都不能单独解释为喜欢或厌恶。",
      "只能描述内容兴趣和消费方式，不推断身份、职业、年龄、收入、健康、政治或宗教。",
      "项目名称、Agent 记忆和任务背景不是用户画像证据。"
    ]
  };
  return {
    facts,
    digest: digest(facts),
    warnings: parsed.warnings
  };
}

function summarizeBehavior(events, referenceAt, timeZone, coverage = {}) {
  const effectiveWatchSeconds = events.reduce(
    (sum, item) => sum + effectiveWatchSecondsFor(item),
    0
  );
  const known = events.filter(hasWatchSeconds);
  const recentCutoff = new Date(referenceAt).getTime() - (30 * DAY_MS);
  const recent = events.filter(
    (item) => new Date(item.watched_at).getTime() >= recentCutoff
  );
  return {
    observed_event_count: coverage.observedEventCount ?? events.length,
    event_count: events.length,
    metadata_only_event_count: coverage.metadataOnlyEventCount ?? 0,
    effective_watch_hours: round(effectiveWatchSeconds / 3600, 2),
    median_known_watch_seconds: median(
      known.map((item) => effectiveWatchSecondsFor(item))
    ),
    under_10_seconds_count: known.filter(
      (item) => effectiveWatchSecondsFor(item) < 10
    ).length,
    completed_count: events.filter(
      (item) => hasCompletion(item) && item.completion_ratio >= 0.95
    ).length,
    recent_30d_event_count: recent.length,
    recent_30d_watch_hours: round(
      recent.reduce((sum, item) => sum + effectiveWatchSecondsFor(item), 0) / 3600,
      2
    ),
    duration_distribution: durationDistribution(events),
    month_distribution: timeDistribution(events, timeZone, "month"),
    daypart_distribution: timeDistribution(events, timeZone, "daypart")
  };
}

function summarizeGroups(groups, options) {
  return [...groups.entries()]
    .map(([label, items]) => {
      const watchSeconds = items.reduce(
        (sum, item) => sum + effectiveWatchSecondsFor(item),
        0
      );
      const recentCutoff = new Date(options.referenceAt).getTime() - (30 * DAY_MS);
      const recentItems = items.filter(
        (item) => new Date(item.watched_at).getTime() >= recentCutoff
      );
      return {
        label,
        event_count: items.length,
        unique_video_count: new Set(items.map((item) => item.video_id)).size,
        effective_watch_hours: round(watchSeconds / 3600, 2),
        recent_30d_event_count: recentItems.length,
        known_completion_count: items.filter(hasCompletion).length,
        completed_count: items.filter(
          (item) => hasCompletion(item) && item.completion_ratio >= 0.95
        ).length,
        ...(options.includeFollowed
          ? { followed: options.followedNames.has(label) }
          : {}),
        examples: evenlySample(items, MAX_EXAMPLES_PER_GROUP).map(exampleFor)
      };
    })
    .sort((left, right) =>
      right.effective_watch_hours - left.effective_watch_hours
      || right.event_count - left.event_count
      || left.label.localeCompare(right.label, "zh-CN")
    )
    .slice(0, MAX_GROUPS);
}

function durationDistribution(events) {
  const definitions = [
    ["unknown", null, null],
    ["under_5m", 0, 300],
    ["5_to_15m", 300, 900],
    ["15_to_30m", 900, 1800],
    ["30_to_60m", 1800, 3600],
    ["over_60m", 3600, Number.POSITIVE_INFINITY]
  ];
  return definitions.map(([bucket, minimum, maximum]) => {
    const rows = events.filter((item) => {
      if (bucket === "unknown") return !Number.isFinite(item.duration_seconds);
      return Number.isFinite(item.duration_seconds)
        && item.duration_seconds >= minimum
        && item.duration_seconds < maximum;
    });
    return {
      bucket,
      event_count: rows.length,
      effective_watch_hours: round(
        rows.reduce((sum, item) => sum + effectiveWatchSecondsFor(item), 0) / 3600,
        2
      )
    };
  });
}

function timeDistribution(events, timeZone, kind) {
  const counts = new Map();
  for (const item of events) {
    const date = new Date(item.watched_at);
    const label = kind === "month"
      ? formatMonth(date, timeZone)
      : daypartFor(date, timeZone);
    const current = counts.get(label) ?? { event_count: 0, watch_seconds: 0 };
    current.event_count += 1;
    current.watch_seconds += effectiveWatchSecondsFor(item);
    counts.set(label, current);
  }
  return [...counts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([label, item]) => ({
      label,
      event_count: item.event_count,
      effective_watch_hours: round(item.watch_seconds / 3600, 2)
    }));
}

function normalizeEvent(event) {
  const duration = finiteOrNull(event.duration_seconds);
  const watched = finiteOrNull(event.watched_duration_seconds);
  return {
    video_id: clean(event.video_id, 80),
    title: clean(event.title, 240),
    up_name: clean(event.up_name, 100),
    category: clean(event.category, 80),
    watched_at: toIso(event.watched_at),
    duration_seconds: duration,
    watched_duration_seconds: watched,
    completion_ratio: finiteOrNull(event.completion_ratio),
    is_liked: event.is_liked === true,
    is_favorite: event.is_favorite === true
  };
}

function normalizeFollows(input) {
  const rows = extractRows(input);
  const byName = new Map();
  for (const item of rows) {
    if (!item || typeof item !== "object") continue;
    const creatorName = clean(
      item.creator_name ?? item.name ?? item.up_name ?? item.owner?.name,
      100
    );
    if (!creatorName) continue;
    const followedAt = optionalIso(
      item.followed_at ?? item.followTime ?? item.observed_at
    );
    const next = {
      creator_name: creatorName,
      followed_at: followedAt,
      public_summary: clean(item.public_summary ?? item.sign ?? item.desc, 240)
    };
    const current = byName.get(creatorName);
    if (!current || (!current.followed_at && next.followed_at)) {
      byName.set(creatorName, next);
    }
  }
  return [...byName.values()].sort((left, right) =>
    left.creator_name.localeCompare(right.creator_name, "zh-CN")
  );
}

function normalizeFeedback(input) {
  return extractRows(input).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const action = clean(item.action, 40);
    if (!["like", "dislike", "skip", "later", "not_fit_scene", "played", "shown"].includes(action)) {
      return [];
    }
    return [{
      action,
      title: clean(item.title, 240),
      creator_name: clean(item.creator_name ?? item.up_name, 100),
      category: clean(item.category, 80),
      scene_id: clean(item.scene_id, 80),
      occurred_at: optionalIso(item.occurred_at)
    }];
  }).slice(0, 100);
}

function normalizeStatements(input, field) {
  const rows = Array.isArray(input) ? input : [];
  if (rows.length > 100) throw new TypeError(`${field} 最多 100 条`);
  return rows.map((item) => {
    if (typeof item === "string") return clean(item, 300);
    if (item && typeof item === "object") {
      return clean(item.statement ?? item.label ?? item.text, 300);
    }
    return "";
  }).filter(Boolean);
}

function coverageLimitations({ parsed, events, follows, metadataOnlyEvents = [] }) {
  const limitations = [];
  if (parsed.skipped > 0) limitations.push(`${parsed.skipped} 条观看记录无法解析`);
  if (events.length === 0) limitations.push("没有可用观看历史");
  if (follows.length === 0) limitations.push("没有可用关注关系");
  if (metadataOnlyEvents.length > 0) {
    limitations.push(
      `${metadataOnlyEvents.length} 条记录的观看进度不可解释，仅计入数据覆盖，不参与兴趣推断`
    );
  }
  if (events.filter(hasCompletion).length < events.length) {
    limitations.push("部分记录缺少可用完播比例");
  }
  return limitations;
}

function effectiveWatchSecondsFor(item) {
  if (!hasWatchSeconds(item)) return 0;
  return Number.isFinite(item.duration_seconds)
    ? Math.min(item.watched_duration_seconds, item.duration_seconds)
    : item.watched_duration_seconds;
}

function exampleFor(item) {
  return {
    title: item.title,
    creator_name: item.up_name,
    watched_at: item.watched_at,
    duration_seconds: item.duration_seconds,
    watched_duration_seconds: item.watched_duration_seconds,
    completion_ratio: item.completion_ratio
  };
}

function evenlySample(items, maximum) {
  if (items.length <= maximum) return items;
  if (maximum <= 1) return [items[0]];
  return Array.from({ length: maximum }, (_, index) =>
    items[Math.round((index * (items.length - 1)) / (maximum - 1))]
  );
}

function groupEvents(events, keyFor) {
  const groups = new Map();
  for (const item of events) {
    const key = keyFor(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

function formatMonth(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit"
  }).formatToParts(date);
  return `${parts.find((item) => item.type === "year").value}-${parts.find((item) => item.type === "month").value}`;
}

function daypartFor(date, timeZone) {
  const hour = Number(new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    hourCycle: "h23"
  }).format(date));
  if (hour < 6) return "00-05";
  if (hour < 12) return "06-11";
  if (hour < 18) return "12-17";
  return "18-23";
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : round((sorted[middle - 1] + sorted[middle]) / 2, 2);
}

function extractRows(value) {
  if (Array.isArray(value)) return value;
  for (const candidate of [value?.data, value?.list, value?.items]) {
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
}

function optionalIso(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    const milliseconds = Math.abs(value) < 10_000_000_000 ? value * 1000 : value;
    const date = new Date(milliseconds);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("需要有效时间");
  return date.toISOString();
}

function hasWatchSeconds(item) {
  return Number.isFinite(item.watched_duration_seconds);
}

function hasCompletion(item) {
  return Number.isFinite(item.completion_ratio);
}

function finiteOrNull(value) {
  const number = Number(value);
  return value !== null && value !== "" && Number.isFinite(number)
    ? number
    : null;
}

function clean(value, maximum) {
  return typeof value === "string" || typeof value === "number"
    ? String(value).trim().slice(0, maximum)
    : "";
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function digest(value) {
  return createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex");
}

function assertPlainObject(value, field) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${field} 必须是对象`);
  }
}
