import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import test from "node:test";
import {
  buildMinimalProfileFacts,
  buildMinimalProfilePrompt,
  assertMinimalProfile,
  renderMinimalProfileMarkdown
} from "../src/profile-minimal/index.mjs";
import {
  ELIGIBILITY_MODES,
  evaluateEligibility
} from "../src/recommendation-core/eligibility.mjs";
import {
  createHostFoundation,
  DELETE_SETTINGS_CONFIRMATION,
  HOST_STATE_DIRECTORIES,
  HOST_STATE_VERSION,
  HostStateStore
} from "../src/host/index.mjs";
import {
  analyzeHostImportGraph,
  HOST_FROZEN_IMPORTS
} from "../src/host/import-boundary.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hostCli = join(projectRoot, "tools/curator-host-cli.mjs");
const approvedHashes = Object.freeze({
  "factual-summary.mjs": "6ca928cfc867925537d768a3898043f4a605067a8c0faa84af5309afa7a04976",
  "profile-schema.mjs": "d4033411bfd8e8e6e92a558a3992436a717b18e66523e1fa2274afb801cfbd23",
  "prompt.mjs": "3139a28f49dc9a7e1cb664285dcf6aaf57d9c66e1f630e6b6e57609810fc06f6",
  "render.mjs": "b5ddacce37cb996e3200ec95bd062c9b64e371dbec286a293fa6ac4fe65773a1"
});

test("minimal-profile 只迁移批准文件，哈希保持一致且合成画像可校验渲染", async () => {
  const names = await readdir(join(projectRoot, "src/profile-minimal"));
  assert.deepEqual(names.sort(), [
    "factual-summary.mjs",
    "index.mjs",
    "profile-schema.mjs",
    "prompt.mjs",
    "render.mjs"
  ]);
  for (const [name, expected] of Object.entries(approvedHashes)) {
    const content = await readFile(join(projectRoot, "src/profile-minimal", name));
    assert.equal(createHash("sha256").update(content).digest("hex"), expected);
  }

  const generatedAt = "2026-07-31T08:00:00.000Z";
  const { facts } = buildMinimalProfileFacts({
    reference_at: generatedAt,
    timezone: "Asia/Shanghai",
    watch_history: [],
    follows: [],
    explicit_preferences: [],
    project_feedback: [],
    manual_corrections: []
  });
  const profile = {
    schema_version: "minimal-profile.v1",
    generated_at: generatedAt,
    data_coverage: {
      sources: facts.data_coverage.sources,
      from: facts.data_coverage.watch_from,
      to: facts.data_coverage.watch_to,
      watch_count: facts.data_coverage.watch_rows_parsed,
      follow_count: facts.data_coverage.follow_count,
      limitations: facts.data_coverage.limitations
    },
    summary: "合成测试没有足够行为证据，暂不形成稳定兴趣结论。",
    stable_interests: [],
    recent_interests: [],
    content_preferences: {
      duration: [],
      forms: [],
      narrative: [],
      learning: [],
      contextual: []
    },
    creator_and_series_affinity: [],
    exploration: [],
    avoidance: [],
    uncertainties: ["合成数据为空。"],
    manual_corrections: []
  };
  assert.equal(assertMinimalProfile(profile, { facts, manualCorrections: [] }), profile);
  assert.match(buildMinimalProfilePrompt(facts), /minimal-profile\.v1/);
  assert.match(renderMinimalProfileMarkdown(profile), /合成测试没有足够行为证据/);
});

test("TASK-021 私有产物存在时只做哈希、Schema 与覆盖兼容检查", async (t) => {
  const previewPath = join(
    projectRoot,
    ".runtime/production/profile-minimal/task-021/real-preview/profile-preview.json"
  );
  const factsPath = join(
    projectRoot,
    ".runtime/production/profile-minimal/task-021/real-preview/profile-facts.json"
  );
  let previewBuffer;
  let factsBuffer;
  try {
    [previewBuffer, factsBuffer] = await Promise.all([readFile(previewPath), readFile(factsPath)]);
  } catch (error) {
    if (error.code === "ENOENT") return t.skip("当前环境没有 TASK-021 私有兼容产物");
    throw error;
  }
  assert.equal(
    createHash("sha256").update(previewBuffer).digest("hex"),
    "00db20af01b221ec06d8c9aa082f36627153d0441b4985f1b90f7eea7f46a8f9"
  );
  assert.equal(
    createHash("sha256").update(factsBuffer).digest("hex"),
    "6e814dbe39c69ed052f5eee33472a03680e4b1e0ed5a65850f753f9b85a61339"
  );
  const preview = JSON.parse(previewBuffer.toString("utf8"));
  const facts = JSON.parse(factsBuffer.toString("utf8"));
  assertMinimalProfile(preview, { facts, manualCorrections: preview.manual_corrections });
  assert.equal((await stat(previewPath)).mode & 0o777, 0o600);
  assert.equal((await stat(factsPath)).mode & 0o777, 0o600);
});

test("新资格模块和宿主 CLI 的传递 import 图不包含冻结语义模块", async () => {
  const graph = await analyzeHostImportGraph({ rootDirectory: projectRoot });
  assert.equal(graph.violations.length, 0);
  assert(graph.files.includes("src/recommendation-core/eligibility.mjs"));
  assert(graph.files.includes("src/recommendation-core/taxonomy.mjs"));
  assert(!graph.files.includes("src/recommendation-core/recommender.mjs"));
  assert(!graph.files.some((file) => HOST_FROZEN_IMPORTS.includes(file)));
  assert(HOST_FROZEN_IMPORTS.includes("src/recommendation-core/recommender.mjs"));
  await assert.rejects(
    readFile(join(projectRoot, "src/recommendation-core/recommender.mjs")),
    { code: "ENOENT" }
  );
});

test("保留调用方直接导入 eligibility，旧软场景过滤器已删除", async () => {
  const source = await readFile(join(projectRoot, "src/content-review/content-review.mjs"), "utf8");
  assert.match(source, /recommendation-core\/eligibility\.mjs/);
  for (const relativePath of [
    "src/data-collection/scene-aware-filter.mjs",
    "src/data-collection/strict-scene-supply.mjs"
  ]) {
    await assert.rejects(readFile(join(projectRoot, relativePath)), { code: "ENOENT" });
  }
});

test("宿主状态首次初始化创建 VERSION 和完整 0700/0600 布局", async (t) => {
  const root = await temporaryStateRoot(t);
  const store = new HostStateStore(root);
  const result = await store.initialize();
  assert.equal(result.created, true);
  assert.equal((await readFile(join(root, "VERSION"), "utf8")).trim(), HOST_STATE_VERSION);
  assert.equal((await stat(root)).mode & 0o777, 0o700);
  assert.equal((await stat(join(root, "VERSION"))).mode & 0o777, 0o600);
  for (const directory of HOST_STATE_DIRECTORIES) {
    assert.equal((await stat(join(root, directory))).mode & 0o777, 0o700);
  }
  assert.equal((await store.inspectPermissions()).passed, true);
});

test("已有目录缺少或使用不兼容 VERSION 时拒绝猜测升级", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "curator-host-version-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const missing = join(base, "missing");
  await mkdir(missing, { mode: 0o700 });
  await assert.rejects(new HostStateStore(missing).initialize(), {
    code: "HOST_STATE_VERSION_INCOMPATIBLE"
  });

  const incompatible = join(base, "incompatible");
  await mkdir(incompatible, { mode: 0o700 });
  await writeFile(join(incompatible, "VERSION"), "9.0.0\n", { mode: 0o600 });
  await assert.rejects(new HostStateStore(incompatible).initialize(), {
    code: "HOST_STATE_VERSION_INCOMPATIBLE"
  });
});

test("原子记录保存 previous，主记录损坏时只读恢复上一合法快照", async (t) => {
  const root = await temporaryStateRoot(t);
  const store = new HostStateStore(root);
  await store.initialize();
  await store.writeRecord("jobs/sample.json", { version: 1, value: "first" });
  await store.writeRecord("jobs/sample.json", { version: 2, value: "second" });
  await writeFile(join(root, "jobs/sample.json"), "{broken", { mode: 0o600 });
  const recovered = await store.readRecord("jobs/sample.json");
  assert.equal(recovered.recovered_from_previous, true);
  assert.deepEqual(recovered.value, { version: 1, value: "first" });
  await assert.rejects(
    store.writeRecord("jobs/sample.json", { version: 3, value: "must_not_overwrite_corruption" }),
    { code: "HOST_STATE_CORRUPT" }
  );
  assert.equal((await readFile(join(root, "jobs/sample.json"), "utf8")), "{broken");
});

test("运行锁拒绝并发修改，私有文件权限漂移会阻塞读写", async (t) => {
  const root = await temporaryStateRoot(t);
  const store = new HostStateStore(root);
  await store.initialize();
  let release;
  const held = store.withLock("same_record", () => new Promise((resolvePromise) => {
    release = resolvePromise;
  }));
  while (!release) await new Promise((resolvePromise) => setImmediate(resolvePromise));
  await assert.rejects(store.withLock("same_record", async () => null), { code: "HOST_STATE_BUSY" });
  release();
  await held;

  await store.writeRecord("jobs/unsafe.json", { version: 1 });
  await chmod(join(root, "jobs/unsafe.json"), 0o644);
  await assert.rejects(store.readRecord("jobs/unsafe.json"), { code: "HOST_STATE_PERMISSION_MISMATCH" });
});

test("显式设置账本支持版本、幂等、硬资格上下文和精确删除", async (t) => {
  const root = await temporaryStateRoot(t);
  const foundation = createHostFoundation(root, { clock: () => new Date("2026-07-31T09:00:00.000Z") });
  assert.deepEqual(await foundation.settings.inspect(), {
    configured: false,
    version: 0,
    blocked_creator_count: 0
  });
  const input = {
    profile_id: "profile_fixture",
    base_version: 0,
    idempotency_key: "settings_fixture_001",
    blocked_creators: ["明确屏蔽的创作者"]
  };
  assert.deepEqual(await foundation.settings.update(input), {
    configured: true,
    version: 1,
    blocked_creator_count: 1,
    updated_at: "2026-07-31T09:00:00.000Z",
    replayed: false
  });
  assert.equal((await foundation.settings.update(input)).replayed, true);
  const second = {
    ...input,
    base_version: 1,
    idempotency_key: "settings_fixture_002",
    blocked_creators: ["明确屏蔽的创作者", "第二位屏蔽创作者"]
  };
  assert.equal((await foundation.settings.update(second)).version, 2);
  assert.deepEqual(await foundation.settings.update(input), {
    configured: true,
    version: 1,
    blocked_creator_count: 1,
    updated_at: "2026-07-31T09:00:00.000Z",
    replayed: true
  });
  await assert.rejects(foundation.settings.update({
    ...input,
    idempotency_key: "settings_fixture_003"
  }), { code: "HOST_STATE_VERSION_CONFLICT" });

  const context = await foundation.settings.buildHardEligibilityContext("profile_fixture");
  assert.deepEqual(context.blocked_creators, ["明确屏蔽的创作者", "第二位屏蔽创作者"]);
  const result = evaluateEligibility(
    fixtureVideo({ up_name: "明确屏蔽的创作者" }),
    fixtureScene(),
    { profile_id: "profile_fixture", avoidance: { blocked_creators: [] } },
    null,
    { hardEligibilityContext: context }
  );
  assert.equal(result.code, "globally_blocked_creator");
  assert(!JSON.stringify(await foundation.settings.inspect()).includes("明确屏蔽的创作者"));

  const preview = await foundation.settings.deletePreview();
  assert.equal(preview.version_count, 2);
  assert.equal(preview.confirmation, DELETE_SETTINGS_CONFIRMATION);
  await assert.rejects(foundation.settings.delete({
    base_version: 2,
    idempotency_key: "delete_fixture_001",
    confirm: "WRONG"
  }), { code: "HOST_DELETE_CONFIRMATION_REQUIRED" });
  const deleted = await foundation.settings.delete({
    base_version: 2,
    idempotency_key: "delete_fixture_001",
    confirm: DELETE_SETTINGS_CONFIRMATION
  });
  assert.equal(deleted.removed_version_count, 2);
  assert.equal((await foundation.settings.inspect()).configured, false);
  assert.equal((await foundation.settings.delete({
    base_version: 2,
    idempotency_key: "delete_fixture_001",
    confirm: DELETE_SETTINGS_CONFIRMATION
  })).replayed, true);
});

test("反馈账本对五类 022-A 动作幂等，并为硬去重提供当前状态", async (t) => {
  const root = await temporaryStateRoot(t);
  const foundation = createHostFoundation(root, { clock: () => new Date("2026-07-31T10:00:00.000Z") });
  const base = {
    profile_id: "profile_fixture",
    video_id: "BV_fixture_001",
    scene_id: "scene_fixture",
    occurred_at: "2026-07-31T10:00:00.000Z"
  };
  const shown = { ...base, event_id: "event_shown_001", action: "shown", base_version: 0 };
  assert.equal((await foundation.feedback.record(shown)).version, 1);
  assert.equal((await foundation.feedback.record(shown)).replayed, true);
  let state = await foundation.feedback.readState("profile_fixture");
  assert.equal(evaluateEligibility(
    fixtureVideo(),
    fixtureScene(),
    { profile_id: "profile_fixture", avoidance: { blocked_creators: [] } },
    state,
    { eligibilityMode: ELIGIBILITY_MODES.REALTIME_HARD }
  ).code, "recently_recommended");

  const actions = ["not_fit_scene", "skip", "played", "dislike"];
  for (let index = 0; index < actions.length; index += 1) {
    await foundation.feedback.record({
      ...base,
      event_id: `event_${actions[index]}_001`,
      action: actions[index],
      base_version: index + 1
    });
  }
  state = await foundation.feedback.readState("profile_fixture");
  const record = state.videos.BV_fixture_001;
  assert.equal(record.scene_feedback.scene_fixture, "not_fit_scene");
  assert.equal(record.delivery_status, "played");
  assert.equal(record.playback_count, 1);
  assert.equal(record.content_feedback, "dislike");
  assert.deepEqual(await foundation.feedback.inspect(), {
    configured: true,
    version: 5,
    event_count: 5,
    tracked_video_count: 1
  });
});

test("curator-host-cli 只输出单个去标识化 JSON，并为未到阶段的动作返回稳定错误", async (t) => {
  const root = await temporaryStateRoot(t);
  const doctor = await runCli(["doctor", "run"], root);
  assert.equal(doctor.code, 0);
  const doctorOutput = JSON.parse(doctor.stdout);
  assert.equal(doctorOutput.ok, true);
  assert.equal(doctorOutput.doctor.status, "ready_022e");
  assert(!doctor.stdout.includes(root));
  assert(!doctor.stdout.includes("stack"));

  const update = await runCli(["settings", "update"], root, {
    profile_id: "profile_fixture",
    base_version: 0,
    idempotency_key: "cli_settings_001",
    blocked_creators: ["CLI 私有屏蔽项"]
  });
  assert.equal(update.code, 0);
  const inspect = await runCli(["settings", "inspect"], root);
  assert.equal(inspect.code, 0);
  assert.equal(JSON.parse(inspect.stdout).settings.blocked_creator_count, 1);
  assert(!inspect.stdout.includes("CLI 私有屏蔽项"));
  assert(!inspect.stdout.includes(root));

  const planned = await runCli(["maintenance", "run"], root);
  assert.equal(planned.code, 1);
  assert.equal(JSON.parse(planned.stdout).error.code, "HOST_ACTION_NOT_IMPLEMENTED");
});

function fixtureVideo(overrides = {}) {
  return {
    video_id: "BV_fixture_001",
    origin: "fixture",
    availability: "available",
    is_ad: false,
    up_name: "普通创作者",
    duration_seconds: 600,
    quality_score: 0.8,
    ai_tags: {
      topics: [],
      content_types: [],
      creator_styles: [],
      information_density: "medium",
      listenability: "medium",
      visual_dependency: "medium",
      emotional_intensity: "medium",
      pace: "steady"
    },
    ...overrides
  };
}

function fixtureScene() {
  return {
    scene_id: "scene_fixture",
    context: { screen_availability: "some" },
    preferences: { duration_minutes: { min: 1, max: 30 } },
    hard_constraints: {
      excluded_topics: [],
      excluded_content_types: [],
      minimum_quality: 0.5
    }
  };
}

async function temporaryStateRoot(t) {
  const base = await mkdtemp(join(tmpdir(), "curator-host-022a-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  return join(base, "host");
}

function runCli(args, stateDirectory, input) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [hostCli, ...args], {
      cwd: projectRoot,
      env: { ...process.env, BILIBILI_CURATOR_HOST_STATE_DIR: stateDirectory },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", rejectPromise);
    child.on("close", (code) => resolvePromise({ code, stdout: stdout.trim(), stderr }));
    child.stdin.end(input === undefined ? "" : JSON.stringify(input));
  });
}
