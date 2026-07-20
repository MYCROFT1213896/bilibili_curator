import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  allocateQuota,
  calculateCategoryWeight,
  mergePlans,
  planForAllProfiles,
  planForProfilesAndScenes,
  planForSceneCards
} from "../src/data-collection/profile-based-planner.mjs";
import { findCategoriesByContentType, findCategoriesByTopic, getCategoryByTid } from "../src/data-collection/category-mapping.mjs";

const profiles = JSON.parse(await readFile(new URL("../data/user-profiles.json", import.meta.url), "utf8"));
const sceneCards = JSON.parse(await readFile(new URL("../data/scene-cards.json", import.meta.url), "utf8"));
const byId = new Map(profiles.map((profile) => [profile.profile_id, profile]));

test("科技画像优先科技并跳过游戏和搞笑分区", () => {
  const plan = allocateQuota(byId.get("profile_tech_analyst"), 200);
  assert.equal(plan.total_quota, 200);
  assert.ok(quota(plan, 188) > quota(plan, 160));
  assert.equal(quota(plan, 4), 0);
  assert.equal(quota(plan, 5), 0);
  assert.match(plan.categories.find((item) => item.tid === 4).reason, /avoidance/);
});

test("温和人声画像优先历史纪录片并跳过娱乐和鬼畜", () => {
  const plan = allocateQuota(byId.get("profile_calm_listener"), 200);
  assert.ok(quota(plan, 177) > 0);
  assert.ok(quota(plan, 177) >= quota(plan, 160));
  assert.equal(quota(plan, 5), 0);
  assert.equal(quota(plan, 119), 0);
});

test("视觉娱乐画像优先游戏影视并跳过财经", () => {
  const plan = allocateQuota(byId.get("profile_visual_entertainment"), 200);
  assert.ok(quota(plan, 4) > 0);
  assert.ok(quota(plan, 181) > 0);
  assert.equal(quota(plan, 209), 0);
});

test("权重计算同时考虑兴趣和 avoidance", () => {
  const tech = byId.get("profile_tech_analyst");
  assert.equal(calculateCategoryWeight(getCategoryByTid(188), tech).weight, 1);
  const avoided = calculateCategoryWeight(getCategoryByTid(4), tech);
  assert.equal(avoided.weight, 0);
  assert.equal(avoided.avoided, true);
});

test("所有画像计划与合并计划的配额都精确归一化", () => {
  const plans = planForAllProfiles(profiles, 200);
  assert.equal(plans.length, 3);
  assert.ok(plans.every((plan) => plan.total_quota === 200));
  const merged = mergePlans(plans, 200);
  assert.equal(merged.total_quota, 200);
  assert.equal(merged.categories.reduce((sum, item) => sum + item.quota, 0), 200);
});

test("专注场景的环境音需求会转为音乐分区供给配额", () => {
  const focusScene = sceneCards.find((scene) => scene.scene_id === "scene_focus");
  const [plan] = planForSceneCards([focusScene], 40);
  assert.ok(quota(plan, 3) > 0);
  assert.ok(plan.categories.find((category) => category.tid === 3).weight >= 0.8);
  assert.deepEqual(findCategoriesByTopic("白噪音").map((category) => category.tid), [3]);
  assert.deepEqual(findCategoriesByContentType("环境音").map((category) => category.tid), [3]);
});

test("Planner 从全部 Scene Card 动态合并需求，不依赖场景 ID 特判", () => {
  const baseline = planForProfilesAndScenes(profiles, [], 200).mergedPlan;
  const withScenes = planForProfilesAndScenes(profiles, sceneCards, 200);
  assert.ok(quota(withScenes.mergedPlan, 3) > quota(baseline, 3));
  assert.deepEqual(withScenes.demandSources.scene_ids, sceneCards.map((scene) => scene.scene_id));
});

test("新增或修改 Scene Card 后对应分区自动进入下一次计划", () => {
  const scene = demandScene("scene_dynamic_test", { topics: { 游戏: 1 } });
  const gamePlan = planForProfilesAndScenes([byId.get("profile_calm_listener")], [scene], 120).mergedPlan;
  assert.ok(quota(gamePlan, 4) > 0);

  scene.preferences.topics = { 财经: 1 };
  const financePlan = planForProfilesAndScenes([byId.get("profile_calm_listener")], [scene], 120).mergedPlan;
  assert.ok(quota(financePlan, 209) > 0);
  assert.ok(quota(financePlan, 209) > quota(gamePlan, 209));
});

test("Scene Card 的供给标签必须来自规范词表", () => {
  assert.throws(
    () => planForSceneCards([demandScene("scene_invalid", { topics: { 不存在的标签: 1 } })]),
    /词表外标签/
  );
});

test("无直接兴趣时使用不含低质量分区的默认计划", () => {
  const plan = allocateQuota({
    profile_id: "neutral",
    interest_weights: { topics: {}, content_types: {} },
    avoidance: { topics: [], content_types: [] }
  }, 101);
  assert.equal(plan.used_default_plan, true);
  assert.equal(plan.total_quota, 101);
  assert.equal(quota(plan, 5), 0);
  assert.equal(quota(plan, 119), 0);
});

function quota(plan, tid) {
  return plan.categories.find((category) => category.tid === tid)?.quota ?? 0;
}

function demandScene(sceneId, preferences) {
  return {
    scene_id: sceneId,
    preferences: { topics: {}, content_types: {}, ...preferences },
    hard_constraints: { excluded_topics: [], excluded_content_types: [] }
  };
}
