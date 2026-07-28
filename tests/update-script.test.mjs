import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { funnelOptionsFromEnv, parseUpdateArgs, regressionTestEnvironment, runUpdate } from "../scripts/update-content-pool.mjs";
import { FakeBilibiliClient } from "./helpers/fake-bilibili.mjs";

const tempDirectories = [];
const profiles = JSON.parse(await readFile(new URL("../data/user-profiles.json", import.meta.url), "utf8"));
const now = "2026-07-19T07:00:00.000Z";

test.after(async () => {
  await Promise.all(tempDirectories.map((path) => rm(path, { recursive: true, force: true })));
});

test("命令行参数支持 dry-run、no-backup 和 profile", () => {
  assert.deepEqual(parseUpdateArgs(["--dry-run", "--no-backup", "--profile=profile_tech_analyst"]), {
    dryRun: true,
    noBackup: true,
    profileId: "profile_tech_analyst",
    shadowOutput: null,
    help: false
  });
  assert.equal(
    parseUpdateArgs(["--dry-run", "--shadow-output=.runtime/task017/pool.json"]).shadowOutput,
    ".runtime/task017/pool.json"
  );
  assert.throws(() => parseUpdateArgs(["--shadow-output=.runtime/task017/pool.json"]), /只能与 --dry-run/);
  assert.throws(() => parseUpdateArgs(["--profile="]), /缺少画像 ID/);
  assert.throws(() => parseUpdateArgs(["--unknown"]), /不支持的参数/);
});

test("dry-run 可写私有影子池但不能越出 .runtime", async () => {
  const rootDir = await makeProjectFixture();
  const result = await runUpdate({
    rootDir,
    client: new FakeBilibiliClient(),
    now,
    dryRun: true,
    shadowOutput: ".runtime/task017/content-pool.shadow.json"
  });
  const shadow = JSON.parse(await readFile(result.shadowPath, "utf8"));
  assert.equal(shadow.item_count, result.pool.item_count);
  assert.equal((await stat(result.shadowPath)).mode & 0o777, 0o600);
  await assert.rejects(() => runUpdate({
    rootDir,
    client: new FakeBilibiliClient(),
    now,
    dryRun: true,
    shadowOutput: "data/content-pool.json"
  }), /必须位于项目 .runtime/);
});

test("更新后的回归测试不会继承真实模型配置", () => {
  const env = regressionTestEnvironment({
    PATH: "/example/bin",
    OPENAI_API_KEY: "must-not-leak",
    OPENAI_MODEL: "real-model",
    OPENAI_BASE_URL: "https://provider.example/v1"
  });
  assert.deepEqual(env, { PATH: "/example/bin" });
});

test("漏斗环境变量使用已批准默认值并校验覆盖值", () => {
  assert.deepEqual(funnelOptionsFromEnv({}), {
    enableFunnelFilter: true,
    funnelLayer1MinOutput: 100,
    funnelSceneFitThreshold: 0.4,
    funnelMinCandidatesPerScene: 6
  });
  assert.deepEqual(funnelOptionsFromEnv({
    ENABLE_FUNNEL_FILTER: "false",
    FUNNEL_LAYER1_MIN_OUTPUT: "120",
    FUNNEL_LAYER3_SCENE_FIT_THRESHOLD: "0.5",
    FUNNEL_MIN_CANDIDATES_PER_SCENE: "8"
  }), {
    enableFunnelFilter: false,
    funnelLayer1MinOutput: 120,
    funnelSceneFitThreshold: 0.5,
    funnelMinCandidatesPerScene: 8
  });
  assert.throws(() => funnelOptionsFromEnv({ ENABLE_FUNNEL_FILTER: "yes" }), /true 或 false/);
});

test("dry-run 完成采集校验但不修改任何文件", async () => {
  const rootDir = await makeProjectFixture();
  const poolPath = resolve(rootDir, "data/content-pool.json");
  const before = await readFile(poolPath, "utf8");
  const result = await runUpdate({ rootDir, client: new FakeBilibiliClient(), now, dryRun: true });
  assert.equal(result.dryRun, true);
  assert.ok(result.pool.item_count > 0 && result.pool.item_count <= 300);
  assert.equal(result.pool.collection_summary.funnel_stats.enabled, true);
  assert.equal(await readFile(poolPath, "utf8"), before);
  assert.equal(existsSync(resolve(rootDir, "data/.content-pool.backup.json")), false);
  assert.equal(existsSync(resolve(rootDir, "logs")), false);
});

test("成功更新会原子替换内容池并保留备份和安全日志", async () => {
  const rootDir = await makeProjectFixture();
  const poolPath = resolve(rootDir, "data/content-pool.json");
  const before = await readFile(poolPath, "utf8");
  const result = await runUpdate({ rootDir, client: new FakeBilibiliClient(), now, runTests: false });
  const updated = JSON.parse(await readFile(poolPath, "utf8"));
  assert.ok(updated.item_count > 0 && updated.item_count <= 300);
  assert.equal(updated.collection_summary.funnel_stats.enabled, true);
  assert.equal(result.dryRun, false);
  assert.equal(await readFile(resolve(rootDir, "data/.content-pool.backup.json"), "utf8"), before);
  const log = await readFile(resolve(rootDir, "logs/pool-updates/2026-07-19.log"), "utf8");
  assert.match(log, /"status":"success"/);
  assert.doesNotMatch(log, /cookie|token/i);
});

test("profile 参数只生成指定画像的采集计划", async () => {
  const rootDir = await makeProjectFixture();
  const result = await runUpdate({
    rootDir,
    client: new FakeBilibiliClient(),
    now,
    dryRun: true,
    profileId: "profile_calm_listener"
  });
  assert.deepEqual(result.pool.collection_summary.profile_ids, ["profile_calm_listener"]);
  await assert.rejects(() => runUpdate({
    rootDir,
    client: new FakeBilibiliClient(),
    now,
    dryRun: true,
    profileId: "missing"
  }), /找不到用户画像/);
});

test("采集全部失败时旧内容池字节不变并写降级日志", async () => {
  const rootDir = await makeProjectFixture();
  const poolPath = resolve(rootDir, "data/content-pool.json");
  const before = await readFile(poolPath, "utf8");
  await assert.rejects(() => runUpdate({
    rootDir,
    client: new FakeBilibiliClient({ failPopular: true, failAllCategories: true }),
    now,
    runTests: false
  }), /保留旧内容池/);
  assert.equal(await readFile(poolPath, "utf8"), before);
  const log = await readFile(resolve(rootDir, "logs/pool-updates/2026-07-19.log"), "utf8");
  assert.match(log, /failed_preserved_old_pool/);
});

test("回归测试失败时自动回滚内容池", async () => {
  const rootDir = await makeProjectFixture();
  const poolPath = resolve(rootDir, "data/content-pool.json");
  const before = await readFile(poolPath, "utf8");
  await assert.rejects(() => runUpdate({
    rootDir,
    client: new FakeBilibiliClient(),
    now,
    testRunner: async () => { throw new Error("controlled regression failure"); }
  }), /已恢复旧内容池/);
  assert.equal(await readFile(poolPath, "utf8"), before);
});

async function makeProjectFixture() {
  const rootDir = await mkdtemp(resolve(tmpdir(), "bilibili-update-test-"));
  tempDirectories.push(rootDir);
  await mkdir(resolve(rootDir, "data"), { recursive: true });
  await writeFile(resolve(rootDir, "data/user-profiles.json"), `${JSON.stringify(profiles)}\n`, "utf8");
  await writeFile(resolve(rootDir, "data/scene-cards.json"), await readFile(new URL("../data/scene-cards.json", import.meta.url), "utf8"), "utf8");
  await writeFile(resolve(rootDir, "data/content-pool.json"), `${JSON.stringify({ schema_version: "4.0", items: [] }, null, 2)}\n`, "utf8");
  return rootDir;
}
