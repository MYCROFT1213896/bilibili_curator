import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  createHostFoundation,
  HOST_PRESET_SCENE_SCHEMA_VERSION,
  HOST_PROFILE_SCHEMA_VERSION,
  HOST_QUEUE_PROMPT_VERSION
} from "../src/host/index.mjs";

const NOW = "2026-07-31T12:00:00.000Z";
const QUEUE_EXPIRES = "2026-08-01T12:00:00.000Z";
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hostCli = join(projectRoot, "tools/curator-host-cli.mjs");

test("每日队列只接受 active preset，预生成不记 shown，claim 按序且不重复", async (t) => {
  const foundation = await fixtureFoundation(t);
  await establishState(foundation, ["scene_daily_main"], [video(1), video(2), video(3)]);
  await writeTemporaryScene(foundation, "temporary_request");

  const prepared = await prepareQueue(foundation, "queue_main", "scene_daily_main");
  assert.equal(prepared.status, "prepared");
  assert.equal(prepared.request.queue_depth, 5);
  assert.equal(prepared.request.hermes_input.candidates.length, 3);
  const serializedRequest = JSON.stringify(prepared.request);
  assert(!serializedRequest.includes("profile-facts"));
  assert(!serializedRequest.includes("watch_history"));
  assert(!serializedRequest.includes("/Users/"));
  assert(!serializedRequest.toLowerCase().includes("cookie"));
  assert(!serializedRequest.toLowerCase().includes("token"));
  assert.equal((await foundation.scene.list()).scene_count, 1);
  assert.equal((await foundation.feedback.inspect()).event_count, 0);

  const ids = prepared.request.hermes_input.candidates.map((item) => item.video_id);
  const resolved = await resolveQueue(foundation, prepared.request, ids, "resolve_main");
  assert.equal(resolved.status, "resolved");
  assert.equal(resolved.item_count, 3);
  const published = await publishQueue(foundation, "gen_main", 0, ["queue_main"]);
  assert.equal(published.version, 1);
  assert.equal((await foundation.feedback.inspect()).event_count, 0);

  const first = await foundation.queue.claim(claim("claim_main_1", "scene_daily_main"));
  const second = await foundation.queue.claim(claim("claim_main_2", "scene_daily_main"));
  assert.equal(first.status, "selected");
  assert.equal(second.status, "selected");
  assert.equal(first.recommendation.video_id, ids[0]);
  assert.equal(second.recommendation.video_id, ids[1]);
  assert.notEqual(first.recommendation.video_id, second.recommendation.video_id);
  assert.equal((await foundation.feedback.inspect()).event_count, 2);
  assert.equal((await foundation.queue.inspect()).claimed_count, 2);
  assert.equal((await foundation.queue.claim(claim("claim_main_1", "scene_daily_main"))).replayed, true);
  assert.equal((await foundation.feedback.inspect()).event_count, 2);
});

test("QueueSelection 拒绝重复、候选外与陌生证据，且同一快照最多两次", async (t) => {
  const foundation = await fixtureFoundation(t);
  await establishState(foundation, ["scene_contract"], [video(1), video(2)]);
  const prepared = await prepareQueue(foundation, "queue_contract", "scene_contract");
  const valid = queueSelection(prepared.request, prepared.request.hermes_input.candidates.map((item) => item.video_id));

  const duplicate = structuredClone(valid);
  duplicate.items[1].video_id = duplicate.items[0].video_id;
  duplicate.evidence_refs.push(structuredClone(duplicate.evidence_refs[0]));
  const first = await foundation.queue.resolve({
    request_id: prepared.request.request_id,
    idempotency_key: "resolve_contract_1",
    queue_selection: duplicate
  });
  assert.equal(first.status, "retry_required");
  assert(first.validation_errors.some((item) => item.code === "duplicate"));
  assert(first.validation_errors.some((item) => item.code === "duplicate_evidence_ref"));

  const foreign = structuredClone(valid);
  foreign.items[0].video_id = "BVoutside000";
  foreign.items[0].evidence_ref_ids = ["evidence:foreign"];
  const second = await foundation.queue.resolve({
    request_id: prepared.request.request_id,
    idempotency_key: "resolve_contract_2",
    queue_selection: foreign
  });
  assert.equal(second.status, "failed");
  assert(second.validation_errors.some((item) => item.code === "candidate_outside_snapshot"));
  assert(second.validation_errors.some((item) => item.code === "unknown_evidence_ref"));
  await assert.rejects(resolveQueue(
    foundation,
    prepared.request,
    [prepared.request.hermes_input.candidates[0].video_id],
    "resolve_contract_3"
  ), { code: "HOST_QUEUE_RESOLVE_FINALIZED" });
});

test("合法候选为空时确定性发布 empty，不调用 Hermes 或在线重试", async (t) => {
  let availabilityCalls = 0;
  const foundation = await fixtureFoundation(t, {
    availabilityChecker: { async check() { availabilityCalls += 1; } }
  });
  await establishState(foundation, ["scene_empty"], []);
  const prepared = await prepareQueue(foundation, "queue_empty", "scene_empty");
  assert.equal(prepared.status, "empty");
  assert.equal(prepared.request, null);
  const published = await publishQueue(foundation, "gen_empty", 0, ["queue_empty"]);
  assert.equal(published.queue_status, "empty");

  const result = await foundation.queue.claim(claim("claim_empty", "scene_empty"));
  assert.equal(result.status, "no_selection");
  assert.equal(result.reason_code, "QUEUE_GENERATED_EMPTY");
  assert.equal(result.fallback_action, null);
  assert.equal(availabilityCalls, 0);
  assert.equal((await foundation.feedback.inspect()).event_count, 0);
});

test("generation 必须精确覆盖全部 active preset，失败不切换上一代", async (t) => {
  const foundation = await fixtureFoundation(t);
  await establishState(foundation, ["scene_alpha", "scene_beta"], [video(1), video(2)]);
  const alpha = await prepareQueue(foundation, "queue_alpha_1", "scene_alpha");
  const beta = await prepareQueue(foundation, "queue_beta_1", "scene_beta");
  await resolveQueue(foundation, alpha.request, [video(1).video_id], "resolve_alpha_1");
  await resolveQueue(foundation, beta.request, [video(2).video_id], "resolve_beta_1");
  await publishQueue(foundation, "gen_complete", 0, ["queue_alpha_1", "queue_beta_1"]);

  const nextAlpha = await prepareQueue(foundation, "queue_alpha_2", "scene_alpha");
  await resolveQueue(foundation, nextAlpha.request, [video(1).video_id], "resolve_alpha_2");
  await assert.rejects(
    publishQueue(foundation, "gen_incomplete", 1, ["queue_alpha_2"]),
    { code: "HOST_QUEUE_SCENE_COVERAGE_MISMATCH" }
  );
  const active = await foundation.queue.inspect();
  assert.equal(active.generation_id, "gen_complete");
  assert.equal(active.version, 1);

  const replay = await publishQueue(foundation, "gen_complete", 0, ["queue_alpha_1", "queue_beta_1"]);
  assert.equal(replay.replayed, true);
  assert.equal((await foundation.queue.inspect()).generation_id, "gen_complete");
});

test("claim 用当前设置、反馈和 B站状态逐项复核，只墓碑局部失效项", async (t) => {
  const availabilityChecked = [];
  const foundation = await fixtureFoundation(t, {
    availabilityChecker: {
      async check(videoId) {
        availabilityChecked.push(videoId);
        return {
          schema_version: "1.0",
          status: videoId === video(2).video_id ? "unavailable" : "available",
          bvid: videoId,
          checked_at: NOW,
          code: videoId === video(2).video_id ? "BILIBILI_REJECTED_VIDEO" : "VERIFIED",
          retryable: false
        };
      }
    }
  });
  await establishState(foundation, ["scene_recheck"], [video(1), video(2), video(3)]);
  const prepared = await prepareQueue(foundation, "queue_recheck", "scene_recheck");
  await resolveQueue(
    foundation,
    prepared.request,
    [video(1).video_id, video(2).video_id, video(3).video_id],
    "resolve_recheck"
  );
  await publishQueue(foundation, "gen_recheck", 0, ["queue_recheck"]);
  await foundation.settings.update({
    profile_id: "profile_fixture",
    base_version: 0,
    idempotency_key: "settings_after_generation",
    blocked_creators: [video(1).up_name]
  });

  const result = await foundation.queue.claim(claim("claim_recheck", "scene_recheck"));
  assert.equal(result.status, "selected");
  assert.equal(result.recommendation.video_id, video(3).video_id);
  assert.deepEqual(availabilityChecked, [video(2).video_id, video(3).video_id]);
  const inspected = await foundation.queue.inspect();
  assert.equal(inspected.tombstone_count, 2);
  assert.equal(inspected.claimed_count, 1);
});

test("内容池换代后旧 generation 只复用当前池仍存在且合法的条目", async (t) => {
  const foundation = await fixtureFoundation(t);
  await establishState(foundation, ["scene_content_drift"], [video(1), video(2)]);
  const prepared = await prepareQueue(foundation, "queue_content_drift", "scene_content_drift");
  await resolveQueue(
    foundation,
    prepared.request,
    [video(1).video_id, video(2).video_id],
    "resolve_content_drift"
  );
  await publishQueue(foundation, "gen_content_drift", 0, ["queue_content_drift"]);
  await foundation.content.refresh({
    base_version: 1,
    idempotency_key: "content_fixture_v2",
    pool_id: "pool_fixture_v2",
    source_kind: "synthetic_fixture",
    generated_at: NOW,
    items: [video(2)]
  });

  const result = await foundation.queue.claim(claim("claim_content_drift", "scene_content_drift"));
  assert.equal(result.status, "selected");
  assert.equal(result.recommendation.video_id, video(2).video_id);
  assert.equal((await foundation.queue.inspect()).tombstone_count, 1);
});

test("队列耗尽进入实时终选，明确临时要求直接绕过旧队列", async (t) => {
  const foundation = await fixtureFoundation(t, {
    availabilityChecker: {
      async check(videoId) {
        return {
          schema_version: "1.0",
          status: "unavailable",
          bvid: videoId,
          checked_at: NOW,
          code: "BILIBILI_REJECTED_VIDEO",
          retryable: false
        };
      }
    }
  });
  await establishState(foundation, ["scene_fallback"], [video(1)]);
  const prepared = await prepareQueue(foundation, "queue_fallback", "scene_fallback");
  await resolveQueue(foundation, prepared.request, [video(1).video_id], "resolve_fallback");
  await publishQueue(foundation, "gen_fallback", 0, ["queue_fallback"]);

  const exhausted = await foundation.queue.claim(claim("claim_fallback", "scene_fallback"));
  assert.equal(exhausted.status, "realtime_required");
  assert.equal(exhausted.reason_code, "QUEUE_EXHAUSTED");
  assert.equal(exhausted.fallback_action, "realtime_recommend");
  const explicit = await foundation.queue.claim({
    ...claim("claim_explicit", "scene_fallback"),
    explicit_request: "现在只想看五分钟内的旅行视频"
  });
  assert.equal(explicit.status, "bypass_required");
  assert.equal(explicit.reason_code, "EXPLICIT_REQUEST_BYPASSES_QUEUE");
});

test("shown 后中断不会返回未记账结果，重试同一 claim 可幂等收口", async (t) => {
  let shouldInterrupt = true;
  const foundation = await fixtureFoundation(t, {
    queueHooks: {
      async afterFeedback() {
        if (shouldInterrupt) {
          shouldInterrupt = false;
          throw new Error("synthetic interruption after feedback");
        }
      }
    }
  });
  await establishState(foundation, ["scene_recovery"], [video(1)]);
  const prepared = await prepareQueue(foundation, "queue_recovery", "scene_recovery");
  await resolveQueue(foundation, prepared.request, [video(1).video_id], "resolve_recovery");
  await publishQueue(foundation, "gen_recovery", 0, ["queue_recovery"]);
  await assert.rejects(
    foundation.queue.claim(claim("claim_recovery", "scene_recovery")),
    /synthetic interruption/
  );
  assert.equal((await foundation.feedback.inspect()).event_count, 1);
  assert.equal((await foundation.queue.inspect()).claimed_count, 0);

  const recovered = await foundation.queue.claim(claim("claim_recovery", "scene_recovery"));
  assert.equal(recovered.status, "selected");
  assert.equal(recovered.recommendation.video_id, video(1).video_id);
  assert.equal((await foundation.feedback.inspect()).event_count, 1);
  assert.equal((await foundation.queue.inspect()).claimed_count, 1);
  assert.equal((await foundation.queue.claim(claim("claim_recovery", "scene_recovery"))).replayed, true);
});

test("画像或场景版本漂移时旧 generation 不降低门槛并要求实时终选", async (t) => {
  const foundation = await fixtureFoundation(t);
  await establishState(foundation, ["scene_drift"], [video(1)]);
  const prepared = await prepareQueue(foundation, "queue_drift", "scene_drift");
  await resolveQueue(foundation, prepared.request, [video(1).video_id], "resolve_drift");
  await publishQueue(foundation, "gen_drift", 0, ["queue_drift"]);
  await writePreset(foundation, "scene_drift", { version: 2 });

  const result = await foundation.queue.claim(claim("claim_drift", "scene_drift"));
  assert.equal(result.status, "realtime_required");
  assert.equal(result.reason_code, "SCENE_VERSION_DRIFT");
  assert.equal((await foundation.feedback.inspect()).event_count, 0);
});

test("022-D CLI 暴露队列门面且 doctor 达到 ready_022d", async (t) => {
  const foundation = await fixtureFoundation(t);
  const root = foundation.stateStore.rootDirectory;
  const inspected = await runCli(["queue", "inspect"], root);
  assert.equal(inspected.code, 0);
  assert.equal(JSON.parse(inspected.stdout).queue.configured, false);
  assert.equal(inspected.stderr, "");
  assert(!inspected.stdout.includes(root));

  const doctor = await runCli(["doctor", "run"], root);
  assert.equal(doctor.code, 0);
  assert.equal(JSON.parse(doctor.stdout).doctor.status, "ready_022d");
  assert.equal(JSON.parse(doctor.stdout).doctor.capabilities.daily_queue, true);
});

async function fixtureFoundation(t, options = {}) {
  const base = await mkdtemp(join(tmpdir(), "curator-host-022d-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const foundation = createHostFoundation(join(base, "host"), {
    clock: options.clock ?? (() => new Date(NOW)),
    availabilityChecker: options.availabilityChecker ?? alwaysAvailable(),
    queueHooks: options.queueHooks
  });
  await foundation.stateStore.initialize();
  return foundation;
}

async function establishState(foundation, sceneIds, videos) {
  await foundation.stateStore.writeRecord("profiles/active.json", {
    schema_version: HOST_PROFILE_SCHEMA_VERSION,
    version: 1,
    profile_id: "profile_fixture",
    created_at: NOW,
    source_mode: "initial",
    source_behavior_version: 1,
    profile: minimalProfile()
  });
  for (const sceneId of sceneIds) await writePreset(foundation, sceneId);
  await foundation.content.refresh({
    base_version: 0,
    idempotency_key: "content_fixture",
    pool_id: "pool_fixture",
    source_kind: "synthetic_fixture",
    generated_at: NOW,
    items: videos
  });
}

async function writePreset(foundation, sceneId, overrides = {}) {
  const version = overrides.version ?? 1;
  const record = {
    schema_version: HOST_PRESET_SCENE_SCHEMA_VERSION,
    scene_id: sceneId,
    version,
    name: `预设 ${sceneId}`,
    active: overrides.active ?? true,
    updated_at: NOW,
    source_request_id: `source_${sceneId}`,
    idempotency_key: `preset_${sceneId}_${version}`,
    request_hash: "a".repeat(64),
    scene_card: presetSceneCard(sceneId)
  };
  await foundation.stateStore.writeRecord(`scenes/presets/active/${sceneId}.json`, record);
}

async function writeTemporaryScene(foundation, requestId) {
  await foundation.stateStore.ensureDirectory(`selections/${requestId}`);
  await foundation.stateStore.writeRecord(`selections/${requestId}/scene.json`, {
    schema_version: "host-scene-selection.v1",
    request_id: requestId,
    profile_id: "profile_fixture",
    profile_version: 1,
    created_at: NOW,
    expires_at: "2026-07-31T12:30:00.000Z",
    source: "fallback",
    scene_card: { ...presetSceneCard(`scene_${requestId}`), type: "temporary" }
  });
}

async function prepareQueue(foundation, requestId, sceneId, overrides = {}) {
  return foundation.queue.prepare({
    request_id: requestId,
    profile_id: "profile_fixture",
    scene_id: sceneId,
    idempotency_key: `${requestId}_idem`,
    now: NOW,
    queue_valid_until: QUEUE_EXPIRES,
    ...overrides
  });
}

async function resolveQueue(foundation, request, ids, idempotencyKey) {
  return foundation.queue.resolve({
    request_id: request.request_id,
    idempotency_key: idempotencyKey,
    queue_selection: queueSelection(request, ids)
  });
}

async function publishQueue(foundation, generationId, baseVersion, requestIds) {
  return foundation.queue.publish({
    generation_id: generationId,
    profile_id: "profile_fixture",
    base_version: baseVersion,
    idempotency_key: `publish_${generationId}`,
    selection_request_ids: requestIds,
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
    field_confidence: (ids.length > 0 ? ids.map((id) => `queue_item:${id}`) : ["queue"])
      .map((field) => ({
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
    decision: ids.length > 0 ? "ready" : "empty",
    items: ids.map((id, index) => ({
      source_rank: index + 1,
      video_id: id,
      reason: "在当前画像与预设场景下优先级较高。",
      evidence_ref_ids: evidenceIds
    })),
    decision_reason: ids.length > 0 ? "形成有序队列。" : "当前没有合法内容。"
  };
}

function claim(claimId, sceneId) {
  return {
    claim_id: claimId,
    profile_id: "profile_fixture",
    scene_id: sceneId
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

function runCli(args, stateDirectory) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [hostCli, ...args], {
      cwd: projectRoot,
      env: { ...process.env, BILIBILI_CURATOR_HOST_STATE_DIR: stateDirectory },
      stdio: ["ignore", "pipe", "pipe"]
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
  });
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
    short_description: "用于验证每日队列边界。",
    intent: "从当前合法候选中领取一条。",
    context: {
      attention_mode: "full",
      screen_availability: "available",
      desired_outcome: "informed"
    },
    preferences: {
      topics: {},
      content_types: {},
      creator_styles: {},
      duration_minutes: { min: 0, max: 600 },
      information_density: "medium",
      minimum_listenability: "very_low",
      maximum_visual_dependency: "very_high",
      maximum_emotional_intensity: "very_high",
      pace: ["steady"]
    },
    hard_constraints: {
      excluded_topics: [],
      excluded_content_types: [],
      minimum_quality: 0
    },
    ranking_weights: {
      user_profile: 0.2,
      scene_fit: 0.4,
      quality: 0.2,
      freshness: 0.1,
      novelty: 0.1
    },
    runtime_metadata: {
      temporary: false,
      persist_to_profile: false,
      persist_to_preset: true,
      published_at: NOW
    }
  };
}

function video(index, overrides = {}) {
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
    published_at: "2026-07-30T12:00:00.000Z",
    duration_seconds: 600,
    quality_score: 0.8,
    availability: "available",
    ai_tags: {
      topics: ["科技"],
      content_types: ["知识讲解"],
      creator_styles: ["严谨理性"],
      duration_bucket: "medium",
      information_density: "medium",
      listenability: "high",
      visual_dependency: "medium",
      emotional_intensity: "medium",
      pace: "steady",
      suitable_scenes: [],
      tagging_metadata: {
        source: "rule-v1",
        confidence: 0.8,
        version: "4.1",
        needs_llm_enrichment: true,
        field_confidence: Object.fromEntries([
          "topics", "content_types", "creator_styles", "duration_bucket",
          "information_density", "listenability", "visual_dependency",
          "emotional_intensity", "pace", "suitable_scenes"
        ].map((field) => [field, "known"]))
      }
    },
    ...overrides
  };
}
