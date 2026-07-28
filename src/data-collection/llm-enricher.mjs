import { buildVideoTaggingRequest } from "./llm-prompts.mjs";
import { estimateOpenAICost, OpenAIResponsesClient } from "./llm-client.mjs";
import { ORDINAL_LEVELS, TAG_CONFIDENCE_STATUSES, validateVideoItem } from "../recommendation-core/schema.mjs";
import { TAXONOMY_VERSION, validateTaxonomyTags } from "../recommendation-core/taxonomy.mjs";

const ENRICHER_VERSION = "1.0.0";
const PACES = new Set(["relaxed", "steady", "fast"]);
const CONFIDENCE_FIELDS = [
  "topics", "content_types", "creator_styles", "information_density", "listenability",
  "visual_dependency", "emotional_intensity", "pace", "suitable_scenes"
];
const TAXONOMY_ALIASES = Object.freeze({
  topics: Object.freeze({
    "军事": ["历史", "科技"],
    "心理": ["人文", "生活"]
  }),
  content_types: Object.freeze({}),
  creator_styles: Object.freeze({})
});

export const DEFAULT_ENRICHMENT_OPTIONS = Object.freeze({
  batchSize: 15,
  concurrency: 4,
  cacheTtlDays: 7,
  maxCalls: 30,
  maxTokens: 400_000,
  maxCostUsd: 2
});

export async function enrichVideos(videos, options = {}) {
  assertVideos(videos);
  const settings = { ...DEFAULT_ENRICHMENT_OPTIONS, ...options };
  assertSettings(settings);
  const now = toDate(options.now ?? new Date());
  const cache = buildCache(options.oldPool, now, settings.cacheTtlDays);
  const output = new Array(videos.length);
  const pending = [];
  const stats = createStats(videos.length);
  const allowedScenes = new Set((options.sceneCards ?? []).map((scene) => scene?.scene_id).filter(Boolean));

  videos.forEach((video, index) => {
    const cached = cache.get(video.video_id);
    if (cached && cached.title === video.title) {
      output[index] = reuseCachedTags(video, cached.video, now);
      stats.cacheHits += 1;
    } else {
      pending.push({ video, index });
    }
  });

  const client = options.client ?? new OpenAIResponsesClient(options.clientOptions);
  const enabled = options.enabled ?? isClientConfigured(client);
  if (!enabled || pending.length === 0) {
    for (const entry of pending) output[entry.index] = structuredClone(entry.video);
    stats.fallbacks += pending.length;
    stats.status = pending.length === 0 ? "cache_only" : "disabled_missing_api_key";
    return { videos: output, qualityReport: finalizeReport(stats, output, client, settings) };
  }

  const budget = new Budget(settings, client.model);
  const batches = chunk(pending, settings.batchSize);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(settings.concurrency, batches.length) }, async () => {
    while (cursor < batches.length) {
      const batch = batches[cursor];
      cursor += 1;
      const request = buildVideoTaggingRequest(batch.map((entry) => entry.video), options.sceneCards ?? []);
      const reservation = budget.claim(request);
      if (!reservation) {
        for (const entry of batch) output[entry.index] = structuredClone(entry.video);
        stats.fallbacks += batch.length;
        stats.budgetSkipped += batch.length;
        continue;
      }
      stats.apiCalls += 1;
      try {
        const response = await client.generateStructured(request);
        budget.settle(reservation, response.usage ?? {}, response.model ?? client.model);
        addUsage(stats, response.usage, response.model ?? client.model);
        const results = new Map((response.data?.results ?? []).map((result) => [result?.video_id, result]));
        for (const entry of batch) {
          try {
            const result = results.get(entry.video.video_id);
            if (!result) throw validationError("missing_result");
            output[entry.index] = applyLlmResult(entry.video, result, now, allowedScenes);
            stats.llmSuccess += 1;
          } catch (error) {
            output[entry.index] = structuredClone(entry.video);
            stats.fallbacks += 1;
            if (error?.code === "out_of_taxonomy") stats.outOfTaxonomy += 1;
            else stats.invalidOutputs += 1;
          }
        }
      } catch (error) {
        budget.release(reservation);
        stats.failedCalls += 1;
        stats.lastError = safeMessage(error);
        for (const entry of batch) {
          output[entry.index] = structuredClone(entry.video);
          stats.fallbacks += 1;
        }
      }
    }
  });
  await Promise.all(workers);

  stats.status = stats.fallbacks === 0 ? "success" : stats.llmSuccess > 0 || stats.cacheHits > 0 ? "partial_fallback" : "fallback_rule_v1";
  return { videos: output, qualityReport: finalizeReport(stats, output, client, settings, budget) };
}

export function applyLlmResult(video, result, now = new Date(), allowedScenes = new Set()) {
  const normalizedResult = normalizeTaxonomyAliases(result);
  const taxonomyErrors = validateTaxonomyTags(normalizedResult);
  if (taxonomyErrors.length > 0) throw validationError("out_of_taxonomy", taxonomyErrors[0]);
  for (const field of ["information_density", "listenability", "visual_dependency", "emotional_intensity"]) {
    if (!ORDINAL_LEVELS.includes(normalizedResult[field])) throw validationError("invalid_level", { field, value: normalizedResult[field] });
  }
  if (!PACES.has(normalizedResult.pace)) throw validationError("invalid_pace");
  const scenes = allowedScenes instanceof Set ? allowedScenes : new Set(allowedScenes);
  if (!Array.isArray(normalizedResult.suitable_scenes) || normalizedResult.suitable_scenes.some((scene) => !scenes.has(scene))) {
    throw validationError("invalid_scenes");
  }
  for (const field of CONFIDENCE_FIELDS) {
    if (!TAG_CONFIDENCE_STATUSES.includes(normalizedResult.field_confidence?.[field])) throw validationError("invalid_confidence", { field });
  }

  const fieldConfidence = {
    ...normalizedResult.field_confidence,
    duration_bucket: video.ai_tags.tagging_metadata?.field_confidence?.duration_bucket ?? "known"
  };
  const confidence = averageConfidence(fieldConfidence);
  const enriched = structuredClone(video);
  enriched.ai_tags = {
    taxonomy_version: TAXONOMY_VERSION,
    topics: unique(normalizedResult.topics).slice(0, 6),
    content_types: unique(normalizedResult.content_types).slice(0, 4),
    creator_styles: unique(normalizedResult.creator_styles).slice(0, 3),
    duration_bucket: video.ai_tags.duration_bucket,
    information_density: normalizedResult.information_density,
    listenability: normalizedResult.listenability,
    listenability_score: ordinalScore(normalizedResult.listenability),
    visual_dependency: normalizedResult.visual_dependency,
    emotional_intensity: normalizedResult.emotional_intensity,
    pace: normalizedResult.pace,
    suitable_scenes: unique(normalizedResult.suitable_scenes),
    tag_confidence: confidence,
    tagging_metadata: {
      source: "llm-v1",
      version: ENRICHER_VERSION,
      confidence,
      needs_llm_enrichment: false,
      enriched_at: toDate(now).toISOString(),
      reasoning: String(normalizedResult.reasoning ?? "").slice(0, 240),
      field_confidence: fieldConfidence
    }
  };
  preserveDeclaredAudioEvidence(enriched, video);
  enriched.summary = `${video.title}；LLM识别主题：${enriched.ai_tags.topics.slice(0, 3).join("、")}，形式：${enriched.ai_tags.content_types.slice(0, 2).join("、")}。`;
  const errors = validateVideoItem(enriched);
  if (errors.length > 0) throw validationError("schema_invalid", errors[0]);
  return enriched;
}

function preserveDeclaredAudioEvidence(enriched, ruleVideo) {
  const evidence = ruleVideo.ai_tags?.tagging_metadata?.critical_evidence;
  if (evidence?.policy !== "public-metadata-declared-audio-v1") return;
  enriched.ai_tags.listenability = ruleVideo.ai_tags.listenability;
  enriched.ai_tags.listenability_score = ruleVideo.ai_tags.listenability_score;
  enriched.ai_tags.visual_dependency = ruleVideo.ai_tags.visual_dependency;
  enriched.ai_tags.tagging_metadata.field_confidence.listenability = "known";
  enriched.ai_tags.tagging_metadata.field_confidence.visual_dependency = "known";
  enriched.ai_tags.tagging_metadata.critical_evidence = structuredClone(evidence);
}

export function normalizeTaxonomyAliases(result) {
  const normalized = structuredClone(result);
  for (const field of Object.keys(TAXONOMY_ALIASES)) {
    if (!Array.isArray(normalized?.[field])) continue;
    normalized[field] = unique(normalized[field].flatMap((value) => TAXONOMY_ALIASES[field][value] ?? [value]));
  }
  return normalized;
}

function buildCache(oldPool, now, ttlDays) {
  const cutoff = now.getTime() - ttlDays * 24 * 60 * 60 * 1000;
  const cache = new Map();
  for (const video of oldPool?.items ?? []) {
    if (video?.ai_tags?.tagging_metadata?.source !== "llm-v1") continue;
    const timestamp = new Date(video.ai_tags.tagging_metadata.enriched_at ?? video.last_collected_at ?? video.collected_at).getTime();
    if (!Number.isFinite(timestamp) || timestamp < cutoff) continue;
    if (validateVideoItem(video).length > 0) continue;
    cache.set(video.video_id, { title: video.title, video });
  }
  return cache;
}

function reuseCachedTags(video, cachedVideo, now) {
  const reused = structuredClone(video);
  reused.ai_tags = structuredClone(cachedVideo.ai_tags);
  reused.ai_tags.tagging_metadata.cache_reused_at = now.toISOString();
  reused.summary = cachedVideo.summary;
  return reused;
}

class Budget {
  constructor(settings, model) {
    this.settings = settings;
    this.model = model ?? "gpt-5.6-terra";
    this.calls = 0;
    this.actualTokens = 0;
    this.actualCost = 0;
    this.reservedTokens = 0;
    this.reservedCost = 0;
  }

  claim(request) {
    const estimatedInput = Math.ceil((request.instructions.length + request.input.length) / 4);
    const estimatedTokens = estimatedInput + request.maxOutputTokens;
    const estimatedCost = estimateOpenAICost({ input_tokens: estimatedInput, output_tokens: request.maxOutputTokens }, this.model);
    if (this.calls >= this.settings.maxCalls) return null;
    if (this.actualTokens + this.reservedTokens + estimatedTokens > this.settings.maxTokens) return null;
    if (this.actualCost + this.reservedCost + estimatedCost > this.settings.maxCostUsd) return null;
    this.calls += 1;
    this.reservedTokens += estimatedTokens;
    this.reservedCost += estimatedCost;
    return { estimatedTokens, estimatedCost };
  }

  settle(reservation, usage, model) {
    this.#unreserve(reservation);
    const totalTokens = Number(usage?.total_tokens) || (Number(usage?.input_tokens) || 0) + (Number(usage?.output_tokens) || 0);
    this.actualTokens += totalTokens;
    this.actualCost += estimateOpenAICost(usage, model ?? this.model);
  }

  release(reservation) {
    this.#unreserve(reservation);
  }

  #unreserve(reservation) {
    this.reservedTokens = Math.max(0, this.reservedTokens - reservation.estimatedTokens);
    this.reservedCost = Math.max(0, this.reservedCost - reservation.estimatedCost);
  }
}

function finalizeReport(stats, videos, client, settings, budget) {
  const totalTokens = stats.inputTokens + stats.outputTokens;
  const enriched = videos.filter((video) => video.ai_tags?.tagging_metadata?.source === "llm-v1");
  return {
    status: stats.status,
    model: client?.model ?? null,
    total_videos: stats.total,
    llm_success_count: stats.llmSuccess,
    llm_success_rate: ratio(stats.llmSuccess, stats.total),
    cache_hit_count: stats.cacheHits,
    cache_hit_rate: ratio(stats.cacheHits, stats.total),
    fallback_rule_v1_count: stats.fallbacks,
    budget_skipped_count: stats.budgetSkipped,
    api_call_count: stats.apiCalls,
    failed_call_count: stats.failedCalls,
    invalid_output_count: stats.invalidOutputs,
    out_of_taxonomy_count: stats.outOfTaxonomy,
    input_tokens: stats.inputTokens,
    cached_input_tokens: stats.cachedInputTokens,
    output_tokens: stats.outputTokens,
    average_tokens_per_call: stats.apiCalls ? Math.round(totalTokens / stats.apiCalls) : 0,
    estimated_cost_usd: round(stats.costUsd),
    budget: { max_calls: settings.maxCalls, max_tokens: settings.maxTokens, max_cost_usd: settings.maxCostUsd },
    budget_actual: budget ? { calls: budget.calls, tokens: budget.actualTokens, cost_usd: round(budget.actualCost) } : null,
    last_error: stats.lastError,
    samples: selectSamples(enriched, 3)
  };
}

function createStats(total) {
  return {
    total, status: "pending", llmSuccess: 0, cacheHits: 0, fallbacks: 0, budgetSkipped: 0,
    apiCalls: 0, failedCalls: 0, invalidOutputs: 0, outOfTaxonomy: 0,
    inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: 0, lastError: null
  };
}

function addUsage(stats, usage = {}, model) {
  stats.inputTokens += Number(usage.input_tokens) || 0;
  stats.cachedInputTokens += Number(usage.cached_input_tokens) || 0;
  stats.outputTokens += Number(usage.output_tokens) || 0;
  stats.costUsd += estimateOpenAICost(usage, model);
}

function selectSamples(videos, count) {
  return [...videos]
    .sort((left, right) => stableHash(left.video_id) - stableHash(right.video_id))
    .slice(0, count)
    .map((video) => ({
      video_id: video.video_id,
      title: video.title,
      topics: video.ai_tags.topics,
      content_types: video.ai_tags.content_types,
      reasoning: video.ai_tags.tagging_metadata.reasoning ?? ""
    }));
}

function stableHash(value) {
  let hash = 0;
  for (const character of String(value)) hash = ((hash * 31) + character.codePointAt(0)) >>> 0;
  return hash;
}

function isClientConfigured(client) {
  return typeof client?.generateStructured === "function"
    && (typeof client.isConfigured !== "function" || client.isConfigured());
}

function assertVideos(videos) {
  if (!Array.isArray(videos)) throw new TypeError("videos 必须是数组");
  for (const video of videos) {
    if (!video?.video_id || !video?.title || !video?.ai_tags) throw new TypeError("视频缺少 video_id、title 或 ai_tags");
  }
}

function assertSettings(settings) {
  for (const field of ["batchSize", "concurrency", "cacheTtlDays", "maxCalls", "maxTokens"]) {
    if (!Number.isInteger(settings[field]) || settings[field] <= 0) throw new TypeError(`${field} 必须是正整数`);
  }
  if (!Number.isFinite(settings.maxCostUsd) || settings.maxCostUsd <= 0) throw new TypeError("maxCostUsd 必须是正数");
  if (settings.batchSize > 20) throw new TypeError("batchSize 不能超过 20");
  if (settings.concurrency > 5) throw new TypeError("concurrency 不能超过 5");
}

function validationError(code, details) {
  const error = new Error(`LLM 标签无效：${code}`);
  error.code = code;
  error.details = details;
  return error;
}

function averageConfidence(fieldConfidence) {
  const scores = Object.values(fieldConfidence).map((value) => ({ known: 0.95, low_confidence: 0.62, unknown: 0.3 }[value] ?? 0.3));
  return round(scores.reduce((sum, value) => sum + value, 0) / scores.length);
}

function ordinalScore(value) {
  return { very_low: 0.1, low: 0.3, medium: 0.5, high: 0.75, very_high: 0.95 }[value] ?? 0.5;
}

function chunk(values, size) {
  const result = [];
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
  return result;
}

function unique(values) {
  return [...new Set(values)];
}

function ratio(value, total) {
  return total ? round(value / total) : 0;
}

function round(value) {
  return Math.round((Number(value) || 0) * 1_000_000) / 1_000_000;
}

function safeMessage(error) {
  return String(error?.message ?? error).slice(0, 240);
}

function toDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("now 不是有效时间");
  return date;
}
