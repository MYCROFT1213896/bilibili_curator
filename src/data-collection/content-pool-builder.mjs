import { BilibiliApiClient } from "./bilibili-api-client.mjs";
import { planForProfilesAndScenes } from "./profile-based-planner.mjs";
import { isAdvertisement, tagVideo } from "./rule-based-tagger.mjs";
import { enrichVideos } from "./llm-enricher.mjs";
import { applyMultiScenePreFilter } from "./multi-scene-pre-filter.mjs";
import { applySceneAwareFilter } from "./scene-aware-filter.mjs";
import { validateVideoItem } from "../recommendation-core/schema.mjs";

export const DEFAULT_POOL_OPTIONS = Object.freeze({
  popularTarget: 100,
  categoryTarget: 200,
  minimumItems: 300,
  maximumItems: 350,
  retentionDays: 7,
  enableFunnelFilter: true,
  funnelLayer1MinOutput: 100,
  funnelSceneFitThreshold: 0.4,
  funnelMinCandidatesPerScene: 6
});

export class ContentPoolBuildError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "ContentPoolBuildError";
    this.details = details;
  }
}

export async function buildIntelligentPool(userProfiles, options = {}) {
  if (!Array.isArray(userProfiles) || userProfiles.length === 0) throw new TypeError("至少需要一份用户画像");
  const settings = { ...DEFAULT_POOL_OPTIONS, ...options };
  assertSettings(settings);
  const client = options.client ?? new BilibiliApiClient();
  const now = toDate(options.now ?? new Date());
  const warnings = [];
  const failedCategories = [];
  const log = (message) => {
    warnings.push(message);
    options.logger?.(message);
  };

  const popularRaw = await collectPopular(client, settings.popularTarget, log);
  const popularFailed = popularRaw.length === 0;
  const categoryQuota = popularFailed ? settings.minimumItems : settings.categoryTarget;
  if (popularFailed) log(`热门 API 无可用结果，分区采集配额提升到 ${categoryQuota}`);

  const { plans, mergedPlan, demandSources } = planForProfilesAndScenes(
    userProfiles,
    options.sceneCards ?? [],
    categoryQuota
  );
  const categoryRaw = [];
  const successfulCategories = [];
  for (const category of mergedPlan.categories.filter((item) => item.quota > 0)) {
    try {
      const videos = (await client.fetchCategoryVideos(category.api_tid ?? category.tid, category.quota, 1))
        .map((video) => ({ ...video, collection_tid: category.tid }));
      if (videos.length === 0) throw new Error("接口返回空列表");
      categoryRaw.push(...videos);
      successfulCategories.push(category);
    } catch (error) {
      failedCategories.push({ tid: category.tid, name: category.name, quota: category.quota, reason: safeError(error) });
      log(`分区 ${category.name}(${category.tid}) 采集失败：${safeError(error)}`);
    }
  }

  const newItems = tagAndValidate([...popularRaw, ...categoryRaw], now, log);
  let mergedItems = mergeWithOldPool(newItems, options.oldPool, settings.retentionDays, now);

  if (mergedItems.length < settings.minimumItems && successfulCategories.length > 0) {
    const missing = settings.minimumItems - mergedItems.length;
    log(`去重后缺少 ${missing} 条，启动相似高权重分区补偿`);
    const compensationRaw = await collectCompensation(client, successfulCategories, missing + 10, log);
    const compensation = tagAndValidate(compensationRaw, now, log);
    mergedItems = mergeWithOldPool([...newItems, ...compensation], options.oldPool, settings.retentionDays, now);
  }

  if (newItems.length === 0) {
    throw new ContentPoolBuildError("公开 API 未采集到任何有效新视频，保留旧内容池", {
      warnings, failedCategories, oldPoolCount: options.oldPool?.items?.length ?? 0
    });
  }
  if (mergedItems.length < settings.minimumItems) {
    throw new ContentPoolBuildError(`有效内容仅 ${mergedItems.length} 条，低于发布门槛 ${settings.minimumItems}，保留旧内容池`, {
      warnings, failedCategories, newItemCount: newItems.length, mergedItemCount: mergedItems.length
    });
  }

  const sceneCards = options.sceneCards ?? [];
  const baselineRuleItems = selectCapacity(mergedItems, settings.maximumItems, settings.popularTarget);
  let layer1Items = mergedItems;
  let layer1Stats = disabledLayerStats(mergedItems.length, "no_scene_configs");
  if (settings.enableFunnelFilter && sceneCards.length > 0) {
    try {
      const layer1 = applyMultiScenePreFilter(mergedItems, sceneCards);
      layer1Stats = layer1.stats;
      if (layer1.accepted.length < settings.funnelLayer1MinOutput) {
        layer1Stats = { ...layer1Stats, bypassed: true, bypass_reason: "minimum_output_protection" };
        log(`第一层仅剩 ${layer1.accepted.length} 条，低于保护阈值 ${settings.funnelLayer1MinOutput}，已跳过预过滤`);
      } else {
        layer1Items = layer1.accepted;
        layer1Stats = { ...layer1Stats, bypassed: false, bypass_reason: null };
      }
    } catch (error) {
      layer1Stats = disabledLayerStats(mergedItems.length, "filter_error");
      log(`第一层预过滤失败，已降级使用全量候选：${safeError(error)}`);
    }
  } else if (!settings.enableFunnelFilter) {
    layer1Stats = disabledLayerStats(mergedItems.length, "disabled");
  }

  const selectedRuleItems = selectCapacity(layer1Items, settings.maximumItems, settings.popularTarget);
  const enrichment = await enrichVideos(selectedRuleItems, {
    client: options.llmClient,
    clientOptions: options.llmClientOptions,
    enabled: options.enableLlm,
    oldPool: options.oldPool,
    sceneCards,
    now,
    ...(options.enrichmentOptions ?? {})
  });
  const enrichedItems = enrichment.videos;
  let selected = enrichedItems;
  let candidatesByScene = new Map();
  let rejectedByScene = new Map();
  let layer3Stats = { input_count: enrichedItems.length, by_scene: {}, bypassed: true, bypass_reason: "no_scene_configs" };
  if (settings.enableFunnelFilter && sceneCards.length > 0) {
    try {
      const layer3 = applySceneAwareFilter(enrichedItems, sceneCards, {
        sceneFitThreshold: settings.funnelSceneFitThreshold,
        minimumCandidates: settings.funnelMinCandidatesPerScene
      });
      candidatesByScene = layer3.candidatesByScene;
      rejectedByScene = layer3.rejectedByScene;
      layer3Stats = { ...layer3.stats, bypassed: false, bypass_reason: null };
      for (const warning of layer3.warnings) log(warning);
      selected = unionSceneCandidates(candidatesByScene);
    } catch (error) {
      candidatesByScene = new Map(sceneCards.map((scene) => [scene.scene_id, enrichedItems]));
      layer3Stats = { input_count: enrichedItems.length, by_scene: {}, bypassed: true, bypass_reason: "filter_error" };
      log(`第三层场景化过滤失败，已降级为各场景使用全量候选：${safeError(error)}`);
    }
  } else if (!settings.enableFunnelFilter) {
    layer3Stats = { input_count: enrichedItems.length, by_scene: {}, bypassed: true, bypass_reason: "disabled" };
  }
  const costReduction = ratio(baselineRuleItems.length - selectedRuleItems.length, baselineRuleItems.length);
  const funnelStats = {
    enabled: settings.enableFunnelFilter,
    baseline_llm_input: baselineRuleItems.length,
    layer1_input: layer1Stats.input_count,
    layer1_output: layer1Stats.output_count,
    layer1_rejection_rate: layer1Stats.rejection_rate,
    layer1_bypassed: layer1Stats.bypassed ?? false,
    layer1: layer1Stats,
    layer3_input: enrichedItems.length,
    layer3_output_by_scene: Object.fromEntries([...candidatesByScene].map(([sceneId, videos]) => [sceneId, videos.length])),
    layer3: layer3Stats,
    cost_reduction: costReduction
  };
  if (settings.enableFunnelFilter && sceneCards.length > 0 && costReduction < 0.25) {
    log(`漏斗预计成本节省率 ${(costReduction * 100).toFixed(1)}%，低于目标 25%`);
  }
  const collectedNewCount = selected.filter((video) => video.last_collected_at === now.toISOString()).length;
  const validationErrors = selected
    .map((video) => ({ video_id: video.video_id, errors: validateVideoItem(video) }))
    .filter((entry) => entry.errors.length > 0);
  if (validationErrors.length > 0) {
    throw new ContentPoolBuildError("构建后的内容池未通过 schema 4.0 校验", {
      validationErrors: validationErrors.slice(0, 10), warnings, failedCategories
    });
  }

  const generatedAt = now.toISOString();
  const popularCount = selected.filter(isPopularItem).length;
  const pool = {
    schema_version: "4.0",
    pool_id: `bilibili_daily_${generatedAt.slice(0, 10)}`,
    name: `B站真实内容池 ${generatedAt.slice(0, 10)}`,
    generated_at: generatedAt,
    taxonomy_version: "4.0",
    item_count: selected.length,
    collection_summary: {
      strategy: "popular-plus-dynamic-profile-scene-demand-v3",
      profile_ids: userProfiles.map((profile) => profile.profile_id),
      scene_ids: sceneCards.map((scene) => scene.scene_id),
      demand_sources: demandSources,
      popular_count: popularCount,
      category_count: selected.length - popularCount,
      popular_ratio: round(selected.length ? popularCount / selected.length : 0),
      newly_collected_count: collectedNewCount,
      retained_count: Math.max(0, selected.length - collectedNewCount),
      failed_categories: failedCategories,
      tagging_quality: enrichment.qualityReport,
      funnel_stats: funnelStats,
      plan: mergedPlan.categories.filter((category) => category.quota > 0)
        .map(({ tid, api_tid, name, quota, weight }) => ({ tid, api_tid, name, quota, weight }))
    },
    items: selected
  };
  return { pool, candidatesByScene, rejectedByScene, funnelStats, warnings, plans, mergedPlan };
}

export function deduplicateVideos(videos) {
  const byId = new Map();
  for (const video of videos ?? []) {
    if (!video?.video_id) continue;
    const existing = byId.get(video.video_id);
    if (!existing) {
      byId.set(video.video_id, structuredClone(video));
      continue;
    }
    const preferred = preferVideo(existing, video);
    preferred.collection_sources = [...new Set([
      ...(existing.collection_sources ?? []),
      ...(video.collection_sources ?? [])
    ])];
    preferred.first_collected_at = earliest(existing.first_collected_at, video.first_collected_at);
    preferred.last_collected_at = latest(existing.last_collected_at, video.last_collected_at);
    preferred.collected_at = preferred.last_collected_at;
    if (preferred.collection_sources.includes("popular")) preferred.source = "bilibili_popular";
    byId.set(video.video_id, preferred);
  }
  return [...byId.values()];
}

export function mergeWithOldPool(newVideos, oldPool, retentionDays = 7, now = new Date()) {
  const cutoff = toDate(now).getTime() - retentionDays * 24 * 60 * 60 * 1000;
  const retained = (oldPool?.items ?? []).filter((video) => {
    if (video?.origin !== "bilibili" || video.availability !== "available") return false;
    const timestamp = new Date(video.last_collected_at ?? video.collected_at ?? video.published_at).getTime();
    return Number.isFinite(timestamp) && timestamp >= cutoff && validateVideoItem(video).length === 0;
  });
  return deduplicateVideos([...newVideos, ...retained]);
}

export function filterRawVideo(rawVideo) {
  if (!rawVideo || typeof rawVideo !== "object") return { accepted: false, reason: "empty" };
  if (!/^BV[0-9A-Za-z]{10}$/.test(rawVideo.bvid ?? "")) return { accepted: false, reason: "invalid_bvid" };
  if (typeof rawVideo.title !== "string" || !rawVideo.title.trim()) return { accepted: false, reason: "missing_title" };
  if (typeof rawVideo.owner?.name !== "string" || !rawVideo.owner.name.trim()) return { accepted: false, reason: "missing_owner" };
  if (!Number.isFinite(rawVideo.duration) || rawVideo.duration < 30) return { accepted: false, reason: "too_short" };
  if (isAdvertisement(rawVideo)) return { accepted: false, reason: "advertisement" };
  return { accepted: true, reason: null };
}

async function collectPopular(client, target, log) {
  const videos = [];
  const pageSize = Math.min(50, target);
  const pages = Math.ceil(target / pageSize);
  for (let page = 1; page <= pages; page += 1) {
    const remaining = target - videos.length;
    try {
      videos.push(...await client.fetchPopularVideos(Math.min(pageSize, remaining), page));
    } catch (error) {
      log(`热门第 ${page} 页采集失败：${safeError(error)}`);
    }
  }
  return videos.slice(0, target);
}

async function collectCompensation(client, successfulCategories, target, log) {
  const videos = [];
  for (const category of successfulCategories) {
    try {
      // newlist 当前会忽略 pn，因此通过放大同一分区的 ps 获取原配额之后的额外条目。
      // 后续仍会按 BVID 去重，原配额内的重复项不会进入内容池。
      videos.push(...(await client.fetchCategoryVideos(category.api_tid ?? category.tid, 50, 1))
        .map((video) => ({ ...video, collection_tid: category.tid })));
    } catch (error) {
      log(`补偿分区 ${category.name}(${category.tid}) 失败：${safeError(error)}`);
    }
  }
  return videos;
}

function tagAndValidate(rawVideos, now, log) {
  const items = [];
  const rejected = {};
  for (const rawVideo of rawVideos) {
    const filter = filterRawVideo(rawVideo);
    if (!filter.accepted) {
      rejected[filter.reason] = (rejected[filter.reason] ?? 0) + 1;
      continue;
    }
    try {
      const item = tagVideo(rawVideo, { now });
      const errors = validateVideoItem(item);
      if (errors.length === 0) items.push(item);
      else rejected.schema = (rejected.schema ?? 0) + 1;
    } catch {
      rejected.tagging = (rejected.tagging ?? 0) + 1;
    }
  }
  if (Object.keys(rejected).length > 0) log(`已过滤无效采集项：${JSON.stringify(rejected)}`);
  return deduplicateVideos(items);
}

function selectCapacity(items, maximumItems, popularTarget) {
  const sorted = [...items].sort(compareFreshQuality);
  const popular = sorted.filter(isPopularItem).slice(0, popularTarget);
  const popularIds = new Set(popular.map((video) => video.video_id));
  const others = sorted.filter((video) => !popularIds.has(video.video_id));
  return [...popular, ...others.slice(0, Math.max(0, maximumItems - popular.length))];
}

function compareFreshQuality(left, right) {
  const freshness = new Date(right.last_collected_at).getTime() - new Date(left.last_collected_at).getTime();
  if (freshness !== 0) return freshness;
  return (right.quality_score ?? 0) - (left.quality_score ?? 0);
}

function preferVideo(left, right) {
  if (isPopularItem(right) && !isPopularItem(left)) return structuredClone(right);
  if (isPopularItem(left) && !isPopularItem(right)) return structuredClone(left);
  return compareFreshQuality(left, right) <= 0 ? structuredClone(left) : structuredClone(right);
}

function isPopularItem(video) {
  return video.source === "bilibili_popular" || video.collection_sources?.includes("popular");
}

function earliest(left, right) {
  return new Date(left).getTime() <= new Date(right).getTime() ? left : right;
}

function latest(left, right) {
  return new Date(left).getTime() >= new Date(right).getTime() ? left : right;
}

function safeError(error) {
  return String(error?.message ?? error).slice(0, 240);
}

function assertSettings(settings) {
  for (const field of ["popularTarget", "categoryTarget", "minimumItems", "maximumItems", "retentionDays"]) {
    if (!Number.isInteger(settings[field]) || settings[field] < 0) throw new TypeError(`${field} 必须是非负整数`);
  }
  if (settings.minimumItems > settings.maximumItems) throw new TypeError("minimumItems 不能大于 maximumItems");
  if (typeof settings.enableFunnelFilter !== "boolean") throw new TypeError("enableFunnelFilter 必须是布尔值");
  for (const field of ["funnelLayer1MinOutput", "funnelMinCandidatesPerScene"]) {
    if (!Number.isInteger(settings[field]) || settings[field] < 0) throw new TypeError(`${field} 必须是非负整数`);
  }
  if (!Number.isFinite(settings.funnelSceneFitThreshold) || settings.funnelSceneFitThreshold < 0 || settings.funnelSceneFitThreshold > 1) {
    throw new TypeError("funnelSceneFitThreshold 必须在 0 到 1 之间");
  }
}

function toDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("now 不是有效时间");
  return date;
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}

function ratio(numerator, denominator) {
  return denominator === 0 ? 0 : round(numerator / denominator);
}

function disabledLayerStats(count, reason) {
  return {
    input_count: count,
    output_count: count,
    rejected_count: 0,
    rejection_rate: 0,
    rejected_reasons: {},
    bypassed: true,
    bypass_reason: reason
  };
}

function unionSceneCandidates(candidatesByScene) {
  const byId = new Map();
  for (const videos of candidatesByScene.values()) {
    for (const video of videos) if (!byId.has(video.video_id)) byId.set(video.video_id, video);
  }
  return [...byId.values()];
}
