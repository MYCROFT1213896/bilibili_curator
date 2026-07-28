import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseWeeklyProfileArgs } from "../scripts/weekly-profile-refresh.mjs";
import { parseProfileManagerArgs } from "../tools/manage-user-profile.mjs";
import { renderProfile } from "../src/user-memory/profile-visualizer.mjs";

test("画像 CLI 支持查看、编辑、回避和删除确认参数", () => {
  assert.equal(parseProfileManagerArgs([]).command, "show");
  assert.deepEqual(parseProfileManagerArgs(["set", "--group", "topics", "--key", "科技", "--weight", "0.8"]).weight, 0.8);
  assert.equal(parseProfileManagerArgs(["delete", "--confirm-delete"]).confirmDelete, true);
  assert.throws(() => parseProfileManagerArgs(["set", "--group", "topics", "--key", "科技", "--weight", "2"]), /0 到 1/);
});

test("画像面板清楚展示四层权重、主题层级树和交叉口味", () => {
  const output = renderProfile(profile());
  assert.match(output, /长期\s+短期\s+反馈\s+手动\s+生效/);
  assert.match(output, /主题偏好/);
  assert.match(output, /时长偏好/);
  assert.match(output, /主题层级视图/);
  assert.match(output, /科技/);
  assert.match(output, /└─ AI/);
  assert.match(output, /交叉口味画像/);
  assert.match(output, /严肃学习/);
});

test("每周刷新要求显式授权，launchd 模板安排周日凌晨且不含密钥", async () => {
  assert.equal(parseWeeklyProfileArgs(["--confirm-send", "--local-only"]).confirmSend, true);
  assert.throws(() => parseWeeklyProfileArgs(["--unknown"]), /不支持/);
  const template = await readFile(resolve("scripts/weekly-profile-refresh.plist.template"), "utf8");
  assert.match(template, /<key>Weekday<\/key>\s*<integer>1<\/integer>/);
  assert.match(template, /<key>Hour<\/key>\s*<integer>0<\/integer>/);
  assert.doesNotMatch(template, /OPENAI_API_KEY|Cookie|Token/);
});

function profile() {
  return {
    schema_version: "3.0", profile_id: "profile_test", name: "测试画像", description: "测试",
    long_term_weights: { topics: { 科技: 0.8, AI: 0.7 }, content_types: { 深度分析: 0.7 }, creator_styles: { 严谨理性: 0.9 } },
    short_term_weights: { topics: { 科技: 0.6 }, content_types: {}, creator_styles: {} },
    feedback_adjustments: { topics: { 科技: -0.15 }, content_types: {}, creator_styles: {} },
    manual_overrides: { topics: {}, content_types: {}, creator_styles: {} },
    interest_weights: { topics: { 科技: 0.59, AI: 0.7 }, content_types: { 深度分析: 0.7 }, creator_styles: { 严谨理性: 0.9 } },
    taste_profiles: [{ taste_id: "serious_learning", label: "严肃学习", weight: 0.8 }],
    consumption_preferences: { duration_minutes: { min: 10, max: 60 }, information_density: "medium", minimum_listenability: "low", maximum_visual_dependency: "high", maximum_emotional_intensity: "high", pace: ["steady"] },
    creator_affinity: {}, avoidance: { topics: [], content_types: [], creator_styles: [], blocked_creators: [] }, exploration: { novelty_strength: 0.3, unfamiliar_creator_bonus: 0.05 },
    profile_metadata: { last_generated_at: "2026-07-21T00:00:00Z", data_sources: ["watch_history"], watch_history_count: 1, short_term_window_days: 30, generation_cost_usd: 0, applied_feedback_ids: [], edit_history: [] }
  };
}
