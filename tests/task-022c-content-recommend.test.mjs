import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import test from "node:test";
import {
  createHostFoundation,
  HOST_FINAL_SELECTION_PROMPT_VERSION,
  HOST_PROFILE_SCHEMA_VERSION,
  HOST_SCENE_SELECTION_SCHEMA_VERSION
} from "../src/host/index.mjs";
import {
  analyzeHostImportGraph,
  HOST_FROZEN_IMPORTS
} from "../src/host/import-boundary.mjs";

const NOW = "2026-07-31T12:00:00.000Z";
const EXPIRES = "2026-07-31T12:30:00.000Z";
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hostCli = join(projectRoot, "tools/curator-host-cli.mjs");

test("内容刷新经 staging 校验后发布，失败不会覆盖上一份 active 池", async (t) => {
  const foundation = await fixtureFoundation(t);
  const first = await refreshContent(foundation, [video(1), video(2)], 0, "content_001");
  assert.equal(first.version, 1);
  assert.equal(first.item_count, 2);
  assert.equal((await refreshContent(foundation, [video(1), video(2)], 0, "content_001")).replayed, true);

  await assert.rejects(refreshContent(foundation, [video(3, {
    url: "https://example.invalid/not-bilibili"
  })], 1, "content_invalid"), { code: "HOST_CONTENT_VALIDATION_FAILED" });
  const inspected = await foundation.content.inspect();
  assert.equal(inspected.version, 1);
  assert.equal(inspected.item_count, 2);
  assert.equal(inspected.staging_status, "rejected");

  await assert.rejects(refreshContent(foundation, [video(4, {
    ai_tags: { ...video(4).ai_tags, topics: ["不存在的主题"] }
  })], 1, "content_unknown_taxonomy"), { code: "HOST_CONTENT_VALIDATION_FAILED" });
  assert.equal((await foundation.content.inspect()).version, 1);
  await assert.rejects(foundation.content.refresh({
    base_version: 1,
    idempotency_key: "content_secret",
    pool_id: "pool_secret",
    source_kind: "public_bilibili_api",
    generated_at: NOW,
    cookie: "SESSDATA=forbidden",
    items: []
  }), { code: "HOST_CONTENT_SENSITIVE_INPUT" });
});

test("99/100/101 个合法候选分别发送 99/100/100 个，并保持内容池源顺序", async (t) => {
  const foundation = await fixtureFoundation(t);
  await establishProfileAndScene(foundation, "scene_source_main");
  for (const [index, count] of [99, 100, 101].entries()) {
    const items = Array.from({ length: count }, (_, itemIndex) => video(itemIndex + 1));
    await refreshContent(foundation, items, index, `content_count_${count}`);
    const prepared = await foundation.recommend.prepare({
      request_id: `recommend_count_${count}`,
      profile_id: "profile_fixture",
      scene_request_id: "scene_source_main",
      idempotency_key: `recommend_count_${count}_idem`,
      current_request: "本轮只要求在合法候选中做语义终选。",
      now: NOW
    });
    const request = prepared.request;
    assert.equal(request.candidate_snapshot.eligible_total, count);
    assert.equal(request.candidate_snapshot.sent_count, Math.min(count, 100));
    assert.equal(request.candidate_snapshot.truncated, count > 100);
    assert.deepEqual(
      request.hermes_input.candidates.map((item) => item.video_id),
      items.slice(0, 100).map((item) => item.video_id)
    );
    assert.equal(request.candidate_snapshot.view_hash, request.candidate_snapshot_hash);
  }
});

test("设置与反馈只改变本地候选资格，不泄露账本、过滤 ID 或原因", async (t) => {
  const foundation = await fixtureFoundation(t);
  await establishProfileAndScene(foundation, "scene_source_filter");
  const blocked = video(1, { up_name: "明确屏蔽创作者" });
  const disliked = video(2, { title: "本地明确不喜欢的内容" });
  const saved = video(3, { title: "已经加入稍后看的内容" });
  const eligible = video(4, { title: "唯一合法候选" });
  await refreshContent(foundation, [blocked, disliked, saved, eligible], 0, "content_filter");
  await foundation.settings.update({
    profile_id: "profile_fixture",
    base_version: 0,
    idempotency_key: "settings_filter",
    blocked_creators: [blocked.up_name]
  });
  await foundation.feedback.record({
    event_id: "feedback_dislike_002",
    profile_id: "profile_fixture",
    video_id: disliked.video_id,
    action: "dislike",
    base_version: 0,
    occurred_at: NOW
  });
  await foundation.feedback.record({
    event_id: "feedback_later_003",
    profile_id: "profile_fixture",
    video_id: saved.video_id,
    action: "later",
    base_version: 1,
    occurred_at: NOW
  });
  const prepared = await foundation.recommend.prepare({
    request_id: "recommend_filter",
    profile_id: "profile_fixture",
    scene_request_id: "scene_source_filter",
    idempotency_key: "recommend_filter_idem",
    now: NOW
  });
  assert.deepEqual(
    prepared.request.hermes_input.candidates.map((item) => item.video_id),
    [eligible.video_id]
  );
  const serialized = JSON.stringify(prepared.request);
  assert(!serialized.includes(blocked.up_name));
  assert(!serialized.includes(disliked.video_id));
  assert(!serialized.includes(saved.video_id));
  assert(!serialized.includes("globally_blocked_creator"));
  assert(!serialized.includes("user_disliked"));
  assert(!serialized.includes("watch_history"));
  assert(!serialized.includes("profile-facts"));
  assert(!serialized.includes("/Users/"));
  assert(!serialized.toLowerCase().includes("cookie"));
});

test("当前语义要求、Scene 软偏好与旧冻结配置都不参与候选快照", async (t) => {
  const foundation = await fixtureFoundation(t);
  await establishProfileAndScene(foundation, "scene_soft_ai", {
    preferences: { topics: { AI: 1 } },
    ranking_weights: { user_profile: 1, scene_fit: 0, quality: 0, freshness: 0, novelty: 0 }
  });
  await establishScene(foundation, "scene_soft_travel", {
    preferences: { topics: { 旅行: 1 } },
    ranking_weights: { user_profile: 0, scene_fit: 0, quality: 0, freshness: 1, novelty: 0 }
  });
  await refreshContent(foundation, [
    video(1, { ai_tags: { ...video(1).ai_tags, topics: ["AI"] } }),
    video(2, { ai_tags: { ...video(2).ai_tags, topics: ["旅行"] } })
  ], 0, "content_soft_independence");
  const first = await prepareFor(foundation, "recommend_soft_ai", "scene_soft_ai", "只想看 AI");
  const second = await prepareFor(foundation, "recommend_soft_travel", "scene_soft_travel", "只想看旅行");
  assert.deepEqual(first.hermes_input.candidates, second.hermes_input.candidates);
  assert.equal(first.candidate_snapshot_hash, second.candidate_snapshot_hash);

  const graph = await analyzeHostImportGraph({ rootDirectory: projectRoot });
  assert.deepEqual(graph.violations, []);
  assert(graph.files.includes("src/recommendation-core/taxonomy.mjs"));
  assert(!graph.files.includes("src/recommendation-core/taxonomy-hierarchy.mjs"));
  assert(!graph.files.includes("src/user-memory/taste-profiles.mjs"));
  assert(!graph.files.some((file) => HOST_FROZEN_IMPORTS.includes(file)));
  const source = await readFile(join(projectRoot, "src/host/recommend-store.mjs"), "utf8");
  assert(!/recall|tasteProfile|hierarchyAware|recommendForScene/.test(source));
});

test("FinalSelection 拒绝候选外、错请求、错哈希、陌生证据和伪造 runtime，并最多重试一次", async (t) => {
  const foundation = await fixtureFoundation(t);
  await establishProfileAndScene(foundation, "scene_source_contract");
  await refreshContent(foundation, [video(1), video(2)], 0, "content_contract");
  const mutations = [
    (value) => { value.selections[0].video_id = "BVoutside0000"; },
    (value) => { value.request_id = "recommend_other"; },
    (value) => { value.candidate_snapshot_hash = "0".repeat(64); },
    (value) => {
      value.evidence_refs[0] = { ...value.evidence_refs[0], ref_id: "candidate_snapshot:foreign" };
    },
    (value) => { value.generated_by.runtime = "deterministic"; }
  ];
  for (const [index, mutate] of mutations.entries()) {
    const request = await prepareFor(
      foundation,
      `recommend_contract_${index}`,
      "scene_source_contract",
      null
    );
    const valid = finalSelection(request, [request.hermes_input.candidates[0].video_id]);
    const candidate = structuredClone(valid);
    mutate(candidate);
    const rejected = await foundation.recommend.resolve({
      request_id: request.request_id,
      idempotency_key: `resolve_invalid_${index}`,
      final_selection: candidate
    });
    assert.equal(rejected.status, "retry_required");
    assert.equal(rejected.attempts_remaining, 1);
    assert.equal((await foundation.recommend.resolve({
      request_id: request.request_id,
      idempotency_key: `resolve_invalid_${index}`,
      final_selection: candidate
    })).replayed, true);
    if (index === 0) {
      const exhausted = await foundation.recommend.resolve({
        request_id: request.request_id,
        idempotency_key: "resolve_invalid_second",
        final_selection: {}
      });
      assert.equal(exhausted.status, "no_selection");
      assert.equal(exhausted.attempts_remaining, 0);
    }
  }
});

test("FinalSelection 过期与画像/场景/内容漂移会被明确拒绝", async (t) => {
  let nowMs = Date.parse(NOW);
  const foundation = await fixtureFoundation(t, { clock: () => new Date(nowMs) });
  await establishProfileAndScene(foundation, "scene_source_drift");
  await refreshContent(foundation, [video(1)], 0, "content_drift_1");
  const request = await prepareFor(foundation, "recommend_drift", "scene_source_drift", null);
  nowMs += 10 * 60_000;
  const expired = finalSelection(request, [request.hermes_input.candidates[0].video_id], {
    valid_until: new Date(Date.parse(NOW) + 5 * 60_000).toISOString()
  });
  const expiredResult = await foundation.recommend.resolve({
    request_id: request.request_id,
    idempotency_key: "resolve_expired",
    final_selection: expired
  });
  assert.equal(expiredResult.status, "retry_required");
  assert(expiredResult.validation_errors.some((item) => item.code === "selection_expired"));

  nowMs = Date.parse(NOW);
  await refreshContent(foundation, [video(1)], 1, "content_drift_2");
  await assert.rejects(foundation.recommend.resolve({
    request_id: request.request_id,
    idempotency_key: "resolve_drift",
    final_selection: finalSelection(request, [request.hermes_input.candidates[0].video_id])
  }), { code: "HOST_SNAPSHOT_DRIFT" });
});

test("展示前失效只从 Hermes 已选子集删除，不补位、不重做快照并记录 shown", async (t) => {
  const checked = [];
  const foundation = await fixtureFoundation(t, {
    availabilityChecker: {
      async check(videoId) {
        checked.push(videoId);
        return {
          schema_version: "1.0",
          status: checked.length === 1 ? "unavailable" : "available",
          bvid: videoId,
          checked_at: NOW,
          code: checked.length === 1 ? "BILIBILI_REJECTED_VIDEO" : "VERIFIED",
          retryable: false
        };
      }
    }
  });
  await establishProfileAndScene(foundation, "scene_source_subset");
  await refreshContent(foundation, [video(1), video(2), video(3)], 0, "content_subset");
  const request = await prepareFor(foundation, "recommend_subset", "scene_source_subset", null);
  const selectedIds = request.hermes_input.candidates.slice(0, 2).map((item) => item.video_id);
  const resolved = await foundation.recommend.resolve({
    request_id: request.request_id,
    idempotency_key: "resolve_subset",
    final_selection: finalSelection(request, selectedIds)
  });
  assert.equal(resolved.status, "selected");
  assert.equal(resolved.selections.length, 1);
  assert.equal(resolved.selections[0].video_id, selectedIds[1]);
  assert.equal(resolved.selections[0].rank, 1);
  assert.equal(resolved.selections[0].source_rank, 2);
  assert.equal(resolved.invalidated_selection_count, 1);
  assert.deepEqual(checked, selectedIds);
  assert(!checked.includes(request.hermes_input.candidates[2].video_id));
  assert.equal((await foundation.feedback.inspect()).event_count, 1);
  const replay = await foundation.recommend.resolve({
    request_id: request.request_id,
    idempotency_key: "resolve_subset",
    final_selection: finalSelection(request, selectedIds)
  });
  assert.equal(replay.replayed, true);
  assert.equal((await foundation.feedback.inspect()).event_count, 1);
});

test("实时终选写 shown 后中断会冻结收口时间，原输入重放不产生幂等冲突", async (t) => {
  let nowMs = Date.parse(NOW);
  let interrupt = true;
  const foundation = await fixtureFoundation(t, {
    clock: () => new Date(nowMs),
    availabilityChecker: {
      async check(videoId) {
        return {
          schema_version: "1.0",
          status: "available",
          bvid: videoId,
          checked_at: new Date(nowMs).toISOString(),
          code: "VERIFIED",
          retryable: false
        };
      }
    },
    recommendHooks: {
      async afterFeedback() {
        if (interrupt) {
          interrupt = false;
          throw new Error("synthetic crash after recommend feedback");
        }
      }
    }
  });
  await establishProfileAndScene(foundation, "scene_source_recovery");
  await refreshContent(foundation, [video(1)], 0, "content_recovery");
  const request = await prepareFor(foundation, "recommend_recovery", "scene_source_recovery", null);
  const input = {
    request_id: request.request_id,
    idempotency_key: "resolve_recovery",
    final_selection: finalSelection(request, [request.hermes_input.candidates[0].video_id])
  };
  await assert.rejects(foundation.recommend.resolve(input), /synthetic crash/);
  assert.equal((await foundation.feedback.inspect()).event_count, 1);
  nowMs += 60_000;
  const recovered = await foundation.recommend.resolve(input);
  assert.equal(recovered.status, "selected");
  assert.equal((await foundation.feedback.inspect()).event_count, 1);
  assert.equal((await foundation.recommend.resolve(input)).replayed, true);
});

test("空候选接受 no_selection 且不会调用可用性检查", async (t) => {
  let availabilityCalls = 0;
  const foundation = await fixtureFoundation(t, {
    availabilityChecker: { async check() { availabilityCalls += 1; } }
  });
  await establishProfileAndScene(foundation, "scene_source_empty");
  await refreshContent(foundation, [], 0, "content_empty");
  const request = await prepareFor(foundation, "recommend_empty", "scene_source_empty", null);
  assert.equal(request.candidate_snapshot.eligible_total, 0);
  const resolved = await foundation.recommend.resolve({
    request_id: request.request_id,
    idempotency_key: "resolve_empty",
    final_selection: finalSelection(request, [])
  });
  assert.equal(resolved.status, "no_selection");
  assert.equal(availabilityCalls, 0);
});

test("022-C CLI 内容门面只输出一个去标识化 JSON", async (t) => {
  const foundation = await fixtureFoundation(t);
  const root = foundation.stateStore.rootDirectory;
  const refreshed = await runCli(["content", "refresh"], root, {
    base_version: 0,
    idempotency_key: "cli_content_refresh",
    pool_id: "cli_public_pool",
    source_kind: "synthetic_fixture",
    generated_at: NOW,
    items: []
  });
  assert.equal(refreshed.code, 0);
  assert.equal(JSON.parse(refreshed.stdout).content_refresh.version, 1);
  assert.equal(refreshed.stderr, "");
  assert(!refreshed.stdout.includes(root));
  const inspected = await runCli(["content", "inspect"], root);
  assert.equal(inspected.code, 0);
  assert.equal(JSON.parse(inspected.stdout).content.item_count, 0);
  assert(!inspected.stdout.includes("stack"));
});

async function fixtureFoundation(t, options = {}) {
  const base = await mkdtemp(join(tmpdir(), "curator-host-022c-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "host");
  const foundation = createHostFoundation(root, {
    clock: options.clock ?? (() => new Date(NOW)),
    availabilityChecker: options.availabilityChecker,
    recommendHooks: options.recommendHooks
  });
  await foundation.stateStore.initialize();
  return foundation;
}

async function establishProfileAndScene(foundation, sceneRequestId, sceneOverrides = {}) {
  await foundation.stateStore.writeRecord("profiles/active.json", {
    schema_version: HOST_PROFILE_SCHEMA_VERSION,
    version: 1,
    profile_id: "profile_fixture",
    created_at: NOW,
    source_mode: "initial",
    source_behavior_version: 1,
    profile: minimalProfile()
  });
  await establishScene(foundation, sceneRequestId, sceneOverrides);
}

async function establishScene(foundation, requestId, overrides = {}) {
  const base = sceneCard(requestId);
  const scene = {
    ...base,
    ...overrides,
    preferences: {
      ...base.preferences,
      ...(overrides.preferences ?? {})
    },
    hard_constraints: {
      ...base.hard_constraints,
      ...(overrides.hard_constraints ?? {})
    }
  };
  await foundation.stateStore.ensureDirectory(`selections/${requestId}`);
  await foundation.stateStore.writeRecord(`selections/${requestId}/scene.json`, {
    schema_version: HOST_SCENE_SELECTION_SCHEMA_VERSION,
    request_id: requestId,
    profile_id: "profile_fixture",
    profile_version: 1,
    created_at: NOW,
    expires_at: EXPIRES,
    source: "hermes",
    scene_card: scene
  }, { preservePrevious: false });
}

async function refreshContent(foundation, items, baseVersion, suffix) {
  return foundation.content.refresh({
    base_version: baseVersion,
    idempotency_key: `refresh_${suffix}`,
    pool_id: `pool_${suffix}`,
    source_kind: "synthetic_fixture",
    generated_at: NOW,
    items
  });
}

async function prepareFor(foundation, requestId, sceneRequestId, currentRequest) {
  return (await foundation.recommend.prepare({
    request_id: requestId,
    profile_id: "profile_fixture",
    scene_request_id: sceneRequestId,
    idempotency_key: `${requestId}_idem`,
    ...(currentRequest ? { current_request: currentRequest } : {}),
    now: NOW
  })).request;
}

function finalSelection(request, selectedIds, overrides = {}) {
  const decision = selectedIds.length > 0 ? "selected" : "no_selection";
  return {
    schema_version: "1.0",
    contract_type: "FinalSelection",
    generated_by: {
      runtime: "hermes",
      role: "final_curator",
      prompt_version: HOST_FINAL_SELECTION_PROMPT_VERSION
    },
    evidence_refs: structuredClone(request.evidence_refs),
    field_confidence: (selectedIds.length > 0
      ? selectedIds.map((videoId) => `selection:${videoId}`)
      : ["selection"]
    ).map((field) => ({
      field,
      status: "known",
      score: 0.9,
      evidence_ref_ids: request.evidence_refs.map((item) => item.ref_id)
    })),
    generated_at: request.created_at,
    valid_until: overrides.valid_until ?? request.expires_at,
    fallback_reasons: [],
    review_reasons: [],
    request_id: request.request_id,
    candidate_snapshot_hash: request.candidate_snapshot_hash,
    decision,
    selections: selectedIds.map((videoId, index) => ({
      rank: index + 1,
      video_id: videoId,
      reason: "在合法候选中最符合当前画像与场景。",
      evidence_ref_ids: request.evidence_refs.map((item) => item.ref_id)
    })),
    decision_reason: decision === "selected" ? "按语义适配选择。" : "当前没有合适内容。"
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
    summary: "偏好证据充分、结构清晰的内容，其他结论保持谨慎。",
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
    uncertainties: ["合成样本有限。"],
    manual_corrections: []
  };
}

function sceneCard(requestId) {
  return {
    schema_version: "2.0",
    scene_id: `scene_${requestId}`,
    name: "合成实时场景",
    type: "temporary",
    short_description: "用于验证硬资格与终选边界。",
    intent: "选择一条当前可投递内容。",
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
      temporary: true,
      expires_at: EXPIRES
    }
  };
}

function video(index, overrides = {}) {
  const videoId = `BV${index.toString(36).padStart(10, "0")}`;
  const tags = {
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
        "topics",
        "content_types",
        "creator_styles",
        "duration_bucket",
        "information_density",
        "listenability",
        "visual_dependency",
        "emotional_intensity",
        "pace",
        "suitable_scenes"
      ].map((field) => [field, "known"]))
    }
  };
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
    ai_tags: tags,
    ...overrides
  };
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
    child.on("close", (code) => resolvePromise({
      code,
      stdout: stdout.trim(),
      stderr: stderr.trim()
    }));
    child.stdin.end(input === undefined ? "" : JSON.stringify(input));
  });
}
