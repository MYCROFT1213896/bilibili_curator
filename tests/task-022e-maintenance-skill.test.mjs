import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  createHostFoundation,
  HOST_PRESET_SCENE_SCHEMA_VERSION,
  HOST_PROFILE_PROMPT_VERSION,
  HOST_PROFILE_SCHEMA_VERSION,
  HOST_QUEUE_PROMPT_VERSION,
  HostPublicContentCollector
} from "../src/host/index.mjs";

const NOW = "2026-07-31T07:00:00.000Z";
const EXPIRES = "2026-08-01T07:00:00.000Z";
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hostCli = join(projectRoot, "tools/curator-host-cli.mjs");

test("maintenance daily 无画像和授权行为时确定性跳过且不采集", async (t) => {
  let calls = 0;
  const foundation = await fixtureFoundation(t, {
    collector: { async collect() { calls += 1; throw new Error("不应采集"); } }
  });
  const input = dailyInput("daily_empty");
  const result = await foundation.maintenance.daily(input);
  assert.equal(result.status, "skipped");
  assert.equal(result.result.reason_code, "PROFILE_AND_BEHAVIOR_UNAVAILABLE");
  assert.equal(calls, 0);
  assert.equal((await foundation.maintenance.daily(input)).replayed, true);
});

test("maintenance daily 刷新公开内容、遍历全部 active preset 并只发布一代", async (t) => {
  let calls = 0;
  const foundation = await fixtureFoundation(t, {
    collector: collector([video(1), video(2), video(3)], () => { calls += 1; })
  });
  await establishProfile(foundation);
  await writePreset(foundation, "scene_alpha");
  await writePreset(foundation, "scene_beta");
  await writePreset(foundation, "scene_inactive", { active: false });

  const input = dailyInput("daily_two_scenes");
  let result = await foundation.maintenance.daily(input);
  assert.equal(result.status, "action_required");
  assert.equal(result.next_action.submission_type, "queue_selection");
  assert.equal(calls, 1);
  const publicAction = JSON.stringify(result.next_action);
  for (const forbidden of ["watch_history", "profile-facts", "Cookie", "SESSDATA", "token", "/Users/"]) {
    assert.equal(publicAction.includes(forbidden), false, `Hermes 动作不应包含 ${forbidden}`);
  }
  const firstRequestId = result.next_action.request_id;
  result = await submitQueue(foundation, input, result.next_action);
  assert.equal(result.status, "action_required");
  assert.notEqual(result.next_action.request_id, firstRequestId);
  result = await submitQueue(foundation, input, result.next_action);
  assert.equal(result.status, "completed");
  assert.equal(result.queue_scene_count, 2);
  assert.equal(result.queue_resolved_count, 2);
  assert.equal(result.result.generation.scene_count, 2);
  assert.equal((await foundation.queue.inspect()).version, 1);
  assert.equal((await foundation.feedback.inspect()).event_count, 0);
  assert.equal((await foundation.maintenance.daily(input)).replayed, true);
  assert.equal(calls, 1);
});

test("画像缺失时只接受两次 Hermes 画像提案，失败后保留旧队列", async (t) => {
  const foundation = await fixtureFoundation(t, { collector: collector([video(1)]) });
  const input = {
    ...dailyInput("daily_profile_retry"),
    behavior_import: behaviorInput()
  };
  let result = await foundation.maintenance.daily(input);
  assert.equal(result.next_action.role, "profile_curator");
  assert.equal(result.next_action.request.prompt_version, HOST_PROFILE_PROMPT_VERSION);
  result = await foundation.maintenance.daily({
    ...input,
    submission: { type: "profile_proposal", proposal: {} }
  });
  assert.equal(result.status, "action_required");
  assert.equal(result.next_action.attempt, 2);
  result = await foundation.maintenance.daily({
    ...input,
    submission: { type: "profile_proposal", proposal: {} }
  });
  assert.equal(result.status, "degraded");
  assert.equal(result.result.failed_stage, "profile_resolve");
  assert.equal(result.result.previous_queue_preserved, true);
});

test("非法 QueueSelection 重试一次后降级，不切换现有 generation", async (t) => {
  const foundation = await fixtureFoundation(t, { collector: collector([video(2)]) });
  await establishProfile(foundation);
  await writePreset(foundation, "scene_retry");
  await publishExistingGeneration(foundation, "scene_retry", video(1));
  const before = await foundation.queue.inspect();
  const input = dailyInput("daily_queue_retry");
  let result = await foundation.maintenance.daily(input);
  result = await foundation.maintenance.daily({
    ...input,
    submission: {
      type: "queue_selection",
      request_id: result.next_action.request_id,
      queue_selection: {}
    }
  });
  assert.equal(result.status, "action_required");
  assert.equal(result.next_action.attempt, 2);
  result = await foundation.maintenance.daily({
    ...input,
    submission: {
      type: "queue_selection",
      request_id: result.next_action.request_id,
      queue_selection: {}
    }
  });
  assert.equal(result.status, "degraded");
  assert.equal(result.result.previous_queue_preserved, true);
  const after = await foundation.queue.inspect();
  assert.equal(after.generation_id, before.generation_id);
  assert.equal(after.version, before.version);
});

test("内容输入写入后中断可从不可变快照恢复，不重复采集或生成", async (t) => {
  let collectionCalls = 0;
  let interrupt = true;
  const foundation = await fixtureFoundation(t, {
    collector: collector([video(1)], () => { collectionCalls += 1; }),
    maintenanceHooks: {
      async afterContentInput() {
        if (interrupt) {
          interrupt = false;
          throw new Error("synthetic crash after content input");
        }
      }
    }
  });
  await establishProfile(foundation);
  await writePreset(foundation, "scene_recovery");
  const input = dailyInput("daily_recovery");
  await assert.rejects(foundation.maintenance.daily(input), /synthetic crash/);
  let result = await foundation.maintenance.daily(input);
  assert.equal(result.status, "action_required");
  assert.equal(collectionCalls, 1);
  result = await submitQueue(foundation, input, result.next_action);
  assert.equal(result.status, "completed");
  assert.equal((await foundation.queue.inspect()).version, 1);
});

test("generation 落盘后中断可幂等收口且不会发布第二代", async (t) => {
  let interrupt = true;
  const foundation = await fixtureFoundation(t, {
    collector: collector([video(1)]),
    maintenanceHooks: {
      async afterQueuePublish() {
        if (interrupt) {
          interrupt = false;
          throw new Error("synthetic crash after queue publish");
        }
      }
    }
  });
  await establishProfile(foundation);
  const input = dailyInput("daily_publish_recovery");
  await assert.rejects(foundation.maintenance.daily(input), /synthetic crash/);
  assert.equal((await foundation.queue.inspect()).version, 1);
  const recovered = await foundation.maintenance.daily(input);
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.result.generation.replayed, true);
  assert.equal((await foundation.queue.inspect()).version, 1);
});

test("公开采集失败与维护记录损坏都拒绝猜测，并保留上一代", async (t) => {
  const foundation = await fixtureFoundation(t, {
    collector: { async collect() { throw new Error("secret=/private/source"); } }
  });
  await establishProfile(foundation);
  await writePreset(foundation, "scene_degraded");
  await publishExistingGeneration(foundation, "scene_degraded", video(1));
  const before = await foundation.queue.inspect();
  const input = dailyInput("daily_collection_failure");
  const degraded = await foundation.maintenance.daily(input);
  assert.equal(degraded.status, "degraded");
  assert.equal(degraded.result.failed_stage, "content_collection");
  assert.equal(degraded.result.error_code, "HOST_INTERNAL_ERROR");
  assert.equal(JSON.stringify(degraded).includes("/private/source"), false);
  assert.equal((await foundation.queue.inspect()).generation_id, before.generation_id);

  const path = join(foundation.stateStore.rootDirectory, "jobs/daily/daily_collection_failure.job.json");
  const envelope = JSON.parse(await readFile(path, "utf8"));
  envelope.checksum = "0".repeat(64);
  await writeFile(path, `${JSON.stringify(envelope)}\n`, { mode: 0o600 });
  await assert.rejects(foundation.maintenance.daily(input), { code: "HOST_STATE_CHECKSUM_MISMATCH" });
  assert.equal((await foundation.queue.inspect()).generation_id, before.generation_id);
});

test("并发同一 daily 运行只允许一个持锁者推进", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered = false;
  const foundation = await fixtureFoundation(t, {
    collector: {
      async collect() {
        entered = true;
        await gate;
        return collected([video(1)]);
      }
    }
  });
  await establishProfile(foundation);
  const input = dailyInput("daily_concurrent");
  const first = foundation.maintenance.daily(input);
  while (!entered) await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(foundation.maintenance.daily(input), { code: "HOST_STATE_BUSY" });
  release();
  const result = await first;
  assert.equal(result.status, "completed");
  assert.equal((await foundation.queue.inspect()).version, 1);
});

test("公开采集器只调用匿名公开接口，允许分区局部失败并输出去敏诊断", async () => {
  const calls = [];
  const client = {
    async fetchPopularVideos(size, page) {
      calls.push(["popular", size, page]);
      return page === 1 ? [rawVideo(1)] : [];
    },
    async fetchCategoryVideos(tid, size, page) {
      calls.push(["category", tid, size, page]);
      if (calls.filter((item) => item[0] === "category").length === 1) {
        const error = new Error("Cookie=private");
        error.kind = "rate_limited";
        throw error;
      }
      return [];
    }
  };
  const collectorInstance = new HostPublicContentCollector({
    clock: () => new Date(NOW),
    publicContentClient: client,
    publicContentLimit: 50
  });
  const result = await collectorInstance.collect();
  assert.equal(result.items.length, 1);
  assert.equal(result.source_kind, "public_bilibili_api");
  assert.equal(result.diagnostics.partial, true);
  const serialized = JSON.stringify(result);
  assert(!serialized.includes("Cookie=private"));
  assert(!serialized.toLowerCase().includes("token"));
  assert.deepEqual(calls.slice(0, 2), [["popular", 50, 1], ["popular", 50, 2]]);
});

test("CLI 可手动幂等触发 daily，并通过 inspect 与 doctor 去标识化观测", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "curator-host-022e-cli-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "host");
  const input = dailyInput("daily_cli_empty");
  const first = await runCli(["maintenance", "daily"], root, input);
  assert.equal(first.code, 0);
  assert.equal(JSON.parse(first.stdout).maintenance.status, "skipped");
  const replay = await runCli(["maintenance", "daily"], root, input);
  assert.equal(JSON.parse(replay.stdout).maintenance.replayed, true);
  const inspect = await runCli(["maintenance", "inspect"], root);
  assert.equal(JSON.parse(inspect.stdout).maintenance.latest_status, "skipped");
  const doctor = await runCli(["doctor", "run"], root);
  assert.equal(JSON.parse(doctor.stdout).doctor.status, "ready_022e");
  for (const output of [first.stdout, replay.stdout, inspect.stdout, doctor.stdout]) {
    assert.equal(output.includes(root), false);
    assert.equal(output.includes("stack"), false);
  }
});

async function fixtureFoundation(t, options = {}) {
  const base = await mkdtemp(join(tmpdir(), "curator-host-022e-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const foundation = createHostFoundation(join(base, "host"), {
    clock: () => new Date(NOW),
    availabilityChecker: alwaysAvailable(),
    publicContentCollector: options.collector,
    maintenanceHooks: options.maintenanceHooks
  });
  await foundation.stateStore.initialize();
  return foundation;
}

function dailyInput(runId) {
  return {
    run_id: runId,
    profile_id: "profile_fixture",
    idempotency_key: `${runId}_idem`,
    now: NOW,
    queue_valid_until: EXPIRES
  };
}

async function establishProfile(foundation) {
  await foundation.stateStore.writeRecord("profiles/active.json", {
    schema_version: HOST_PROFILE_SCHEMA_VERSION,
    version: 1,
    profile_id: "profile_fixture",
    created_at: NOW,
    source_mode: "initial",
    source_behavior_version: 1,
    profile: minimalProfile()
  });
}

async function writePreset(foundation, sceneId, overrides = {}) {
  await foundation.stateStore.writeRecord(`scenes/presets/active/${sceneId}.json`, {
    schema_version: HOST_PRESET_SCENE_SCHEMA_VERSION,
    scene_id: sceneId,
    version: 1,
    name: `预设 ${sceneId}`,
    active: overrides.active ?? true,
    updated_at: NOW,
    source_request_id: `source_${sceneId}`,
    idempotency_key: `preset_${sceneId}`,
    request_hash: "a".repeat(64),
    scene_card: presetSceneCard(sceneId)
  });
}

async function submitQueue(foundation, input, action) {
  const ids = action.request.hermes_input.candidates.map((item) => item.video_id);
  return foundation.maintenance.daily({
    ...input,
    submission: {
      type: "queue_selection",
      request_id: action.request_id,
      queue_selection: queueSelection(action.request, ids)
    }
  });
}

async function publishExistingGeneration(foundation, sceneId, item) {
  await foundation.content.refresh({
    base_version: 0,
    idempotency_key: "existing_content",
    pool_id: "existing_pool",
    source_kind: "synthetic_fixture",
    generated_at: NOW,
    items: [item]
  });
  const prepared = await foundation.queue.prepare({
    request_id: "existing_queue",
    profile_id: "profile_fixture",
    scene_id: sceneId,
    idempotency_key: "existing_queue_prepare",
    now: NOW,
    queue_valid_until: EXPIRES
  });
  await foundation.queue.resolve({
    request_id: prepared.request.request_id,
    idempotency_key: "existing_queue_resolve",
    queue_selection: queueSelection(prepared.request, [item.video_id])
  });
  await foundation.queue.publish({
    generation_id: "gen_existing_generation",
    profile_id: "profile_fixture",
    base_version: 0,
    idempotency_key: "existing_queue_publish",
    selection_request_ids: [prepared.request.request_id],
    valid_until: EXPIRES,
    now: NOW
  });
}

function queueSelection(request, ids) {
  const evidenceIds = request.evidence_refs.map((item) => item.ref_id);
  return {
    schema_version: "1.0",
    contract_type: "QueueSelection",
    generated_by: {
      runtime: "hermes",
      role: "final_curator",
      prompt_version: HOST_QUEUE_PROMPT_VERSION
    },
    evidence_refs: structuredClone(request.evidence_refs),
    field_confidence: (ids.length ? ids.map((id) => `queue_item:${id}`) : ["queue"]).map((field) => ({
      field,
      status: "known",
      score: 0.9,
      evidence_ref_ids: evidenceIds
    })),
    generated_at: request.created_at,
    expires_at: request.queue_valid_until,
    fallback_reasons: [],
    review_reasons: [],
    selection_schema_version: "1.0",
    request_id: request.request_id,
    scene_id: request.scene_id,
    scene_version: request.scene_version,
    snapshot_hash: request.snapshot_hash,
    profile_version: request.profile_version,
    content_version: request.content_version,
    decision: ids.length ? "ready" : "empty",
    items: ids.map((id, index) => ({
      source_rank: index + 1,
      video_id: id,
      reason: "当前画像与预设场景下的优先候选。",
      evidence_ref_ids: evidenceIds
    })),
    decision_reason: ids.length ? "形成有序队列。" : "没有合法候选。"
  };
}

function behaviorInput() {
  return {
    profile_id: "profile_fixture",
    base_version: 0,
    idempotency_key: "daily_behavior_import",
    authorization: {
      granted: true,
      purpose: "profile_maintenance",
      retention: "host_private_state",
      source_kind: "synthetic_fixture"
    },
    source_id: "fixture_source",
    cursor: { before: null, next: "cursor_daily_1" },
    watch_history: [{
      bvid: "BV0000000001",
      title: "合成科技内容",
      author_name: "合成创作者",
      tag_name: "科技",
      view_at: 1785484800,
      duration: 600,
      progress: 500
    }],
    follows: [],
    explicit_preferences: [],
    project_feedback: [],
    manual_corrections: []
  };
}

function collector(items, onCall = () => {}) {
  return { async collect() { onCall(); return collected(items); } };
}

function collected(items) {
  return {
    schema_version: "host-public-collection.v1",
    pool_id: "public_20260731",
    source_kind: "synthetic_fixture",
    generated_at: NOW,
    items,
    diagnostics: {
      raw_count: items.length,
      published_count: items.length,
      rejected_count: 0,
      source_failure_count: 0,
      partial: false,
      failures: []
    }
  };
}

function minimalProfile() {
  return {
    schema_version: "minimal-profile.v1",
    generated_at: NOW,
    data_coverage: {
      sources: ["synthetic_fixture"],
      from: null,
      to: null,
      watch_count: 0,
      follow_count: 0,
      limitations: ["仅用于合成测试。"]
    },
    summary: "偏好证据充分、结构清晰的内容。",
    stable_interests: [],
    recent_interests: [],
    content_preferences: { duration: [], forms: [], narrative: [], learning: [], contextual: [] },
    creator_and_series_affinity: [],
    exploration: [],
    avoidance: [],
    uncertainties: ["合成样本有限。"],
    manual_corrections: []
  };
}

function presetSceneCard(sceneId) {
  return {
    schema_version: "2.0",
    scene_id: sceneId,
    name: `预设 ${sceneId}`,
    type: "preset",
    short_description: "用于每日维护测试。",
    intent: "从合法候选中领取一条。",
    context: { attention_mode: "full", screen_availability: "available", desired_outcome: "informed" },
    preferences: {
      topics: {}, content_types: {}, creator_styles: {},
      duration_minutes: { min: 0, max: 600 },
      information_density: "medium",
      minimum_listenability: "very_low",
      maximum_visual_dependency: "very_high",
      maximum_emotional_intensity: "very_high",
      pace: ["steady"]
    },
    hard_constraints: { excluded_topics: [], excluded_content_types: [], minimum_quality: 0 },
    ranking_weights: { user_profile: 0.2, scene_fit: 0.4, quality: 0.2, freshness: 0.1, novelty: 0.1 },
    runtime_metadata: { temporary: false, persist_to_profile: false, persist_to_preset: true, published_at: NOW }
  };
}

function video(index) {
  const videoId = `BV${index.toString(36).padStart(10, "0")}`;
  return {
    video_id: videoId,
    title: `合成公开视频 ${index}`,
    description: `第 ${index} 条公开简介。`,
    summary: `第 ${index} 条公开视频摘要。`,
    up_name: `公开创作者 ${index}`,
    url: `https://www.bilibili.com/video/${videoId}`,
    origin: "bilibili",
    content_kind: "video",
    is_ad: false,
    source: "synthetic_fixture",
    collection_sources: ["synthetic_fixture"],
    collected_at: NOW,
    first_collected_at: NOW,
    last_collected_at: NOW,
    published_at: "2026-07-30T07:00:00.000Z",
    duration_seconds: 600,
    quality_score: 0.8,
    availability: "available",
    ai_tags: {
      topics: ["科技"], content_types: ["知识讲解"], creator_styles: ["严谨理性"],
      duration_bucket: "medium", information_density: "medium", listenability: "high",
      visual_dependency: "medium", emotional_intensity: "medium", pace: "steady", suitable_scenes: [],
      tagging_metadata: {
        source: "rule-v1", confidence: 0.8, version: "4.1", needs_llm_enrichment: true,
        field_confidence: Object.fromEntries([
          "topics", "content_types", "creator_styles", "duration_bucket", "information_density",
          "listenability", "visual_dependency", "emotional_intensity", "pace", "suitable_scenes"
        ].map((field) => [field, "known"]))
      }
    }
  };
}

function rawVideo(index) {
  return {
    bvid: `BV${index.toString(36).padStart(10, "0")}`,
    title: `公开视频 ${index}`,
    description: "公开简介",
    owner: { mid: index, name: `创作者 ${index}` },
    duration: 600,
    tid: 188,
    tname: "科技",
    pubdate: 1785398400,
    stat: { views: 1000, likes: 100, favorites: 10, coins: 10, replies: 1, shares: 1 },
    source: "popular",
    collection_tid: null
  };
}

function alwaysAvailable() {
  return {
    async check(videoId) {
      return {
        schema_version: "1.0",
        status: "available",
        bvid: videoId,
        checked_at: NOW,
        code: "VERIFIED",
        retryable: false
      };
    }
  };
}

function runCli(args, stateDirectory, input) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [hostCli, ...args], {
      cwd: projectRoot,
      env: { ...process.env, BILIBILI_CURATOR_HOST_STATE_DIR: stateDirectory },
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", rejectPromise);
    child.on("close", (code) => resolvePromise({
      code,
      stdout: stdout.trim(),
      stderr: stderr.trim()
    }));
    if (input !== undefined) child.stdin.end(JSON.stringify(input));
  });
}
