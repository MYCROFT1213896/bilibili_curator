import test from "node:test";
import assert from "node:assert/strict";
import { applyFeedbackToProfile } from "../src/user-memory/feedback-applier.mjs";
import { setManualWeight } from "../src/user-memory/profile-schema.mjs";

test("同一 dislike 应用十次只降低一次", () => {
  const state = feedbackState("dislike");
  let profile = legacyProfile();
  let totalApplied = 0;
  for (let index = 0; index < 10; index += 1) {
    const result = applyFeedbackToProfile(profile, state, { now: `2026-07-21T00:00:${String(index).padStart(2, "0")}Z` });
    profile = result.profile;
    totalApplied += result.appliedCount;
  }
  assert.equal(totalApplied, 1);
  assert.equal(profile.feedback_adjustments.topics.科技, -0.15);
  assert.equal(profile.interest_weights.topics.科技, 0.65);
  assert.equal(profile.profile_metadata.applied_feedback_ids.length, 1);
});

test("like 改为 dislike 会撤销旧奖励，手动覆盖仍保持最高优先", () => {
  let profile = applyFeedbackToProfile(legacyProfile(), feedbackState("like")).profile;
  assert.equal(profile.interest_weights.topics.科技, 0.85);
  profile = setManualWeight(profile, "topics", "科技", 0.92);
  profile = applyFeedbackToProfile(profile, feedbackState("dislike")).profile;
  assert.equal(profile.feedback_adjustments.topics.科技, -0.15);
  assert.equal(profile.interest_weights.topics.科技, 0.92);
});

test("not_fit_scene 只形成场景惩罚摘要，不改变全局权重", () => {
  const state = feedbackState(null);
  state.videos.BV1.scene_feedback.scene_sleep = "not_fit_scene";
  const result = applyFeedbackToProfile(legacyProfile(), state);
  assert.equal(result.profile.interest_weights.topics.科技, 0.8);
  assert.equal(result.profile.profile_metadata.scene_penalties.scene_sleep.sample_count, 1);
});

test("大量负反馈饱和后撤销一条仍按剩余当前状态重算", () => {
  const state = feedbackState("dislike");
  for (let index = 2; index <= 8; index += 1) state.videos[`BV${index}`] = structuredClone(state.videos.BV1);
  let profile = applyFeedbackToProfile(legacyProfile(), state).profile;
  assert.equal(profile.feedback_adjustments.topics.科技, -1);
  delete state.videos.BV8;
  profile = applyFeedbackToProfile(profile, state).profile;
  assert.equal(profile.feedback_adjustments.topics.科技, -1);
  for (let index = 4; index <= 7; index += 1) delete state.videos[`BV${index}`];
  profile = applyFeedbackToProfile(profile, state).profile;
  assert.equal(profile.feedback_adjustments.topics.科技, -0.45);
});

function feedbackState(action) {
  return {
    schema_version: "3.0", profile_id: "profile_test", recommendation_round: 1, last_recommended_by_scene: {},
    videos: {
      BV1: {
        content_feedback: action, scene_feedback: {},
        signals: { topics: ["科技"], content_types: ["深度分析"], creator_styles: ["严谨理性"] }
      }
    }
  };
}

function legacyProfile() {
  return {
    schema_version: "2.0", profile_id: "profile_test", name: "测试画像", description: "测试",
    interest_weights: { topics: { 科技: 0.8, AI: 0.6 }, content_types: { 深度分析: 0.7 }, creator_styles: { 严谨理性: 0.9 } },
    consumption_preferences: { duration_minutes: { min: 10, max: 60 }, information_density: "medium", minimum_listenability: "low", maximum_visual_dependency: "high", maximum_emotional_intensity: "high", pace: ["steady"] },
    creator_affinity: {}, avoidance: { topics: [], content_types: [], creator_styles: [], blocked_creators: [] }, exploration: { novelty_strength: 0.3, unfamiliar_creator_bonus: 0.05 }
  };
}
