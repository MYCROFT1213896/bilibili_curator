import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  buildIntelligentPool,
  deriveStrictSupplySearchPlan
} from "../src/data-collection/content-pool-builder.mjs";
import { analyzeStrictSceneSupply } from "../src/data-collection/strict-scene-supply.mjs";
import { tagVideo } from "../src/data-collection/rule-based-tagger.mjs";
import { FakeBilibiliClient, makeRawVideo } from "./helpers/fake-bilibili.mjs";

const profiles = JSON.parse(await readFile(new URL("../data/user-profiles.json", import.meta.url), "utf8"));
const sceneCards = JSON.parse(await readFile(new URL("../data/scene-cards.json", import.meta.url), "utf8"));
const now = "2026-07-28T08:00:00.000Z";

test("关键词采集计划由运行时 Scene Card 生成，新增改名删除均无需改代码", () => {
  const makeScene = (sceneId, contentType, screen = "none") => ({
    scene_id: sceneId,
    context: { screen_availability: screen },
    preferences: {
      topics: {},
      content_types: { [contentType]: 1 },
      duration_minutes: { min: 12, max: 66 }
    }
  });
  const runtimeScenes = [
    makeScene("scene_renamed_by_editor", "环境音"),
    makeScene("scene_newly_created", "访谈"),
    makeScene("scene_deleted_is_absent", "读书分享", "occasional"),
    makeScene("scene_another_custom", "故事叙述"),
    makeScene("scene_fourth_custom", "播客")
  ];
  const plans = deriveStrictSupplySearchPlan(runtimeScenes, 90);
  assert.deepEqual(plans.map((plan) => plan.scene_id), [
    "scene_renamed_by_editor",
    "scene_newly_created",
    "scene_another_custom",
    "scene_fourth_custom"
  ]);
  assert.equal(plans.reduce((sum, plan) => sum + plan.target_count, 0), 90);
  assert.deepEqual(plans.map((plan) => plan.target_count), [23, 23, 22, 22]);
  assert.deepEqual(plans[0].keywords, ["环境音"]);
  assert.deepEqual(plans[1].keywords, ["播客 访谈"]);
  assert.deepEqual(plans[0].duration_minutes, { min: 12, max: 66 });
});

test("严格场景公开搜索按场景时长预筛并在总池中保留供给", async () => {
  const base = new FakeBilibiliClient();
  const client = {
    calls: base.calls,
    fetchPopularVideos: (...args) => base.fetchPopularVideos(...args),
    fetchCategoryVideos: (...args) => base.fetchCategoryVideos(...args),
    async fetchSearchVideos(keyword, pageSize) {
      this.calls.push({ type: "search", keyword, pageSize });
      const scene = keyword.includes("白噪音") || keyword.includes("环境音")
        ? "focus"
        : keyword.includes("睡前") || keyword.includes("有声书")
          ? "sleep"
          : "radio";
      return Array.from({ length: 30 }, (_, index) => {
        const offset = scene === "focus" ? 700_000 : scene === "sleep" ? 710_000 : 720_000;
        const raw = makeRawVideo(offset + index, {
          source: "strict_supply",
          collection_tid: null,
          tid: 267,
          tname: "电台",
          duration: scene === "focus" ? 3600 : scene === "sleep" ? 2700 : 3600,
          title: scene === "focus"
            ? `雨声白噪音 ${index}`
            : scene === "sleep"
              ? `睡前故事音频节目 ${index}`
              : `播客电台访谈 ${index}`,
          stat: { views: 2_000_000, likes: 120_000, favorites: 60_000 }
        });
        raw.supply_keyword = keyword;
        return raw;
      });
    }
  };
  const result = await buildIntelligentPool(profiles, {
    client,
    sceneCards,
    now,
    enableLlm: false
  });

  assert.equal(result.pool.item_count, 350);
  assert.equal(result.pool.collection_summary.strict_supply_count, 90);
  assert.deepEqual(result.pool.collection_summary.strict_supply_by_scene, {
    scene_sleep: 30,
    scene_focus: 30,
    scene_radio_talk: 30
  });
  assert.equal(result.pool.collection_summary.pool_boundary_version, "total-pool-v1");
  assert.equal(result.pool.collection_summary.funnel_stats.candidate_view_only, true);
  assert.ok(result.pool.collection_summary.strict_supply_eligibility.ready_scene_count >= 2);
});

test("供给诊断使用 realtime-hard-v2 并报告缺口与首个拒绝原因", () => {
  const video = tagVideo(makeRawVideo(880_000, {
    title: "雨声白噪音 60 分钟",
    duration: 3600,
    source: "strict_supply",
    collection_tid: null,
    tid: 267,
    tname: "电台",
    supply_scene_id: "scene_focus",
    stat: { views: 2_000_000, likes: 120_000, favorites: 60_000 }
  }), { now });
  const report = analyzeStrictSceneSupply({
    videos: [
      video,
      tagVideo(makeRawVideo(880_001, {
        title: "普通十分钟内容",
        duration: 600,
        collection_tid: null,
        tid: 267,
        tname: "电台"
      }), { now })
    ],
    sceneCards,
    userProfiles: profiles,
    minimumCandidates: 6
  });
  assert.equal(report.policy_version, "realtime-hard-v2");
  assert.equal(report.scenes.scene_focus.eligible_count, 1);
  assert.equal(report.scenes.scene_focus.deficit, 5);
  assert.equal(report.scenes.scene_focus.eligible_source_counts.strict_supply, 1);
  assert.ok(report.scenes.scene_sleep.aggregate_rejection_counts.scene_duration_out_of_range > 0);
});

test("白噪音不会仅凭通用听觉属性冒充电台人声供给", () => {
  const whiteNoise = tagVideo(makeRawVideo(880_010, {
    title: "雨声白噪音 60 分钟",
    duration: 3600,
    source: "strict_supply",
    supply_scene_id: "scene_focus",
    collection_tid: null,
    tid: 267,
    tname: "电台",
    stat: { views: 2_000_000, likes: 120_000, favorites: 60_000 }
  }), { now });
  const report = analyzeStrictSceneSupply({
    videos: [whiteNoise],
    sceneCards,
    userProfiles: profiles,
    minimumCandidates: 1
  });
  assert.equal(report.scenes.scene_focus.eligible_count, 1);
  assert.equal(report.scenes.scene_radio_talk.hard_eligible_count, 1);
  assert.equal(report.scenes.scene_radio_talk.eligible_count, 0);
  assert.ok(report.scenes.scene_radio_talk.aggregate_rejection_counts.semantic_scene_mismatch > 0);
});
