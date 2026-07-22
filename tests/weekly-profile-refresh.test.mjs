import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

test("每周刷新在本地模式完成快照、Profile v3、缓存和变化报告", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "weekly-profile-test-"));
  try {
    const profilePath = resolve(directory, "profiles.json");
    const historyPath = resolve(directory, "watch-history.json");
    const snapshotDir = resolve(directory, "snapshots");
    const cachePath = resolve(directory, "cache.json");
    await writeFile(profilePath, JSON.stringify([legacyProfile()]), "utf8");
    await writeFile(historyPath, JSON.stringify([
      { bvid: "BV1TEST00001", title: "AI 教程", author_name: "测试UP", tag_name: "科技", view_at: 1_753_046_400, duration: 600, progress: 500, is_fav: 1 }
    ]), "utf8");
    const { stdout } = await execFileAsync(process.execPath, [
      resolve("scripts/weekly-profile-refresh.mjs"), "--confirm-send", "--local-only", "--force",
      `--history=${historyPath}`, `--output=${profilePath}`, `--snapshot-dir=${snapshotDir}`,
      `--cache=${cachePath}`, "--profile=profile_real_user", "--now=2026-07-21T00:00:00Z"
    ], { cwd: resolve("."), encoding: "utf8", timeout: 15_000 });
    assert.match(stdout, /画像刷新成功/);
    const profile = JSON.parse(await readFile(profilePath, "utf8"))[0];
    assert.equal(profile.schema_version, "3.0");
    assert.equal(profile.profile_metadata.watch_history_count, 1);
    assert.equal(profile.profile_metadata.generation_source, "local-fallback-v1");
    assert.ok(JSON.parse(await readFile(resolve(snapshotDir, "2026-W30.json"), "utf8")));
    assert.ok(JSON.parse(await readFile(resolve(snapshotDir, "2026-W30-changes.json"), "utf8")));
    assert.deepEqual(JSON.parse(await readFile(cachePath, "utf8")), {});
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function legacyProfile() {
  return {
    schema_version: "2.0", profile_id: "profile_real_user", name: "真实用户画像", description: "旧画像",
    interest_weights: { topics: { 科技: 0.8 }, content_types: { 教程: 0.7 }, creator_styles: { 严谨理性: 0.7 } },
    consumption_preferences: { duration_minutes: { min: 10, max: 60 }, information_density: "medium", minimum_listenability: "low", maximum_visual_dependency: "high", maximum_emotional_intensity: "high", pace: ["steady"] },
    creator_affinity: {}, avoidance: { topics: [], content_types: [], creator_styles: [], blocked_creators: [] }, exploration: { novelty_strength: 0.3, unfamiliar_creator_bonus: 0.05 }
  };
}
