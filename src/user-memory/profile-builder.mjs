import { createHash } from "node:crypto";
import { estimateOpenAICost, OpenAIResponsesClient } from "../data-collection/llm-client.mjs";
import { CONTENT_TYPES, CREATOR_STYLES, isTaxonomyValue, TOPICS } from "../recommendation-core/taxonomy.mjs";
import { emptyWeightGroups, migrateProfileToV3, PROFILE_SCHEMA_VERSION } from "./profile-schema.mjs";
import { normalizeFreeTagsBatch } from "./taxonomy-mapper.mjs";
import { buildTasteProfiles } from "./taste-profiles.mjs";
import { historyDecayFactor, isShortTermEvent, parseWatchHistory } from "./watch-history-parser.mjs";

export const DEFAULT_HISTORY_BATCH_SIZE = 15;
export const DEFAULT_PROFILE_COST_LIMIT_USD = 2;

export async function buildProfileFromSources(sources = {}, options = {}) {
  const now = new Date(options.now ?? new Date());
  if (Number.isNaN(now.getTime())) throw new TypeError("画像生成时间无效");
  const parsed = Array.isArray(sources.watchHistory) && sources.watchHistory.every((item) => item?.event_id)
    ? { events: sources.watchHistory, warnings: [], total: sources.watchHistory.length, parsed: sources.watchHistory.length, skipped: 0 }
    : parseWatchHistory(sources.watchHistory ?? [], { logger: options.logger });
  const evidence = [
    ...parsed.events,
    ...favoriteEvidence(sources.favorites, now),
    ...followEvidence(sources.follows, now)
  ];
  if (evidence.length === 0) throw new TypeError("观看历史、收藏和关注不能同时为空");

  const tagging = await tagEvidence(evidence, { ...options, now });
  const computedLongTerm = aggregateWeights(tagging.tagged, { now, shortTermOnly: false });
  const shortTerm = aggregateWeights(tagging.tagged, {
    now, shortTermOnly: true, shortTermWindowDays: options.shortTermWindowDays ?? 30
  });
  const existing = options.existingProfile
    ? migrateProfileToV3(options.existingProfile, { now })
    : createProfileBase(options.profileId ?? "profile_real_user", now);
  const longTerm = existing.profile_metadata.watch_history_count > 0
    ? stabilizeLongTermWeights(existing.long_term_weights, computedLongTerm, options.maximumLongTermDelta ?? 0.09)
    : computedLongTerm;
  const watchEvents = parsed.events;
  const profile = {
    ...existing,
    schema_version: PROFILE_SCHEMA_VERSION,
    profile_id: options.profileId ?? existing.profile_id ?? "profile_real_user",
    name: existing.name || "真实用户画像",
    description: "基于用户主动提供的观看历史、收藏和关注构建，并区分长期偏好与最近30天兴趣。",
    long_term_weights: longTerm,
    short_term_weights: shortTerm,
    consumption_preferences: deriveConsumptionPreferences(watchEvents, existing.consumption_preferences),
    creator_affinity: deriveCreatorAffinity(watchEvents),
    profile_metadata: {
      ...existing.profile_metadata,
      last_generated_at: now.toISOString(),
      data_sources: sourceNames(parsed.events, sources.favorites, sources.follows),
      watch_history_count: parsed.events.length,
      short_term_window_days: options.shortTermWindowDays ?? 30,
      generation_cost_usd: tagging.costUsd,
      generation_source: tagging.llmCalls > 0 ? (tagging.fallbackBatches > 0 ? "llm-with-fallback-v1" : "llm-v1") : "local-fallback-v1",
      generation_model: tagging.model,
      parser_skipped_count: parsed.skipped,
      tagged_event_count: tagging.tagged.length
    }
  };
  const migratedProfile = migrateProfileToV3(profile, { now });
  // 交叉口味画像：基于全部已打标事件构建，存为可选字段
  // （不参与 v3 schema 校验，向后兼容）
  migratedProfile.taste_profiles = buildTasteProfiles(tagging.tagged);

  return {
    profile: migratedProfile,
    report: {
      watchHistory: { total: parsed.total, parsed: parsed.parsed, skipped: parsed.skipped },
      evidenceCount: evidence.length,
      llmCalls: tagging.llmCalls,
      fallbackBatches: tagging.fallbackBatches,
      costUsd: tagging.costUsd,
      model: tagging.model,
      cacheHits: tagging.cacheHits,
      tasteProfileCount: migratedProfile.taste_profiles.length
    },
    cache: tagging.cache
  };
}

export function stabilizeLongTermWeights(previous, computed, maximumDelta = 0.09) {
  const result = emptyWeightGroups();
  const limit = Math.max(0, Math.min(1, Number(maximumDelta) || 0.09));
  for (const group of ["topics", "content_types", "creator_styles"]) {
    const keys = new Set([...Object.keys(previous?.[group] ?? {}), ...Object.keys(computed?.[group] ?? {})]);
    for (const key of keys) {
      const from = previous?.[group]?.[key] ?? 0;
      const target = computed?.[group]?.[key] ?? 0;
      const next = from + Math.max(-limit, Math.min(limit, target - from));
      if (next >= 0.01) result[group][key] = round(next);
    }
  }
  return result;
}

export async function tagEvidence(events, options = {}) {
  const client = options.client ?? new OpenAIResponsesClient(options.clientOptions);
  const batchSize = Math.min(15, Math.max(1, Number(options.batchSize) || DEFAULT_HISTORY_BATCH_SIZE));
  const costLimit = Math.max(0, Number(options.costLimitUsd ?? DEFAULT_PROFILE_COST_LIMIT_USD));
  const canUseLlm = options.useLlm !== false
    && client
    && typeof client.generateStructured === "function"
    && (typeof client.isConfigured !== "function" || client.isConfigured());
  const tagged = [];
  let costUsd = 0;
  let llmCalls = 0;
  let fallbackBatches = 0;
  let model = client?.model ?? null;
  let cacheHits = 0;
  const now = new Date(options.now ?? new Date());
  const cache = pruneCache(options.cache, now);

  for (let start = 0; start < events.length; start += batchSize) {
    const batch = events.slice(start, start + batchSize);
    const pending = [];
    for (const event of batch) {
      const cached = cache[cacheKey(event)];
      if (isFreshCacheEntry(cached, now)) {
        tagged.push({ event, tags: cached.tags });
        cacheHits += 1;
      } else pending.push(event);
    }
    if (pending.length === 0) continue;
    if (!canUseLlm || costUsd >= costLimit) {
      tagged.push(...pending.map((event) => ({ event, tags: localTags(event) })));
      fallbackBatches += 1;
      continue;
    }
    try {
      const request = historyTaggingRequest(pending);
      const projectedCost = estimateOpenAICost({
        input_tokens: request.input.length,
        output_tokens: request.maxOutputTokens
      }, model, options.pricing);
      if (costUsd + projectedCost > costLimit) {
        tagged.push(...pending.map((event) => ({ event, tags: localTags(event) })));
        fallbackBatches += 1;
        continue;
      }
      const response = await client.generateStructured(request);
      const byId = validateTaggingResults(response.data?.results, pending);
      let normalizationFellBack = false;
      const normalizedByEventId = await normalizeFreeTagsBatch(byId, {
        client: options.embeddingClient,
        taxonomyEmbeddings: options.taxonomyEmbeddings,
        threshold: options.normalizationThreshold ?? 0.4,
        logger: options.logger,
        onFallback: () => { normalizationFellBack = true; }
      });
      for (const event of pending) {
        const llmTags = normalizedByEventId.get(event.event_id);
        const tags = llmTags ?? localTags(event);
        tagged.push({ event, tags });
        if (llmTags) cache[cacheKey(event)] = { cached_at: now.toISOString(), tags };
      }
      llmCalls += 1;
      if (normalizationFellBack) fallbackBatches += 1;
      model = response.model ?? model;
      costUsd = round(costUsd + estimateOpenAICost(response.usage, model, options.pricing));
    } catch (error) {
      options.logger?.(`画像标签批次 ${Math.floor(start / batchSize) + 1} 调用失败，已本地降级：${safeMessage(error)}`);
      tagged.push(...pending.map((event) => ({ event, tags: localTags(event) })));
      fallbackBatches += 1;
    }
  }
  tagged.sort((left, right) => events.indexOf(left.event) - events.indexOf(right.event));
  return { tagged, costUsd, llmCalls, fallbackBatches, model, cache, cacheHits };
}

export function aggregateWeights(tagged, options = {}) {
  const now = options.now ?? new Date();
  const shortTermOnly = options.shortTermOnly === true;
  const windowDays = options.shortTermWindowDays ?? 30;
  const scores = emptyWeightGroups();
  for (const item of tagged) {
    if (shortTermOnly && !isShortTermEvent(item.event, now, windowDays)) continue;
    const timeWeight = shortTermOnly || item.event.source !== "watch_history" ? 1 : historyDecayFactor(item.event.watched_at, now);
    const weight = timeWeight * engagementWeight(item.event);
    for (const group of ["topics", "content_types", "creator_styles"]) {
      for (const key of item.tags[group] ?? []) scores[group][key] = (scores[group][key] ?? 0) + weight;
    }
  }
  for (const group of ["topics", "content_types", "creator_styles"]) scores[group] = normalizeScores(scores[group]);
  return scores;
}

function historyTaggingRequest(events) {
  return {
    name: "bilibili_watch_history_tags",
    instructions: [
      "你是个人内容策展系统的观看历史分类器。只能根据给定的公开视频标题、UP主、分区和观看完成度分类。",
      "不要推断身份、政治倾向、健康、财务等敏感属性。证据不足时使用宽泛但合法的标签。",
      "topics：描述视频的内容主题，1-4 个短语，每个不超过 10 字，如：历史人文、日常 Vlog、编程技术。",
      "content_types：描述视频的呈现形式，1-3 个短语，如：教程、播客、Vlog、解说、实况、杂谈。",
      "creator_styles：描述创作者的表达风格，1-2 个短语，如：幽默吐槽、严谨理性、平实日常。",
      "优先用简洁的中文短语，证据不足时使用宽泛标签。"
    ].join("\n"),
    input: JSON.stringify(events.map(publicEvidence)),
    schema: historyTaggingSchema(events.length),
    maxOutputTokens: Math.max(1000, events.length * 140)
  };
}

function historyTaggingSchema(maxItems) {
  return {
    type: "object", additionalProperties: false,
    properties: {
      results: {
        type: "array", minItems: 1, maxItems,
        items: {
          type: "object", additionalProperties: false,
          properties: {
            event_id: { type: "string" },
            topics: {
              type: "array", minItems: 1, maxItems: 4, uniqueItems: true,
              items: { type: "string", minLength: 1, maxLength: 20 }
            },
            content_types: {
              type: "array", minItems: 1, maxItems: 3, uniqueItems: true,
              items: { type: "string", minLength: 1, maxLength: 20 }
            },
            creator_styles: {
              type: "array", minItems: 1, maxItems: 2, uniqueItems: true,
              items: { type: "string", minLength: 1, maxLength: 20 }
            }
          },
          required: ["event_id", "topics", "content_types", "creator_styles"]
        }
      }
    },
    required: ["results"]
  };
}

function validateTaggingResults(results, batch) {
  if (!Array.isArray(results)) throw new TypeError("LLM 画像标签缺少 results");
  const allowedIds = new Set(batch.map((event) => event.event_id));
  const output = new Map();
  for (const item of results) {
    if (!allowedIds.has(item?.event_id) || output.has(item.event_id)) continue;
    const tags = {};
    for (const group of ["topics", "content_types", "creator_styles"]) {
      if (!Array.isArray(item[group]) || item[group].length === 0) throw new TypeError(`LLM 返回的 ${group} 无效`);
      tags[group] = [...new Set(item[group]
        .filter((value) => typeof value === "string" && value.trim().length > 0)
        .map((value) => value.trim().slice(0, 20)))];
      if (tags[group].length === 0) throw new TypeError(`LLM 返回的 ${group} 无效`);
    }
    output.set(item.event_id, tags);
  }
  return output;
}

export function localTags(event) {
  const text = `${event.title ?? ""} ${event.category ?? ""} ${event.up_name ?? ""}`;
  const topics = matchRules(text, TOPIC_RULES);
  const contentTypes = matchRules(text, CONTENT_RULES);
  const creatorStyles = matchRules(text, STYLE_RULES);
  return {
    topics: topics.length ? topics.slice(0, 4) : [fallbackTopic(event.category)],
    content_types: contentTypes.length ? contentTypes.slice(0, 3) : ["内容分享"],
    creator_styles: creatorStyles.length ? creatorStyles.slice(0, 2) : ["平实叙述"]
  };
}

const TOPIC_RULES = [
  ["AI", /\bAI\b|AIGC|大模型|ChatGPT|Agent/i], ["科技", /科技|芯片|电脑|手机|数码|软件|编程|代码/i],
  ["工作流", /工作流|效率|自动化|生产力/i], ["历史", /历史|古代|朝代|战争|考古/i], ["人文", /人文|哲学|文学|心理/i],
  ["财经", /财经|股票|投资|金融|基金/i], ["宏观经济", /宏观|经济|通胀|利率/i], ["商业", /商业|公司|创业|品牌/i],
  ["影视", /电影|影视|剧集|导演|演员/i], ["游戏", /游戏|电竞|主机|手游/i], ["音乐", /音乐|歌曲|演奏|翻唱|乐队/i],
  ["美食", /美食|探店|烹饪|料理/i], ["旅行", /旅行|城市|自驾|景点/i], ["读书", /读书|书评|阅读/i],
  ["知识科普", /科普|原理|为什么|知识/i], ["生活", /生活|日常|家居/i], ["搞笑", /搞笑|沙雕|吐槽/i],
  ["动画", /动画|动漫|番剧/i], ["白噪音", /白噪音|雨声|助眠/i], ["环境音", /环境音|自然声|ASMR/i]
];
const CONTENT_RULES = [
  ["教程", /教程|入门|指南|怎么|操作|安装/i], ["深度分析", /深度|分析|评测|复盘/i], ["知识讲解", /科普|原理|为什么|解读/i],
  ["故事叙述", /故事|人物|传奇|历史/i], ["影视解说", /电影|影视|剧集.*解说/i], ["游戏实况", /游戏|实况|攻略/i],
  ["音乐表演", /音乐|演奏|翻唱|现场/i], ["旅行记录", /旅行|自驾|城市漫游/i], ["读书分享", /读书|书评/i],
  ["资讯解读", /新闻|资讯|热点|周报/i], ["人声杂谈", /杂谈|聊天|闲聊/i], ["播客", /播客|podcast/i], ["环境音", /白噪音|雨声|环境音|ASMR/i]
];
const STYLE_RULES = [
  ["严谨理性", /教程|分析|评测|科普|原理/i], ["数据驱动", /数据|统计|实验|测评/i], ["叙事沉浸", /故事|历史|纪录片/i],
  ["幽默吐槽", /搞笑|吐槽|沙雕/i], ["温和陪伴", /治愈|助眠|白噪音|ASMR/i], ["松弛闲聊", /杂谈|闲聊|聊天/i], ["视觉表达", /摄影|电影|动画|混剪/i]
];

function matchRules(text, rules) {
  return rules.filter(([, pattern]) => pattern.test(text)).map(([value]) => value);
}

function fallbackTopic(category) {
  const exact = TOPICS.find((topic) => String(category ?? "").includes(topic));
  return exact ?? "兴趣探索";
}

function publicEvidence(event) {
  return {
    event_id: event.event_id,
    title: event.title,
    up_name: event.up_name,
    category: event.category,
    duration_seconds: event.duration_seconds,
    completion_ratio: event.completion_ratio,
    is_favorite: event.is_favorite,
    source: event.source
  };
}

function favoriteEvidence(values, now) {
  if (!Array.isArray(values)) return [];
  return values.map((item, index) => ({
    event_id: `favorite_${index}`, video_id: `favorite_${index}`, title: clean(item?.title, 240),
    up_name: clean(item?.up_name, 100), category: clean(item?.category, 80), watched_at: now.toISOString(),
    duration_seconds: null, watched_duration_seconds: null, completion_ratio: 1, is_liked: null, is_favorite: true, source: "favorites"
  })).filter((event) => event.title);
}

function followEvidence(values, now) {
  if (!Array.isArray(values)) return [];
  return values.flatMap((item, index) => {
    const titles = Array.isArray(item?.video_titles) && item.video_titles.length ? item.video_titles.slice(0, 20) : [item?.name];
    return titles.map((title, titleIndex) => ({
      event_id: `follow_${index}_${titleIndex}`, video_id: `follow_${index}_${titleIndex}`, title: clean(title, 240),
      up_name: clean(item?.name, 100), category: "", watched_at: now.toISOString(), duration_seconds: null,
      watched_duration_seconds: null, completion_ratio: null, is_liked: null, is_favorite: null, source: "follows"
    }));
  }).filter((event) => event.title || event.up_name);
}

function engagementWeight(event) {
  if (event.source === "favorites") return 1.25;
  if (event.source === "follows") return 0.7;
  const completion = event.completion_ratio === null ? 0.5 : event.completion_ratio;
  return 0.25 + completion * 0.75 + (event.is_favorite ? 0.25 : 0) + (event.is_liked ? 0.15 : 0);
}

function normalizeScores(scores) {
  const maximum = Math.max(0, ...Object.values(scores));
  if (maximum === 0) return {};
  return Object.fromEntries(Object.entries(scores)
    .map(([key, value]) => [key, round(Math.min(1, value / maximum))])
    .filter(([, value]) => value >= 0.05)
    .sort((left, right) => right[1] - left[1]));
}

function deriveConsumptionPreferences(events, existing = {}) {
  const minutes = events.map((event) => (event.watched_duration_seconds ?? event.duration_seconds ?? 0) / 60).filter((value) => value > 0).sort((a, b) => a - b);
  const fallback = existing?.duration_minutes ?? { min: 8, max: 90 };
  return {
    ...existing,
    duration_minutes: minutes.length ? { min: round(percentile(minutes, 0.2)), max: round(percentile(minutes, 0.8)) } : fallback,
    information_density: existing?.information_density ?? "medium",
    minimum_listenability: existing?.minimum_listenability ?? "low",
    maximum_visual_dependency: existing?.maximum_visual_dependency ?? "very_high",
    maximum_emotional_intensity: existing?.maximum_emotional_intensity ?? "high",
    pace: existing?.pace ?? ["relaxed", "steady", "fast"]
  };
}

function deriveCreatorAffinity(events) {
  const counts = {};
  for (const event of events) if (event.up_name) counts[event.up_name] = (counts[event.up_name] ?? 0) + engagementWeight(event);
  const maximum = Math.max(0, ...Object.values(counts));
  if (!maximum) return {};
  return Object.fromEntries(Object.entries(counts).map(([name, count]) => [name, round(count / maximum)]).filter(([, score]) => score >= 0.2).sort((a, b) => b[1] - a[1]).slice(0, 50));
}

function sourceNames(watchHistory, favorites, follows) {
  return [watchHistory.length && "watch_history", Array.isArray(favorites) && favorites.length && "favorites", Array.isArray(follows) && follows.length && "follows"].filter(Boolean);
}

function createProfileBase(profileId, now) {
  return migrateProfileToV3({
    schema_version: "2.0", profile_id: profileId, name: "真实用户画像", description: "等待生成。",
    interest_weights: emptyWeightGroups(),
    consumption_preferences: { duration_minutes: { min: 8, max: 90 }, information_density: "medium", minimum_listenability: "low", maximum_visual_dependency: "very_high", maximum_emotional_intensity: "high", pace: ["relaxed", "steady", "fast"] },
    creator_affinity: {}, avoidance: { topics: [], content_types: [], creator_styles: [], blocked_creators: [] }, exploration: { novelty_strength: 0.3, unfamiliar_creator_bonus: 0.05 }
  }, { now });
}

function percentile(values, fraction) {
  return values[Math.min(values.length - 1, Math.max(0, Math.floor((values.length - 1) * fraction)))];
}

function clean(value, maximum) {
  return typeof value === "string" ? value.trim().slice(0, maximum) : "";
}

function round(value) {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function safeMessage(error) {
  return String(error?.message ?? error).slice(0, 200);
}

function cacheKey(event) {
  const signature = `${event.title ?? ""}|${event.up_name ?? ""}|${event.category ?? ""}`;
  return createHash("sha256").update(signature).digest("hex");
}

function pruneCache(value, now) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => isFreshCacheEntry(entry, now)));
}

function isFreshCacheEntry(entry, now) {
  const cachedAt = new Date(entry?.cached_at).getTime();
  if (!Number.isFinite(cachedAt) || now.getTime() - cachedAt > 7 * 86_400_000 || now.getTime() < cachedAt) return false;
  return ["topics", "content_types", "creator_styles"].every((group) =>
    Array.isArray(entry?.tags?.[group]) && entry.tags[group].every((key) => isTaxonomyValue(group, key))
  );
}
