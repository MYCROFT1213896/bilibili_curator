import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  buildProfileChangeReport, deleteProfileData, readProfiles, snapshotProfiles, updateProfile, upsertProfile
} from "../src/user-memory/profile-store.mjs";
import { maxInterestChange, migrateProfileToV3, setManualWeight, validateProfileV3 } from "../src/user-memory/profile-schema.mjs";

const temporaryDirectories = [];
test.after(async () => Promise.all(temporaryDirectories.map((path) => rm(path, { recursive: true, force: true }))));

test("Profile Store 原子更新并写每周快照", async () => {
  const directory = await temporaryDirectory();
  const profilePath = resolve(directory, "profiles.json");
  await writeFile(profilePath, JSON.stringify([legacyProfile()]), "utf8");
  const updated = await updateProfile(profilePath, "profile_test", (profile) => setManualWeight(profile, "topics", "科技", 0.9));
  assert.equal(updated.profile.interest_weights.topics.科技, 0.9);
  assert.equal((await readProfiles(profilePath))[0].schema_version, "3.0");
  const snapshot = await snapshotProfiles(updated.profiles, { historyDir: resolve(directory, "history"), now: "2026-07-21T00:00:00Z" });
  assert.match(snapshot, /2026-W30\.json$/);
  assert.equal(JSON.parse(await readFile(snapshot, "utf8"))[0].profile_id, "profile_test");
});

test("全量重算变化超过0.5时拒绝覆盖，旧文件保持不变", async () => {
  const directory = await temporaryDirectory();
  const profilePath = resolve(directory, "profiles.json");
  await writeFile(profilePath, JSON.stringify([legacyProfile()]), "utf8");
  const before = await readFile(profilePath, "utf8");
  const changed = migrateProfileToV3(legacyProfile());
  changed.long_term_weights.topics = { 游戏: 1 };
  changed.short_term_weights.topics = {};
  changed.interest_weights = { ...changed.interest_weights, topics: { 游戏: 1 } };
  await assert.rejects(() => upsertProfile(profilePath, changed), (error) => error.code === "profile_cliff_detected");
  assert.equal(await readFile(profilePath, "utf8"), before);
});

test("口味突变参与断崖保护，变化报告记录口味增减和层级覆盖", () => {
  const before = migrateProfileToV3({
    ...legacyProfile(),
    taste_profiles: [{ taste_id: "serious_learning", label: "错误标签会被规范化", weight: 0.9 }]
  });
  const after = migrateProfileToV3({
    ...legacyProfile(),
    interest_weights: { ...legacyProfile().interest_weights, topics: { 科技: 0.8, AI: 0.7 } },
    taste_profiles: [{ taste_id: "life_healing", label: "生活治愈", weight: 0.9 }]
  });
  after.long_term_weights.topics.AI = 0.7;
  after.interest_weights.topics.AI = 0.7;
  assert.deepEqual(validateProfileV3(after), []);
  assert.equal(before.taste_profiles[0].label, "严肃学习");
  assert.equal(maxInterestChange(before, after).field, "taste_profiles.serious_learning");

  const report = buildProfileChangeReport([before], [after], { now: "2026-07-23T00:00:00Z" }).profiles[0];
  assert.deepEqual(report.taste_profiles.map((item) => [item.taste_id, item.delta]), [
    ["serious_learning", -0.9],
    ["life_healing", 0.9]
  ]);
  assert.equal(report.hierarchy_coverage.levels, 2);
  assert.equal(report.hierarchy_coverage.level_2_child_tags, 1);
  assert.equal(report.hierarchy_coverage.level_1_parent_groups, 1);
});

test("删除画像同时清理反馈文件和历史快照中的对应记录", async () => {
  const directory = await temporaryDirectory();
  const profilePath = resolve(directory, "profiles.json");
  const feedbackPath = resolve(directory, ".feedback-state.profile_test.json");
  const historyDir = resolve(directory, "history");
  const profiles = [legacyProfile(), { ...legacyProfile(), profile_id: "profile_keep" }];
  await writeFile(profilePath, JSON.stringify(profiles), "utf8");
  await writeFile(feedbackPath, "{}", "utf8");
  await snapshotProfiles(profiles, { historyDir, now: "2026-07-21T00:00:00Z" });
  const result = await deleteProfileData({ profilePath, profileId: "profile_test", feedbackPath, historyDir });
  assert.equal(result.remainingProfiles, 1);
  assert.deepEqual((await readProfiles(profilePath)).map((item) => item.profile_id), ["profile_keep"]);
  const snapshot = JSON.parse(await readFile(resolve(historyDir, "2026-W30.json"), "utf8"));
  assert.deepEqual(snapshot.map((item) => item.profile_id), ["profile_keep"]);
});

async function temporaryDirectory() {
  const path = await mkdtemp(resolve(tmpdir(), "profile-store-test-"));
  temporaryDirectories.push(path);
  return path;
}

function legacyProfile() {
  return {
    schema_version: "2.0", profile_id: "profile_test", name: "测试", description: "测试",
    interest_weights: { topics: { 科技: 0.8 }, content_types: { 深度分析: 0.7 }, creator_styles: { 严谨理性: 0.9 } },
    consumption_preferences: { duration_minutes: { min: 10, max: 60 }, information_density: "medium", minimum_listenability: "low", maximum_visual_dependency: "high", maximum_emotional_intensity: "high", pace: ["steady"] },
    creator_affinity: {}, avoidance: { topics: [], content_types: [], creator_styles: [], blocked_creators: [] }, exploration: { novelty_strength: 0.3, unfamiliar_creator_bonus: 0.05 }
  };
}
