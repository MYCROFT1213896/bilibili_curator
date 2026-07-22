import test from "node:test";
import assert from "node:assert/strict";
import {
  composeInterestWeights, maxInterestChange, migrateProfileToV3, setManualWeight, validateProfileV3
} from "../src/user-memory/profile-schema.mjs";

test("Profile v2 迁移到 v3 后兼容权重完全不变", () => {
  const legacy = legacyProfile();
  const profile = migrateProfileToV3(legacy, { now: "2026-07-21T00:00:00.000Z" });
  assert.equal(profile.schema_version, "3.0");
  assert.deepEqual(profile.interest_weights, legacy.interest_weights);
  assert.deepEqual(profile.long_term_weights, legacy.interest_weights);
  assert.deepEqual(validateProfileV3(profile), []);
});

test("合成优先级为手动覆盖、反馈增量、长短期基础值", () => {
  const profile = migrateProfileToV3(legacyProfile());
  profile.long_term_weights.topics.科技 = 0.8;
  profile.short_term_weights.topics.科技 = 0.4;
  profile.feedback_adjustments.topics.科技 = -0.15;
  profile.interest_weights = composeInterestWeights(profile);
  assert.equal(profile.interest_weights.topics.科技, 0.53);

  const edited = setManualWeight(profile, "topics", "科技", 0.95, { now: "2026-07-21T01:00:00Z" });
  assert.equal(edited.interest_weights.topics.科技, 0.95);
  assert.equal(edited.profile_metadata.edit_history.at(-1).by, "user");
});

test("断崖检测报告最大变化字段，词表外手动编辑被拒绝", () => {
  const before = migrateProfileToV3(legacyProfile());
  const after = structuredClone(before);
  after.interest_weights.topics.科技 = 0.1;
  assert.deepEqual(maxInterestChange(before, after), { maximum: 0.7, field: "topics.科技" });
  assert.throws(() => setManualWeight(before, "topics", "不存在", 0.2), /词表外/);
});

export function legacyProfile() {
  return {
    schema_version: "2.0", profile_id: "profile_test", name: "测试画像", description: "测试",
    interest_weights: {
      topics: { 科技: 0.8, AI: 0.6 }, content_types: { 深度分析: 0.7 }, creator_styles: { 严谨理性: 0.9 }
    },
    consumption_preferences: {
      duration_minutes: { min: 10, max: 60 }, information_density: "medium", minimum_listenability: "low",
      maximum_visual_dependency: "high", maximum_emotional_intensity: "high", pace: ["steady"]
    },
    creator_affinity: {}, avoidance: { topics: [], content_types: [], creator_styles: [], blocked_creators: [] },
    exploration: { novelty_strength: 0.3, unfamiliar_creator_bonus: 0.05 }
  };
}
