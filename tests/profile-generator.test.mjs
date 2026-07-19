import test from "node:test";
import assert from "node:assert/strict";
import { generateUserProfile, parseProfileArgs, sanitizeUserData, validateGeneratedProfile } from "../tools/generate-user-profile.mjs";

const userData = {
  followed_ups: [{ name: "AI科技UP", video_titles: ["Agent 编程教程", "VFX 工作流"] }],
  favorited_videos: [{ title: "大模型入门", up_name: "AI科技UP", category: "科技" }]
};

test("画像生成器输出完整 schema、归一化权重且 avoidance 默认空", async () => {
  const client = {
    model: "gpt-5.6-terra",
    async generateStructured() {
      return { model: this.model, data: llmProfile() };
    }
  };
  const { profile, generationStatus } = await generateUserProfile(userData, { client, now: "2026-07-20T00:00:00.000Z" });
  assert.equal(generationStatus, "llm-v1");
  assert.equal(profile.schema_version, "2.0");
  assert.equal(profile.interest_weights.topics.AI, 1);
  assert.equal(profile.interest_weights.topics.科技, 0.8);
  assert.deepEqual(profile.avoidance, { topics: [], content_types: [], creator_styles: [], blocked_creators: [] });
  assert.ok(profile.consumption_preferences);
  assert.ok(profile.exploration);
  assert.deepEqual(validateGeneratedProfile(profile), []);
});

test("只有显式传入的 avoidance 会进入画像", async () => {
  const client = { model: "test", generateStructured: async () => ({ data: llmProfile() }) };
  const { profile } = await generateUserProfile(userData, {
    client,
    avoidance: { topics: ["搞笑"], content_types: ["高能混剪"] }
  });
  assert.deepEqual(profile.avoidance.topics, ["搞笑"]);
  assert.deepEqual(profile.avoidance.content_types, ["高能混剪"]);
  await assert.rejects(() => generateUserProfile(userData, { client, avoidance: { topics: ["不存在"] } }), /词表外/);
});

test("LLM 失败时使用本地保守降级且仍兼容画像 schema", async () => {
  const client = { model: "test", generateStructured: async () => { throw new Error("controlled"); } };
  const { profile, generationStatus } = await generateUserProfile(userData, { client });
  assert.equal(generationStatus, "local-fallback-v1");
  assert.ok(profile.interest_weights.topics.AI > 0);
  assert.deepEqual(validateGeneratedProfile(profile), []);
});

test("输入只保留允许字段，并拒绝空数据和无效 CLI 参数", () => {
  const sanitized = sanitizeUserData({
    followed_ups: [{ name: " UP ", uid: "secret", video_titles: [" 标题 "] }],
    favorited_videos: [{ title: "收藏", up_name: "作者", category: "科技", cookie: "secret" }]
  });
  assert.deepEqual(Object.keys(sanitized.followed_ups[0]), ["name", "video_titles"]);
  assert.deepEqual(Object.keys(sanitized.favorited_videos[0]), ["title", "up_name", "category"]);
  assert.throws(() => sanitizeUserData({ followed_ups: [], favorited_videos: [] }), /不能同时为空/);
  assert.equal(parseProfileArgs(["--confirm-send", "--avoidance=a.json"]).confirmSend, true);
  assert.throws(() => parseProfileArgs(["--unknown"]), /不支持/);
});

function llmProfile() {
  return {
    name: "真实用户画像", description: "偏好 AI、编程和视觉特效。",
    topics: [{ name: "AI", weight: 1.2 }, { name: "科技", weight: 0.8 }, { name: "AI", weight: 0.9 }],
    content_types: [{ name: "教程", weight: 0.9 }, { name: "深度分析", weight: 0.8 }],
    creator_styles: [{ name: "严谨理性", weight: 0.9 }],
    duration_minutes: { min: 10, max: 80 }, information_density: "high", minimum_listenability: "medium",
    maximum_visual_dependency: "high", maximum_emotional_intensity: "medium", pace: ["steady"],
    novelty_strength: 0.3, unfamiliar_creator_bonus: 0.05, reasoning: "关注与收藏集中在 AI 教程。"
  };
}
