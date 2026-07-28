import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateQualityScore,
  createAiTags,
  durationBucket,
  isAdvertisement,
  tagVideo
} from "../src/data-collection/rule-based-tagger.mjs";
import { validateVideoItem } from "../src/recommendation-core/schema.mjs";

const cases = [
  [188, "AI Agent 深度分析与数据实验", 1200],
  [36, "零基础编程教程", 600],
  [209, "财经新闻盘点：宏观经济", 780],
  [160, "睡前治愈生活故事", 4200],
  [177, "历史人物纪录片解说", 2400],
  [37, "城市旅行自驾记录", 900],
  [211, "家常美食菜谱教程", 400],
  [3, "音乐现场演奏", 260],
  [4, "游戏通关实况", 800],
  [181, "电影高能混剪", 180]
];

test("10 种真实内容类型都生成可通过 schema 4.0 的标签", () => {
  for (const [tid, title, duration] of cases) {
    const video = tagVideo(rawVideo({ tid, collection_tid: tid, title, duration }));
    assert.deepEqual(validateVideoItem(video), [], `${tid}/${title}`);
    assert.equal(video.origin, "bilibili");
    assert.equal(video.ai_tags.tagging_metadata.source, "rule-v1");
    assert.equal(video.ai_tags.tagging_metadata.needs_llm_enrichment, true);
  }
});

test("时长桶使用 5/15/60 分钟边界", () => {
  assert.equal(durationBucket(299), "short");
  assert.equal(durationBucket(300), "medium");
  assert.equal(durationBucket(899), "medium");
  assert.equal(durationBucket(900), "long");
  assert.equal(durationBucket(3599), "long");
  assert.equal(durationBucket(3600), "extra_long");
  assert.equal(durationBucket(0), "unknown");
});

test("标题关键词增强主题和内容类型", () => {
  const tags = createAiTags(rawVideo({ title: "AI 编程入门教程与原理解析", tid: 188, collection_tid: 188 }));
  assert.ok(tags.topics.includes("AI"));
  assert.ok(tags.topics.includes("科技"));
  assert.ok(tags.content_types.includes("教程"));
  assert.ok(tags.content_types.includes("深度分析"));
});

test("热门子分区会归一化为游戏等画像可识别主题", () => {
  const tags = createAiTags(rawVideo({ collection_tid: null, tid: 172, tname: "手机游戏", title: "新版本角色演示" }));
  assert.ok(tags.topics.includes("游戏"));
  assert.ok(tags.topics.includes("电竞"));
  assert.ok(tags.content_types.includes("游戏实况"));
});

test("热门视频提升标签置信度和质量分", () => {
  const popular = createAiTags(rawVideo({ stat: { views: 2_000_000, likes: 120_000, favorites: 50_000 } }));
  const ordinary = createAiTags(rawVideo({ stat: { views: 20_000, likes: 200, favorites: 20 } }));
  assert.equal(popular.tagging_metadata.field_confidence.topics, "known");
  assert.equal(ordinary.tagging_metadata.field_confidence.topics, "low_confidence");
  assert.ok(calculateQualityScore({ views: 2_000_000, likes: 120_000, favorites: 50_000 }) >
    calculateQualityScore({ views: 20_000, likes: 200, favorites: 20 }));
});

test("广告识别仅使用显式标志和明确商业措辞", () => {
  assert.equal(isAdvertisement(rawVideo({ title: "本期赞助：某产品" })), true);
  assert.equal(isAdvertisement(rawVideo({ title: "广告行业发展史" })), false);
  assert.equal(isAdvertisement({ ...rawVideo(), is_ad: true }), true);
});

test("输出只包含公开字段且带可追踪采集来源", () => {
  const video = tagVideo(rawVideo({ source: "popular" }), { now: "2026-07-19T07:00:00.000Z" });
  assert.equal(video.url, "https://www.bilibili.com/video/BV1xx411c7mD");
  assert.equal(video.description, "公开简介");
  assert.deepEqual(video.collection_sources, ["popular"]);
  assert.equal(video.first_collected_at, "2026-07-19T07:00:00.000Z");
  assert.equal(video.capture_metadata.source, "bilibili-public-api");
  assert.equal(JSON.stringify(video).includes("cookie"), false);
});

test("规则标签只匹配运行时传入的动态场景，不依赖预设 ID", () => {
  const dynamicScene = {
    scene_id: "scene_user_created_background",
    context: { screen_availability: "none" },
    preferences: {
      topics: { 白噪音: 1, 环境音: 1 },
      content_types: { 环境音: 1 },
      duration_minutes: { min: 20, max: 180 },
      minimum_listenability: "very_high",
      maximum_visual_dependency: "very_low",
      maximum_emotional_intensity: "low"
    },
    hard_constraints: { excluded_topics: ["科技"], excluded_content_types: ["教程"] }
  };
  const ambient = createAiTags(
    rawVideo({ title: "雨声白噪音：三小时专注学习环境音", duration: 10_800, tid: 3, collection_tid: 3 }),
    undefined,
    [dynamicScene]
  );
  assert.ok(ambient.topics.includes("白噪音"));
  assert.ok(ambient.content_types.includes("环境音"));
  assert.equal(ambient.information_density, "very_low");
  assert.equal(ambient.listenability, "very_high");
  assert.equal(ambient.visual_dependency, "very_low");
  assert.deepEqual(ambient.suitable_scenes, ["scene_user_created_background"]);

  const tech = createAiTags(
    rawVideo({ title: "AI 编程深度分析教程", duration: 1200, tid: 188, collection_tid: 188 }),
    undefined,
    [dynamicScene]
  );
  assert.deepEqual(tech.suitable_scenes, []);
  assert.deepEqual(createAiTags(rawVideo()).suitable_scenes, []);
});

test("明确声明的纯音频元数据可形成严格场景关键字段证据", () => {
  const ambient = tagVideo(rawVideo({
    title: "雨声白噪音 90 分钟专注环境音",
    duration: 5400,
    source: "strict_supply",
    supply_scene_id: "scene_user_created_background",
    supply_keyword: "白噪音"
  }));
  assert.equal(ambient.ai_tags.tagging_metadata.field_confidence.listenability, "known");
  assert.equal(ambient.ai_tags.tagging_metadata.field_confidence.visual_dependency, "known");
  assert.equal(
    ambient.ai_tags.tagging_metadata.critical_evidence.policy,
    "public-metadata-declared-audio-v1"
  );
  assert.deepEqual(ambient.collection_sources, ["strict_supply:scene_user_created_background"]);
  assert.equal(ambient.capture_metadata.source, "bilibili-public-search-api");

  const visualPodcast = createAiTags(rawVideo({
    title: "播客视频版：现场图解",
    duration: 3600
  }));
  assert.equal(visualPodcast.tagging_metadata.field_confidence.visual_dependency, "low_confidence");

  const incidentalDescription = createAiTags(rawVideo({
    title: "普通长视频",
    description: "简介中顺带提到播客和雨声",
    duration: 3600
  }));
  assert.equal(incidentalDescription.tagging_metadata.field_confidence.listenability, "low_confidence");
});

function rawVideo(overrides = {}) {
  return {
    bvid: "BV1xx411c7mD",
    title: "科技视频",
    description: "公开简介",
    owner: { mid: 1, name: "测试 UP" },
    pic: "https://i0.hdslb.com/test.jpg",
    duration: 600,
    tid: 188,
    collection_tid: 188,
    pubdate: 1_700_000_000,
    stat: { views: 100_000, likes: 5_000, favorites: 1_000 },
    source: "category",
    ...overrides
  };
}
