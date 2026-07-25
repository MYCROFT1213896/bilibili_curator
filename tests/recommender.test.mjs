import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  applyFeedback,
  createEmptyFeedbackState,
  deriveSceneFeedbackSummary,
  deriveUserFeedbackSignals,
  ELIGIBILITY_MODES,
  normalizeContentPool,
  normalizeFeedbackState,
  recommendForScene,
  recordPlayback,
  recordRecommendation,
  scoreVideoForScene
} from "../src/recommendation-core/recommender.mjs";
import {
  ORDINAL_LEVELS,
  inspectContentPool,
  validateVideoItem
} from "../src/recommendation-core/schema.mjs";

const sceneCards = await readJson("data/scene-cards.json");
const contentPool = await readJson("data/content-pool.json");
const userProfiles = await readJson("data/user-profiles.json");
const cleanedPool = normalizeContentPool(contentPool);
const items = cleanedPool.items;
const poolReport = inspectContentPool(contentPool);
const techProfile = userProfiles.find((profile) => profile.profile_id === "profile_tech_analyst");
const calmProfile = userProfiles.find((profile) => profile.profile_id === "profile_calm_listener");
const visualProfile = userProfiles.find((profile) => profile.profile_id === "profile_visual_entertainment");
const commuteScene = sceneCards.find((scene) => scene.scene_id === "scene_commute");
const focusScene = sceneCards.find((scene) => scene.scene_id === "scene_focus");
const sleepScene = sceneCards.find((scene) => scene.scene_id === "scene_sleep");
const legacyEligibility = { eligibilityMode: ELIGIBILITY_MODES.LEGACY };

test("真实内容池包含 300-350 条可推荐且不重复的 B站视频", () => {
  assert.equal(contentPool.schema_version, "4.0");
  assert.match(contentPool.pool_id, /^bilibili_daily_/);
  assert.ok(contentPool.items.length >= 300 && contentPool.items.length <= 350);
  assert.equal(poolReport.invalidCount, 0);
  assert.equal(poolReport.duplicateRows, 0);
  assert.equal(items.length, contentPool.items.length);
  assert.equal(new Set(items.map((video) => video.video_id)).size, items.length);
  assert.ok(items.every((video) => video.origin === "bilibili"));
  assert.ok(items.every((video) => video.url === `https://www.bilibili.com/video/${video.video_id}`));
});

test("可推荐视频完整覆盖八类标签和统一五级枚举", () => {
  const requiredFields = ["topics", "content_types", "creator_styles", "duration_bucket", "information_density", "listenability", "visual_dependency", "emotional_intensity"];
  const levelFields = ["information_density", "listenability", "visual_dependency", "emotional_intensity"];
  for (const video of items) {
    assert.deepEqual(validateVideoItem(video), []);
    for (const field of requiredFields) assert.ok(video.ai_tags[field], `${video.video_id} 缺少 ${field}`);
    for (const field of levelFields) assert.ok(ORDINAL_LEVELS.includes(video.ai_tags[field]), `${video.video_id}/${field}`);
  }
  for (const field of levelFields) assert.ok(new Set(items.map((video) => video.ai_tags[field])).size >= 1, field);
});

test("未知等级不会静默降级", () => {
  const invalid = makeVideo("unknown-level", { visual_dependency: "medium_high" });
  assert.ok(validateVideoItem(invalid).some((error) => error.code === "unknown_level"));
  const brokenPool = structuredClone(contentPool);
  brokenPool.items[0].ai_tags.visual_dependency = "medium_high";
  assert.throws(() => normalizeContentPool(brokenPool), /未知等级/);
});

test("真实视频具备 BVID、公开采集来源和一致的标签状态", () => {
  for (const video of items) {
    assert.match(video.video_id, /^BV[0-9A-Za-z]{10}$/);
    assert.ok(video.collection_sources.length >= 1);
    const source = video.ai_tags.tagging_metadata.source;
    assert.ok(["rule-v1", "llm-v1"].includes(source));
    assert.equal(video.ai_tags.tagging_metadata.needs_llm_enrichment, source === "rule-v1");
  }
});

test("三种用户画像和四张 Scene Card 只使用五级枚举", () => {
  for (const profile of userProfiles) assertOrdinalPreferences(profile.consumption_preferences);
  for (const scene of sceneCards) {
    assertOrdinalPreferences(scene.preferences);
    assert.equal(scene.feedback_summary, undefined);
  }
});

test("每种用户和场景组合返回规则 Top 1、Top 20 和清洗诊断", () => {
  for (const profile of userProfiles) {
    for (const scene of sceneCards) {
      const result = recommendForScene(sceneCards, contentPool, scene.scene_id, profile, null, legacyEligibility);
      assert.ok(result.top?.video.title);
      assert.ok(result.top?.reason);
      assert.equal(result.candidates.length, 20);
      assert.equal(result.diagnostics.poolSize, contentPool.items.length);
      assert.equal(result.diagnostics.recommendablePoolSize, contentPool.items.length);
      assert.equal(result.diagnostics.schemaInvalidCount, 0);
      assert.ok(result.scene.feedback_summary);
    }
  }
});

test("传入 candidatesByScene 时只从该场景候选池推荐，未传入时保持旧逻辑", () => {
  const sceneItems = items.slice(0, 3);
  const candidatesByScene = new Map([["scene_focus", sceneItems]]);
  const scoped = recommendForScene(sceneCards, contentPool, "scene_focus", techProfile, null, {
    candidatesByScene,
    ...legacyEligibility
  });
  assert.ok(scoped.candidates.every((candidate) => sceneItems.some((video) => video.video_id === candidate.video.video_id)));
  assert.equal(scoped.diagnostics.poolSize, 3);
  assert.equal(scoped.diagnostics.fullPoolSize, items.length);

  const legacy = recommendForScene(sceneCards, contentPool, "scene_focus", techProfile, null, legacyEligibility);
  assert.equal(legacy.diagnostics.poolSize, items.length);
  assert.equal(legacy.diagnostics.fullPoolSize, items.length);
});

test("真实池的专注工作 Top 3 不再包含高信息科技内容", () => {
  const result = recommendForScene(sceneCards, contentPool, "scene_focus", techProfile, null, legacyEligibility);
  const topThree = result.candidates.slice(0, 3).map((candidate) => candidate.video.ai_tags);
  assert.equal(topThree.length, 3);
  assert.ok(topThree.every((tags) => !tags.topics.some((topic) => ["AI", "科技"].includes(topic))));
  assert.ok(topThree.every((tags) => !["high", "very_high"].includes(tags.information_density)));
});

test("科技用户对同一 AI 视频的用户匹配分高于温和人声用户", () => {
  const video = makeVideo("ai-controlled", {
    topics: ["AI", "科技"],
    content_types: ["深度分析"],
    creator_styles: ["严谨理性"],
    information_density: "high",
    listenability: "high",
    visual_dependency: "low",
    emotional_intensity: "low"
  });
  const tech = scoreVideoForScene(video, focusScene, techProfile, null, legacyEligibility).breakdown.raw.userProfile;
  const calm = scoreVideoForScene(video, focusScene, calmProfile, null, legacyEligibility).breakdown.raw.userProfile;
  assert.ok(tech > calm + 0.3, `${tech} 应明显高于 ${calm}`);
});

test("父类继承进入强兴趣召回，交叉口味对最终推荐分产生可观测影响", () => {
  const video = makeVideo("task006-controlled", {
    topics: ["AI"],
    content_types: ["教程"],
    creator_styles: ["严谨理性"],
    information_density: "medium",
    listenability: "high",
    visual_dependency: "low",
    emotional_intensity: "low"
  });
  const baseProfile = {
    ...structuredClone(techProfile),
    interest_weights: { topics: { 科技: 0.9 }, content_types: {}, creator_styles: {} },
    creator_affinity: {},
    taste_profiles: []
  };
  const withTaste = {
    ...structuredClone(baseProfile),
    taste_profiles: [{ taste_id: "serious_learning", label: "严肃学习", weight: 1 }]
  };
  const base = scoreVideoForScene(video, focusScene, baseProfile, null, legacyEligibility);
  const enhanced = scoreVideoForScene(video, focusScene, withTaste, null, legacyEligibility);
  assert.deepEqual(base.breakdown.matches.userInheritedTopics, ["AI"]);
  assert.equal(base.recall.strongInterest, true);
  assert.ok(enhanced.score > base.score);
  assert.deepEqual(enhanced.breakdown.matches.userTastes, ["严肃学习"]);

  const radioScene = sceneCards.find((scene) => scene.scene_id === "scene_radio_talk");
  const commuteBase = scoreVideoForScene(video, commuteScene, baseProfile, null, legacyEligibility);
  const commuteEnhanced = scoreVideoForScene(video, commuteScene, withTaste, null, legacyEligibility);
  const radioBase = scoreVideoForScene(video, radioScene, baseProfile, null, legacyEligibility);
  const radioEnhanced = scoreVideoForScene(video, radioScene, withTaste, null, legacyEligibility);
  assert.ok(commuteEnhanced.score - commuteBase.score > radioEnhanced.score - radioBase.score,
    "严肃学习口味在偏知识的通勤场景影响应高于轻松电台场景");
});

test("睡前无屏幕场景硬拒绝高画面依赖内容", () => {
  const lowStimulus = makeVideo("sleep-low", {
    topics: ["人文", "故事"], content_types: ["故事叙述"], creator_styles: ["温和陪伴"],
    information_density: "low", listenability: "very_high", visual_dependency: "very_low", emotional_intensity: "low", pace: "relaxed"
  });
  const highStimulus = makeVideo("sleep-high", {
    topics: ["人文", "故事"], content_types: ["故事叙述"], creator_styles: ["温和陪伴"],
    information_density: "low", listenability: "very_high", visual_dependency: "very_high", emotional_intensity: "very_high", pace: "relaxed"
  });
  const calmState = createEmptyFeedbackState(calmProfile.profile_id);
  const low = scoreVideoForScene(lowStimulus, sleepScene, calmProfile, calmState);
  const high = scoreVideoForScene(highStimulus, sleepScene, calmProfile, calmState);
  assert.equal(low.eligible, true);
  assert.equal(high.eligible, false);
  assert.equal(high.breakdown.filterCode, "visual_dependency_above_maximum");
});

test("重复喜欢十次与喜欢一次完全相同", () => {
  const video = makeVideo("like-idempotent");
  const base = createEmptyFeedbackState(techProfile.profile_id);
  const once = applyFeedback(base, { profileId: techProfile.profile_id, sceneId: "scene_focus", video, action: "like" });
  let repeated = base;
  for (let index = 0; index < 10; index += 1) {
    repeated = applyFeedback(repeated, { profileId: techProfile.profile_id, sceneId: "scene_focus", video, action: "like" });
  }
  assert.deepEqual(repeated, once);
});

test("喜欢改为不喜欢会撤销全部正向影响", () => {
  const video = makeVideo("reverse-feedback", { topics: ["AI"], content_types: ["教程"], creator_styles: ["严谨理性"] });
  const base = createEmptyFeedbackState(techProfile.profile_id);
  const liked = applyFeedback(base, { profileId: techProfile.profile_id, sceneId: "scene_focus", video, action: "like" });
  const disliked = applyFeedback(liked, { profileId: techProfile.profile_id, sceneId: "scene_focus", video, action: "dislike" });
  const likedSignals = deriveUserFeedbackSignals(liked);
  const reversedSignals = deriveUserFeedbackSignals(disliked);
  assert.equal(likedSignals.liked.topics.AI, 1);
  assert.deepEqual(reversedSignals.liked.topics, {});
  assert.equal(reversedSignals.disliked.topics.AI, 1);
  assert.equal(disliked.videos[video.video_id].content_feedback, "dislike");
});

test("Profile A 的反馈状态不能用于 Profile B", () => {
  const stateA = createEmptyFeedbackState(techProfile.profile_id);
  assert.throws(() => recommendForScene(sceneCards, contentPool, "scene_focus", calmProfile, stateA), /不能用于/);
});

test("not_fit_scene 只更新对应 Scene Card，不修改全局兴趣", () => {
  const video = makeVideo("scene-only", { topics: ["AI"], content_types: ["教程"], creator_styles: ["严谨理性"] });
  const base = createEmptyFeedbackState(techProfile.profile_id);
  const state = applyFeedback(base, { profileId: techProfile.profile_id, sceneId: "scene_sleep", video, action: "not_fit_scene" });
  assert.deepEqual(deriveUserFeedbackSignals(state).liked.topics, {});
  assert.deepEqual(deriveUserFeedbackSignals(state).disliked.topics, {});
  assert.equal(deriveSceneFeedbackSummary(state, "scene_sleep").not_fit_scene_count, 1);
  assert.equal(deriveSceneFeedbackSummary(state, "scene_focus").not_fit_scene_count, 0);
});

test("旧 bad_scene_fit 状态和动作迁移为 not_fit_scene", () => {
  const video = makeVideo("legacy-not-fit");
  const legacyState = normalizeFeedbackState({ badSceneFitByScene: { scene_sleep: [video.video_id] } }, techProfile.profile_id);
  assert.equal(legacyState.videos[video.video_id].scene_feedback.scene_sleep, "not_fit_scene");
  const viaAlias = applyFeedback(createEmptyFeedbackState(techProfile.profile_id), {
    profileId: techProfile.profile_id, sceneId: "scene_sleep", video, action: "bad_scene_fit"
  });
  assert.equal(viaAlias.videos[video.video_id].scene_feedback.scene_sleep, "not_fit_scene");
});

test("skip 只抑制后续三轮，之后自动恢复", () => {
  const skippedVideo = makeVideo("skip-three");
  const otherVideo = makeVideo("round-driver");
  let state = applyFeedback(createEmptyFeedbackState(techProfile.profile_id), {
    profileId: techProfile.profile_id, sceneId: "scene_focus", video: skippedVideo, action: "skip"
  });
  for (let round = 0; round < 3; round += 1) {
    assert.equal(scoreVideoForScene(skippedVideo, focusScene, techProfile, state, legacyEligibility).eligible, false);
    state = recordRecommendation(state, { profileId: techProfile.profile_id, sceneId: "scene_focus", video: otherVideo });
  }
  assert.equal(scoreVideoForScene(skippedVideo, focusScene, techProfile, state, legacyEligibility).eligible, true);
  assert.equal(state.videos[skippedVideo.video_id].delivery_status, "available");
});

test("later 暂停推荐，resume 后恢复", () => {
  const video = makeVideo("later-resume");
  const base = createEmptyFeedbackState(techProfile.profile_id);
  const saved = applyFeedback(base, { profileId: techProfile.profile_id, sceneId: "scene_focus", video, action: "later" });
  assert.equal(scoreVideoForScene(video, focusScene, techProfile, saved, legacyEligibility).eligible, false);
  const resumed = applyFeedback(saved, { profileId: techProfile.profile_id, sceneId: "scene_focus", video, action: "resume" });
  assert.equal(scoreVideoForScene(video, focusScene, techProfile, resumed, legacyEligibility).eligible, true);
});

test("已推荐和已播放内容具有稳定重复惩罚", () => {
  const video = makeVideo("repeat-penalty");
  const base = createEmptyFeedbackState(techProfile.profile_id);
  const initial = scoreVideoForScene(video, focusScene, techProfile, base, legacyEligibility).score;
  const recommendedState = recordRecommendation(base, { profileId: techProfile.profile_id, sceneId: "scene_focus", video });
  const recommended = scoreVideoForScene(video, focusScene, techProfile, recommendedState, legacyEligibility).score;
  const playedState = recordPlayback(recommendedState, { profileId: techProfile.profile_id, video });
  const played = scoreVideoForScene(video, focusScene, techProfile, playedState, legacyEligibility).score;
  const recommendedAgain = recordRecommendation(playedState, { profileId: techProfile.profile_id, sceneId: "scene_focus", video });
  const playedAfterRecommendation = scoreVideoForScene(video, focusScene, techProfile, recommendedAgain, legacyEligibility).score;
  assert.equal(round(initial - recommended), 0.12);
  assert.equal(round(initial - played), 0.3);
  assert.equal(round(initial - playedAfterRecommendation), 0.3);
  assert.equal(recommendedAgain.last_recommended_by_scene.scene_focus, video.video_id);
});

test("脏数据、过期数据和重复视频不会进入候选", () => {
  const valid = structuredClone(items[0]);
  const duplicate = structuredClone(valid);
  const expired = { ...structuredClone(items[1]), availability: "expired" };
  const missingTags = structuredClone(items[2]);
  delete missingTags.ai_tags;
  const report = inspectContentPool(poolOf([valid, duplicate, expired, missingTags]));
  assert.equal(report.recommendableCount, 1);
  assert.equal(report.expiredCount, 1);
  assert.equal(report.invalidCount, 1);
  assert.equal(report.duplicateRows, 1);
  assert.ok(report.validationErrors.some((item) => item.errors.some((error) => error.code === "missing_tags")));
});

test("具有共同候选的不同内容池会因新增强候选改变排序", () => {
  const commonA = makeVideo("common-a", { topics: ["生活"], content_types: ["人声杂谈"], creator_styles: ["松弛闲聊"] });
  const commonB = makeVideo("common-b", { topics: ["科技"], content_types: ["知识讲解"], creator_styles: ["严谨理性"] });
  const ambientSpecial = makeVideo("ambient-special", { topics: ["白噪音", "环境音"], content_types: ["环境音"], creator_styles: ["温和陪伴"], information_density: "very_low", listenability: "very_high", visual_dependency: "very_low", emotional_intensity: "low", pace: "relaxed", suitable_scenes: ["scene_focus"] });
  const calmSpecial = makeVideo("calm-special", { topics: ["人文", "故事"], content_types: ["故事叙述"], creator_styles: ["温和陪伴"], listenability: "very_high", visual_dependency: "very_low", emotional_intensity: "low", pace: "relaxed" });
  const poolA = poolOf([commonA, commonB, ambientSpecial]);
  const poolB = poolOf([commonA, commonB, calmSpecial]);
  const topA = recommendForScene(sceneCards, poolA, "scene_focus", techProfile).top.video.video_id;
  const topB = recommendForScene(sceneCards, poolB, "scene_focus", techProfile).top.video.video_id;
  assert.equal(topA, "ambient-special");
  assert.notEqual(topA, topB);
});

test("同一受控池中用户和场景得到语义符合预期的排序", () => {
  const techVideo = makeVideo("tech-semantic", { topics: ["AI", "科技"], content_types: ["深度分析"], creator_styles: ["严谨理性"], information_density: "high" });
  const ambientVideo = makeVideo("ambient-semantic", { topics: ["白噪音", "环境音"], content_types: ["环境音"], creator_styles: ["温和陪伴"], information_density: "very_low", listenability: "very_high", visual_dependency: "very_low", emotional_intensity: "low", pace: "relaxed", suitable_scenes: ["scene_focus"] });
  const calmVideo = makeVideo("calm-semantic", { topics: ["历史", "人文"], content_types: ["故事叙述"], creator_styles: ["温和陪伴"], information_density: "low", listenability: "very_high", visual_dependency: "very_low", emotional_intensity: "low", pace: "relaxed" });
  const visualVideo = makeVideo("visual-semantic", { topics: ["影视", "娱乐"], content_types: ["影视解说", "高能混剪"], creator_styles: ["视觉表达"], information_density: "low", visual_dependency: "very_high", emotional_intensity: "high", pace: "fast" });
  const controlledPool = poolOf([techVideo, ambientVideo, calmVideo, visualVideo]);
  const techFocus = recommendForScene(sceneCards, controlledPool, "scene_focus", techProfile).top.video;
  const calmSleep = recommendForScene(sceneCards, controlledPool, "scene_sleep", calmProfile).top.video;
  const visualMatch = scoreVideoForScene(visualVideo, focusScene, visualProfile, null, legacyEligibility).breakdown.raw.userProfile;
  const visualToTechMatch = scoreVideoForScene(techVideo, focusScene, visualProfile, null, legacyEligibility).breakdown.raw.userProfile;
  assert.equal(techFocus.video_id, ambientVideo.video_id);
  assert.equal(calmSleep.video_id, calmVideo.video_id);
  assert.ok(visualMatch > visualToTechMatch);
  assert.equal(new Set([techFocus.video_id, calmSleep.video_id]).size, 2);
});

test("连续多轮推荐会利用推荐惩罚产生候选轮换", () => {
  let state = createEmptyFeedbackState(techProfile.profile_id);
  const ids = [];
  for (let round = 0; round < 5; round += 1) {
    const top = recommendForScene(sceneCards, contentPool, "scene_focus", techProfile, state, legacyEligibility).top;
    ids.push(top.video.video_id);
    state = recordRecommendation(state, { profileId: techProfile.profile_id, sceneId: "scene_focus", video: top.video });
  }
  assert.ok(new Set(ids).size >= 4, ids.join(", "));
});

function makeVideo(id, overrides = {}) {
  const tags = {
    topics: overrides.topics ?? ["AI"],
    content_types: overrides.content_types ?? ["深度分析"],
    creator_styles: overrides.creator_styles ?? ["严谨理性"],
    duration_bucket: "medium",
    information_density: overrides.information_density ?? "high",
    listenability: overrides.listenability ?? "high",
    listenability_score: 0.75,
    visual_dependency: overrides.visual_dependency ?? "low",
    emotional_intensity: overrides.emotional_intensity ?? "low",
    pace: overrides.pace ?? "steady",
    suitable_scenes: overrides.suitable_scenes ?? ["scene_focus"],
    taxonomy_version: "4.0"
  };
  return {
    video_id: id,
    title: overrides.title ?? id,
    up_name: overrides.up_name ?? "受控UP",
    url: `https://example.invalid/video/${id}`,
    cover_url: `https://example.invalid/covers/${id}.jpg`,
    duration_seconds: overrides.duration_seconds ?? 1800,
    source: "controlled_test",
    collected_at: "2026-07-09T10:00:00.000Z",
    published_at: "2026-07-08T10:00:00.000Z",
    basic_stats: { views: 100000, likes: 8000, favorites: 3000 },
    ai_tags: tags,
    summary: "受控测试视频。",
    quality_score: overrides.quality_score ?? 0.9,
    availability: overrides.availability ?? "available",
    _mock: { fixture_kind: "controlled", archetype_id: "controlled" }
  };
}

function poolOf(videos) {
  return { schema_version: "4.0", pool_id: "controlled", name: "受控池", generated_at: "2026-07-10T10:00:00.000Z", item_count: videos.length, items: videos };
}

function assertOrdinalPreferences(preferences) {
  for (const field of ["information_density", "minimum_listenability", "maximum_visual_dependency", "maximum_emotional_intensity"]) {
    assert.ok(ORDINAL_LEVELS.includes(preferences[field]), `${field}=${preferences[field]}`);
  }
}

function round(value) { return Math.round(value * 1000) / 1000; }
async function readJson(path) { return JSON.parse(await readFile(path, "utf8")); }
