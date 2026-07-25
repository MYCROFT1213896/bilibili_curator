import test from "node:test";
import assert from "node:assert/strict";
import {
  createEmptyFeedbackState,
  DEFAULT_USER_PROFILE,
  ELIGIBILITY_MODES,
  evaluateEligibility
} from "../src/recommendation-core/recommender.mjs";
import { prepareRecommendation } from "../src/harness/harness-service.mjs";

const scene = {
  schema_version: "2.0",
  scene_id: "scene_stage1_strict",
  name: "阶段 1 无屏幕场景",
  short_description: "用于验证统一实时硬约束。",
  context: {
    attention_mode: "background",
    screen_availability: "none",
    desired_outcome: "accompanied"
  },
  preferences: {
    topics: { 人文: 1 },
    content_types: { 故事叙述: 1 },
    creator_styles: { 温和陪伴: 1 },
    duration_minutes: { min: 10, max: 60 },
    information_density: "medium",
    minimum_listenability: "high",
    maximum_visual_dependency: "low",
    maximum_emotional_intensity: "medium",
    pace: ["relaxed", "steady"]
  },
  hard_constraints: {
    excluded_topics: ["电竞"],
    excluded_content_types: ["游戏实况"],
    minimum_quality: 0.6
  },
  ranking_weights: {
    user_profile: 0.3,
    scene_fit: 0.4,
    quality: 0.15,
    freshness: 0.05,
    novelty: 0.1
  }
};

const profile = {
  ...structuredClone(DEFAULT_USER_PROFILE),
  profile_id: "profile_stage1"
};

test("realtime-hard-v2 覆盖内容、场景、全局屏蔽和反馈硬约束", () => {
  const cases = [
    ["content_unavailable", { availability: "expired" }],
    ["non_video_or_ad", { is_ad: true }],
    ["scene_duration_out_of_range", { duration_seconds: 5 * 60 }],
    ["scene_excluded_topic", {}, { topics: ["电竞"] }],
    ["scene_excluded_content_type", {}, { content_types: ["游戏实况"] }],
    ["scene_quality_below_minimum", { quality_score: 0.59 }],
    ["listenability_below_minimum", {}, { listenability: "medium" }],
    ["visual_dependency_above_maximum", {}, { visual_dependency: "high" }]
  ];

  for (const [expectedCode, videoPatch, tagPatch] of cases) {
    const video = makeVideo(expectedCode, videoPatch, tagPatch);
    const result = evaluateEligibility(video, scene, profile);
    assert.equal(result.eligible, false, expectedCode);
    assert.equal(result.code, expectedCode, expectedCode);
  }

  const blocked = makeVideo("blocked");
  const blockedProfile = structuredClone(profile);
  blockedProfile.avoidance.blocked_creators = [blocked.up_name];
  assert.equal(evaluateEligibility(blocked, scene, blockedProfile).code, "globally_blocked_creator");

  const disliked = makeVideo("disliked");
  const dislikedState = createEmptyFeedbackState(profile.profile_id);
  dislikedState.videos[disliked.video_id] = { content_feedback: "dislike" };
  assert.equal(evaluateEligibility(disliked, scene, profile, dislikedState).code, "user_disliked");

  const notFit = makeVideo("not-fit");
  const notFitState = createEmptyFeedbackState(profile.profile_id);
  notFitState.videos[notFit.video_id] = { scene_feedback: { [scene.scene_id]: "not_fit_scene" } };
  assert.equal(evaluateEligibility(notFit, scene, profile, notFitState).code, "scene_feedback_not_fit");

  const saved = makeVideo("saved");
  const savedState = createEmptyFeedbackState(profile.profile_id);
  savedState.videos[saved.video_id] = { delivery_status: "saved" };
  assert.equal(evaluateEligibility(saved, scene, profile, savedState).code, "delivery_saved");

  const skipped = makeVideo("skipped");
  const skippedState = createEmptyFeedbackState(profile.profile_id);
  skippedState.videos[skipped.video_id] = { delivery_status: "skipped", skip_remaining: 1 };
  assert.equal(evaluateEligibility(skipped, scene, profile, skippedState).code, "delivery_skip_suppressed");
});

test("无屏幕场景不让低置信度音频条件通过；可看屏幕时保留为软偏好", () => {
  const lowConfidence = makeVideo("low-confidence", {}, {}, {
    listenability: "low_confidence",
    visual_dependency: "known"
  });
  const strict = evaluateEligibility(lowConfidence, scene, profile);
  assert.equal(strict.eligible, false);
  assert.equal(strict.code, "listenability_review_required");

  const visualUnknown = makeVideo("visual-unknown", {}, {}, {
    listenability: "known",
    visual_dependency: "unknown"
  });
  assert.equal(evaluateEligibility(visualUnknown, scene, profile).code, "visual_dependency_review_required");

  const occasionalScreenScene = structuredClone(scene);
  occasionalScreenScene.scene_id = "scene_stage1_occasional";
  occasionalScreenScene.context.screen_availability = "occasional";
  const weakAudio = makeVideo("weak-audio", {}, {
    listenability: "very_low",
    visual_dependency: "very_high"
  });
  assert.equal(evaluateEligibility(weakAudio, occasionalScreenScene, profile).eligible, true);
});

test("Path A、Path B、Hermes 候选和回退只来自同一严格资格快照", () => {
  const videos = [
    makeVideo("valid-a"),
    makeVideo("valid-b", {}, { topics: ["故事"] }),
    makeVideo("bad-duration", { duration_seconds: 5 * 60 }),
    makeVideo("bad-topic", {}, { topics: ["电竞"] }),
    makeVideo("bad-type", {}, { content_types: ["游戏实况"] }),
    makeVideo("bad-listenability", {}, { listenability: "low" }),
    makeVideo("bad-visual", {}, { visual_dependency: "high" })
  ];
  const prepared = prepareRecommendation({
    sceneCards: [scene],
    contentPool: poolOf(videos),
    sceneId: scene.scene_id,
    userProfile: profile,
    referenceTime: "2026-07-24T08:00:00.000Z",
    createdAt: "2026-07-24T08:00:00.000Z",
    requestId: "req_task012_stage1"
  });

  const eligibleIds = new Set(prepared.sharedEligibleIds);
  assert.deepEqual(eligibleIds, new Set(["valid-a", "valid-b"]));
  assert.equal(prepared.response.shared_eligible.policy_version, ELIGIBILITY_MODES.REALTIME_HARD);
  assert.equal(prepared.response.versions.eligibility_policy, ELIGIBILITY_MODES.REALTIME_HARD);
  assert.ok(prepared.response.path_b.top_10.every((candidate) => eligibleIds.has(candidate.video_id)));
  assert.ok(prepared.response.path_a.baseline_top_5.every((candidate) => eligibleIds.has(candidate.video_id)));
  assert.ok(eligibleIds.has(prepared.response.path_a.baseline_top_1.video_id));
  assert.ok(Object.keys(prepared.ledgerSnapshot.candidate_video_index).every((videoId) => eligibleIds.has(videoId)));

  for (const videoId of eligibleIds) {
    const video = videos.find((item) => item.video_id === videoId);
    const tags = video.ai_tags;
    assert.ok(["high", "very_high"].includes(tags.listenability));
    assert.ok(["very_low", "low"].includes(tags.visual_dependency));
    assert.equal(tags.tagging_metadata.field_confidence.listenability, "known");
    assert.equal(tags.tagging_metadata.field_confidence.visual_dependency, "known");
  }
});

test("legacy-v1 功能开关继续提供旧 Path B，同时明确记录降级策略", () => {
  const legacyOnlyVideos = Array.from({ length: 12 }, (_, index) => makeVideo(`legacy-${index}`, {
    duration_seconds: 5 * 60
  }, {
    listenability: "low",
    visual_dependency: "high"
  }));
  const strict = prepareRecommendation({
    sceneCards: [scene],
    contentPool: poolOf(legacyOnlyVideos),
    sceneId: scene.scene_id,
    userProfile: profile
  }).response;
  assert.equal(strict.path_b.top_10.length, 0);

  const legacy = prepareRecommendation({
    sceneCards: [scene],
    contentPool: poolOf(legacyOnlyVideos),
    sceneId: scene.scene_id,
    userProfile: profile,
    eligibilityMode: ELIGIBILITY_MODES.LEGACY
  }).response;
  assert.equal(legacy.path_b.top_10.length, 10);
  assert.equal(legacy.shared_eligible.policy_version, ELIGIBILITY_MODES.LEGACY);
  assert.ok(legacy.warnings.some((warning) => warning.includes("legacy-v1")));
});

function makeVideo(videoId, videoPatch = {}, tagPatch = {}, confidencePatch = {}) {
  return {
    video_id: videoId,
    title: `测试视频 ${videoId}`,
    up_name: "测试创作者",
    url: `https://example.invalid/video/${videoId}`,
    duration_seconds: 30 * 60,
    source: "controlled_test",
    collected_at: "2026-07-24T07:00:00.000Z",
    published_at: "2026-07-23T07:00:00.000Z",
    basic_stats: { views: 100_000, likes: 5_000, favorites: 1_500 },
    ai_tags: {
      taxonomy_version: "4.0",
      topics: ["人文"],
      content_types: ["故事叙述"],
      creator_styles: ["温和陪伴"],
      duration_bucket: "long",
      information_density: "medium",
      listenability: "high",
      listenability_score: 0.75,
      visual_dependency: "low",
      emotional_intensity: "low",
      pace: "steady",
      suitable_scenes: [scene.scene_id],
      ...tagPatch,
      tagging_metadata: {
        field_confidence: {
          topics: "known",
          content_types: "known",
          creator_styles: "known",
          duration_bucket: "known",
          information_density: "known",
          listenability: "known",
          visual_dependency: "known",
          emotional_intensity: "known",
          pace: "known",
          suitable_scenes: "known",
          ...confidencePatch
        }
      }
    },
    summary: "阶段 1 统一硬约束测试视频。",
    quality_score: 0.8,
    availability: "available",
    ...videoPatch
  };
}

function poolOf(items) {
  return {
    schema_version: "4.0",
    pool_id: "task012-stage1-controlled",
    name: "TASK-012 阶段 1 受控池",
    generated_at: "2026-07-24T07:00:00.000Z",
    item_count: items.length,
    items
  };
}
