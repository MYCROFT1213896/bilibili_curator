import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const cliPath = resolve("demo/cli.mjs");
const stateDirectories = [];

test.after(async () => {
  await Promise.all(stateDirectories.map((path) => rm(path, { recursive: true, force: true })));
});

test("帮助信息包含场景、画像和反馈说明", async () => {
  const { stdout } = await runCli(["--help"]);
  assert.match(stdout, /真实 B站内容池/);
  assert.match(stdout, /commute \/ scene_commute/);
  assert.match(stdout, /like\s+喜欢/);
  assert.match(stdout, /eligibility-mode/);
});

test("CLI 可显式启用 TASK-012 严格资格策略", async () => {
  const stateDir = await makeStateDirectory();
  const { stdout } = await runCli([
    "--profile", "tech",
    "--scene", "commute",
    "--eligibility-mode", "realtime-hard-v2"
  ], stateDir);
  assert.match(stdout, /推荐：.+/);
  assert.match(stdout, /候选：1[0-9] 条/);
});

test("三种用户画像与四种场景的 12 种组合均返回 Top 1 和 20 条候选", async () => {
  const stateDir = await makeStateDirectory();
  for (const profile of ["tech", "calm", "visual"]) {
    for (const scene of ["commute", "sleep", "focus", "radio"]) {
      const { stdout } = await runCli(["--profile", profile, "--scene", scene], stateDir);
      assert.match(stdout, /推荐：.+/);
      assert.match(stdout, /候选：20 条/);
    }
  }
});

test("六种反馈动作可写入画像独立状态，reset 可清空", async () => {
  const stateDir = await makeStateDirectory();
  for (const action of ["dislike", "skip", "not_fit_scene", "later", "played"]) {
    const feedback = await runCli(["--profile", "tech", "--scene", "focus", "--feedback", action], stateDir);
    assert.match(feedback.stdout, new RegExp(`已记录反馈：${action}`));
    await runCli(["--profile", "tech", "--reset"], stateDir);
  }

  const feedback = await runCli(["--profile", "tech", "--scene", "focus", "--feedback", "like"], stateDir);
  assert.match(feedback.stdout, /已记录反馈：like/);

  const statePath = resolve(stateDir, ".feedback-state.profile_tech_analyst.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  assert.ok(Object.values(state.videos).some((video) => video.content_feedback === "like"));

  const reset = await runCli(["--profile", "tech", "--reset"], stateDir);
  assert.match(reset.stdout, /已重置用户/);
  const resetState = JSON.parse(await readFile(statePath, "utf8"));
  assert.deepEqual(resetState.videos, {});
  assert.equal(resetState.recommendation_round, 0);
});

test("损坏的反馈状态会降级为空状态并继续推荐", async () => {
  const stateDir = await makeStateDirectory();
  await writeFile(resolve(stateDir, ".feedback-state.profile_calm_listener.json"), "{broken", "utf8");
  const result = await runCli(["--profile", "calm", "--scene", "sleep"], stateDir);
  assert.match(result.stderr, /将使用空状态继续推荐/);
  assert.match(result.stdout, /推荐：.+/);
});

test("CLI 的 like/dislike 反馈会立即写入 Profile v3", async () => {
  const stateDir = await makeStateDirectory();
  const profilePath = resolve(stateDir, "user-profiles.json");
  await writeFile(profilePath, await readFile(resolve("data/user-profiles.json"), "utf8"), "utf8");
  await runCli(["--profile", "tech", "--scene", "focus"], stateDir, profilePath);
  await runCli(["--profile", "tech", "--scene", "focus", "--feedback", "dislike"], stateDir, profilePath);
  const profiles = JSON.parse(await readFile(profilePath, "utf8"));
  const profile = profiles.find((item) => item.profile_id === "profile_tech_analyst");
  assert.equal(profile.schema_version, "3.0");
  assert.ok(Object.values(profile.feedback_adjustments.topics).some((value) => value === -0.15));
});

test("未知参数和无效反馈返回失败状态与明确提示", async () => {
  await assert.rejects(runCli(["--unknown"]), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /不支持的参数/);
    return true;
  });
  await assert.rejects(runCli(["--feedback", "maybe"]), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /不支持的反馈动作/);
    return true;
  });
});

async function makeStateDirectory() {
  const path = await mkdtemp(resolve(tmpdir(), "bilibili-curator-test-"));
  stateDirectories.push(path);
  return path;
}

function runCli(args, stateDir = undefined, profilePath = undefined) {
  const env = { ...process.env, BILIBILI_CURATOR_ELIGIBILITY_MODE: "legacy-v1" };
  if (stateDir) env.BILIBILI_CURATOR_STATE_DIR = stateDir;
  if (profilePath) env.BILIBILI_CURATOR_PROFILE_PATH = profilePath;
  return execFileAsync(process.execPath, [cliPath, ...args], {
    cwd: resolve("."),
    env,
    encoding: "utf8",
    timeout: 15_000
  });
}
