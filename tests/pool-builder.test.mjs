import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  ContentPoolBuildError,
  buildIntelligentPool,
  deduplicateVideos,
  filterRawVideo,
  mergeWithOldPool
} from "../src/data-collection/content-pool-builder.mjs";
import { tagVideo } from "../src/data-collection/rule-based-tagger.mjs";
import { validateVideoItem } from "../src/recommendation-core/schema.mjs";
import { FakeBilibiliClient, makeRawVideo } from "./helpers/fake-bilibili.mjs";

const profiles = JSON.parse(await readFile(new URL("../data/user-profiles.json", import.meta.url), "utf8"));
const sceneCards = JSON.parse(await readFile(new URL("../data/scene-cards.json", import.meta.url), "utf8"));
const techProfile = profiles.find((profile) => profile.profile_id === "profile_tech_analyst");
const now = "2026-07-19T07:00:00.000Z";

test("智能构建生成 300 条 schema 4.0 视频且热门约占三分之一", async () => {
  const result = await buildIntelligentPool(profiles, { client: new FakeBilibiliClient(), now });
  assert.equal(result.pool.items.length, 300);
  assert.equal(result.pool.item_count, 300);
  assert.equal(result.pool.collection_summary.popular_count, 100);
  assert.equal(result.pool.collection_summary.popular_ratio, 0.333);
  assert.equal(new Set(result.pool.items.map((video) => video.video_id)).size, 300);
  assert.ok(result.pool.items.every((video) => validateVideoItem(video).length === 0));
});

test("内容池构建器批量接入 LLM 并输出质量与成本报告", async () => {
  const llmClient = {
    model: "gpt-5.6-terra",
    async generateStructured(request) {
      const input = JSON.parse(request.input);
      return {
        model: this.model,
        data: { results: input.videos.map((video) => llmResult(video.video_id)) },
        usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 300, total_tokens: 800 }
      };
    }
  };
  const result = await buildIntelligentPool(profiles, {
    client: new FakeBilibiliClient(), llmClient, now,
    enrichmentOptions: { batchSize: 20, concurrency: 5 }
  });
  const quality = result.pool.collection_summary.tagging_quality;
  assert.equal(quality.llm_success_count, 300);
  assert.equal(quality.fallback_rule_v1_count, 0);
  assert.ok(quality.api_call_count <= 15);
  assert.ok(quality.estimated_cost_usd < 2);
  assert.ok(result.pool.items.every((video) => video.ai_tags.tagging_metadata.source === "llm-v1"));
});

test("场景候选池只是可重建视图，不再裁剪或减少总内容池的标注输入", async () => {
  const client = durationMixClient((index) => index % 2 === 0 ? 120 : 600);
  const result = await buildIntelligentPool(profiles, { client, sceneCards, now });
  assert.equal(result.funnelStats.cost_reduction, 0);
  assert.equal(result.funnelStats.layer1_bypassed, true);
  assert.equal(result.funnelStats.layer1.bypass_reason, "total_pool_boundary");
  assert.equal(result.funnelStats.pool_boundary, "total-pool-v1");
  assert.equal(result.pool.collection_summary.pool_boundary_version, "total-pool-v1");
  assert.equal(result.pool.collection_summary.tagging_quality.total_videos, result.pool.items.length);
  assert.ok(result.candidatesByScene instanceof Map);
  assert.deepEqual(result.pool.collection_summary.funnel_stats, result.funnelStats);
  const unionIds = new Set([...result.candidatesByScene.values()].flat().map((video) => video.video_id));
  assert.ok(result.pool.items.some((video) => !unionIds.has(video.video_id)));
});

test("不适合任何固定场景的视频仍保留在总内容池", async () => {
  const client = durationMixClient(() => 120);
  const result = await buildIntelligentPool(profiles, { client, sceneCards, now });
  assert.equal(result.funnelStats.layer1_bypassed, true);
  assert.equal(result.funnelStats.cost_reduction, 0);
  assert.equal(result.pool.collection_summary.tagging_quality.total_videos, 300);
  assert.equal(result.pool.items.length, 300);
  assert.ok([...result.candidatesByScene.values()].every((videos) => videos.length === 0));
});

test("特定科技画像只采集计划允许的分区", async () => {
  const client = new FakeBilibiliClient();
  const result = await buildIntelligentPool([techProfile], { client, now });
  const categoryTids = client.calls.filter((call) => call.type === "category" && call.pageNum === 1).map((call) => call.tid);
  assert.ok(categoryTids.includes(188));
  assert.ok(!categoryTids.includes(4));
  assert.ok(!categoryTids.includes(5));
  assert.equal(result.pool.collection_summary.profile_ids[0], techProfile.profile_id);
});

test("内容池构建器把运行时 Scene Card 变化写入动态供给计划", async () => {
  const client = new FakeBilibiliClient();
  const dynamicScene = {
    scene_id: "scene_dynamic_game",
    preferences: { topics: { 游戏: 1 }, content_types: {} },
    hard_constraints: { excluded_topics: [], excluded_content_types: [] }
  };
  const result = await buildIntelligentPool([techProfile], { client, sceneCards: [dynamicScene], now });
  const game = result.pool.collection_summary.plan.find((category) => category.tid === 4);
  assert.ok(game.quota > 0);
  assert.equal(result.pool.collection_summary.strategy, "popular-plus-dynamic-profile-scene-demand-v3");
  assert.deepEqual(result.pool.collection_summary.demand_sources.scene_ids, ["scene_dynamic_game"]);
});

test("热门 API 失败时把分区配额提升到发布门槛", async () => {
  const result = await buildIntelligentPool([techProfile], {
    client: new FakeBilibiliClient({ failPopular: true }), now
  });
  assert.equal(result.pool.items.length, 300);
  assert.equal(result.pool.collection_summary.popular_count, 0);
  assert.ok(result.warnings.some((warning) => warning.includes("提升到 300")));
});

test("部分分区为空时会扩大可用相似分区采集量补足 300 条", async () => {
  const client = new FakeBilibiliClient({ failedTids: [180, 207] });
  const result = await buildIntelligentPool(profiles, { client, now });
  assert.ok(result.pool.items.length >= 300 && result.pool.items.length <= 350);
  assert.ok(result.pool.collection_summary.failed_categories.some((item) => item.tid === 37));
  assert.ok(client.calls.some((call) => call.type === "category" && call.pageSize === 50));
});

test("所有 API 失败时拒绝替换旧池", async () => {
  const oldItem = tagVideo(makeRawVideo(900), { now });
  await assert.rejects(() => buildIntelligentPool([techProfile], {
    client: new FakeBilibiliClient({ failPopular: true, failAllCategories: true }),
    now,
    oldPool: poolOf([oldItem]),
    minimumItems: 1,
    maximumItems: 10
  }), (error) => error instanceof ContentPoolBuildError && /保留旧内容池/.test(error.message));
});

test("去重会合并热门和分区来源并优先保留热门版本", () => {
  const category = tagVideo(makeRawVideo(10, { source: "category" }), { now });
  const popular = tagVideo(makeRawVideo(10, { source: "popular", title: "热门版本" }), { now: "2026-07-19T08:00:00.000Z" });
  const [merged] = deduplicateVideos([category, popular]);
  assert.equal(merged.title, "热门版本");
  assert.equal(merged.source, "bilibili_popular");
  assert.deepEqual(new Set(merged.collection_sources), new Set(["category:188", "popular"]));
});

test("过滤短视频、广告和字段不完整项", () => {
  assert.equal(filterRawVideo(makeRawVideo(1)).accepted, true);
  assert.equal(filterRawVideo(makeRawVideo(2, { duration: 29 })).reason, "too_short");
  assert.equal(filterRawVideo(makeRawVideo(3, { title: "本期赞助：测试" })).reason, "advertisement");
  assert.equal(filterRawVideo(makeRawVideo(4, { owner: { name: "" } })).reason, "missing_owner");
});

test("旧池只保留 7 天内的真实 B站有效视频", () => {
  const recent = tagVideo(makeRawVideo(20), { now: "2026-07-18T07:00:00.000Z" });
  const expired = tagVideo(makeRawVideo(21), { now: "2026-07-01T07:00:00.000Z" });
  const mock = { ...tagVideo(makeRawVideo(22), { now }), origin: "mock" };
  const merged = mergeWithOldPool([], poolOf([recent, expired, mock]), 7, new Date(now));
  assert.deepEqual(merged.map((video) => video.video_id), [recent.video_id]);
});

function poolOf(items) {
  return { schema_version: "4.0", items };
}

function llmResult(videoId) {
  return {
    video_id: videoId,
    topics: ["科技"], content_types: ["知识讲解"], creator_styles: ["平实叙述"],
    information_density: "medium", listenability: "medium", visual_dependency: "medium",
    emotional_intensity: "low", pace: "steady", suitable_scenes: ["scene_commute"],
    field_confidence: {
      topics: "known", content_types: "low_confidence", creator_styles: "low_confidence",
      information_density: "low_confidence", listenability: "low_confidence", visual_dependency: "low_confidence",
      emotional_intensity: "low_confidence", pace: "known", suitable_scenes: "low_confidence"
    },
    reasoning: "测试结构化标签。"
  };
}

function durationMixClient(durationForIndex) {
  const base = new FakeBilibiliClient();
  return {
    calls: base.calls,
    async fetchPopularVideos(...args) {
      return (await base.fetchPopularVideos(...args)).map(withDuration);
    },
    async fetchCategoryVideos(...args) {
      return (await base.fetchCategoryVideos(...args)).map(withDuration);
    }
  };

  function withDuration(video) {
    const index = Number(video.bvid.slice(2));
    return { ...video, duration: durationForIndex(index) };
  }
}
