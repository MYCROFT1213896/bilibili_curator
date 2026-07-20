#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadOpenAIEnv } from "../src/config/openai-env.mjs";
import { enrichVideos } from "../src/data-collection/llm-enricher.mjs";
import { tagVideo } from "../src/data-collection/rule-based-tagger.mjs";
import { ORDINAL_LEVELS } from "../src/recommendation-core/schema.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const defaultRootDir = resolve(dirname(scriptPath), "..");
const ARRAY_FIELDS = ["topics", "content_types", "creator_styles", "suitable_scenes"];
const ORDINAL_FIELDS = ["information_density", "listenability", "visual_dependency", "emotional_intensity"];

export function evaluateTaggingPredictions(goldenSet, predictions) {
  if (!Array.isArray(goldenSet?.items) || goldenSet.items.length === 0) throw new TypeError("黄金集为空");
  const weights = goldenSet.annotation_policy?.field_weights ?? {};
  const predictionMap = predictions instanceof Map
    ? predictions
    : new Map((predictions ?? []).map((item) => [item.video_id, item.ai_tags ?? item.prediction ?? item]));
  const items = goldenSet.items.map((item) => {
    const prediction = predictionMap.get(item.video_id);
    const fieldScores = {};
    for (const field of ARRAY_FIELDS) fieldScores[field] = prediction ? arrayF1(item.expected[field], prediction[field]) : 0;
    for (const field of ORDINAL_FIELDS) fieldScores[field] = prediction ? ordinalScore(item.expected[field], prediction[field]) : 0;
    fieldScores.pace = prediction?.pace === item.expected.pace ? 1 : 0;
    const weighted = Object.entries(weights).reduce((sum, [field, weight]) => sum + (fieldScores[field] ?? 0) * weight, 0);
    const totalWeight = Object.values(weights).reduce((sum, value) => sum + value, 0) || 1;
    return { video_id: item.video_id, title: item.title, score: round(weighted / totalWeight), field_scores: fieldScores, missing: !prediction };
  });
  const score = round(items.reduce((sum, item) => sum + item.score, 0) / items.length);
  const fieldScores = {};
  for (const field of Object.keys(weights)) {
    fieldScores[field] = round(items.reduce((sum, item) => sum + (item.field_scores[field] ?? 0), 0) / items.length);
  }
  const passingScore = goldenSet.annotation_policy?.passing_score ?? 0.8;
  return {
    dataset_id: goldenSet.dataset_id,
    item_count: items.length,
    score,
    passing_score: passingScore,
    passed: score > passingScore,
    missing_count: items.filter((item) => item.missing).length,
    field_scores: fieldScores,
    lowest_items: [...items].sort((left, right) => left.score - right.score).slice(0, 5),
    items
  };
}

export async function runEvaluation(options = {}) {
  const rootDir = resolve(options.rootDir ?? defaultRootDir);
  const golden = JSON.parse(await readFile(resolve(rootDir, options.golden ?? "data/evaluation/video-tagging-golden-set.json"), "utf8"));
  const pool = JSON.parse(await readFile(resolve(rootDir, options.pool ?? "data/content-pool.json"), "utf8"));
  return evaluateTaggingPredictions(golden, pool.items ?? []);
}

export async function runLiveEvaluation(options = {}) {
  const rootDir = resolve(options.rootDir ?? defaultRootDir);
  const golden = JSON.parse(await readFile(resolve(rootDir, options.golden ?? "data/evaluation/video-tagging-golden-set.json"), "utf8"));
  const sceneCards = JSON.parse(await readFile(resolve(rootDir, "data/scene-cards.json"), "utf8"));
  const videos = createGoldenVideos(golden, options.now ?? new Date());
  const enrichment = await enrichVideos(videos, {
    client: options.llmClient,
    sceneCards,
    now: options.now ?? new Date(),
    batchSize: 15,
    concurrency: 2,
    maxCalls: 4,
    maxTokens: 100_000,
    maxCostUsd: 2
  });
  const report = evaluateTaggingPredictions(golden, enrichment.videos);
  return { ...report, mode: "live_llm", tagging_quality: enrichment.qualityReport };
}

export function createGoldenVideos(goldenSet, now = new Date()) {
  if (!Array.isArray(goldenSet?.items) || goldenSet.items.length === 0) throw new TypeError("黄金集为空");
  return goldenSet.items.map((item) => {
    const input = item.input;
    if (!input || !Number.isFinite(input.duration_seconds) || !input.up_name) {
      throw new Error(`黄金集缺少固定输入快照：${item.video_id}`);
    }
    return tagVideo({
      bvid: item.video_id,
      title: item.title,
      description: input.description ?? "",
      owner: { name: input.up_name },
      duration: input.duration_seconds,
      tid: input.platform_tid,
      tname: input.platform_category,
      collection_tid: input.platform_tid,
      pubdate: null,
      stat: input.basic_stats ?? {},
      source: "detail"
    }, { now });
  });
}

function arrayF1(expected = [], actual = []) {
  const expectedSet = new Set(expected ?? []);
  const actualSet = new Set(actual ?? []);
  if (expectedSet.size === 0 && actualSet.size === 0) return 1;
  if (expectedSet.size === 0 || actualSet.size === 0) return 0;
  const matches = [...expectedSet].filter((value) => actualSet.has(value)).length;
  const precision = matches / actualSet.size;
  const recall = matches / expectedSet.size;
  return precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
}

function ordinalScore(expected, actual) {
  const expectedIndex = ORDINAL_LEVELS.indexOf(expected);
  const actualIndex = ORDINAL_LEVELS.indexOf(actual);
  if (expectedIndex < 0 || actualIndex < 0) return 0;
  const distance = Math.abs(expectedIndex - actualIndex);
  return distance === 0 ? 1 : distance === 1 ? 0.5 : 0;
}

function round(value) {
  return Math.round((Number(value) || 0) * 10_000) / 10_000;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(scriptPath)) {
  loadOpenAIEnv(defaultRootDir).then(() => process.env.OPENAI_API_KEY ? runLiveEvaluation() : runEvaluation()).then((report) => {
    const mode = report.mode === "live_llm" ? "真实模型" : "当前内容池";
    console.log(`标签评价（${mode}）：${(report.score * 100).toFixed(1)}%，门槛 > ${(report.passing_score * 100).toFixed(0)}%，缺失 ${report.missing_count}/${report.item_count}。`);
    console.log(`分字段：${Object.entries(report.field_scores).map(([field, score]) => `${field} ${(score * 100).toFixed(1)}%`).join("；")}`);
    if (report.tagging_quality) {
      console.log(`模型标注：成功 ${report.tagging_quality.llm_success_count}/${report.item_count}，降级 ${report.tagging_quality.fallback_rule_v1_count}，估算成本 $${report.tagging_quality.estimated_cost_usd}。`);
    }
    if (!report.passed) process.exitCode = 1;
  }).catch((error) => {
    console.error(`评价失败：${String(error?.message ?? error).slice(0, 240)}`);
    process.exitCode = 1;
  });
}
