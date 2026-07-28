import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  buildSceneCompilationRequest,
  detectExplicitScreenConstraint,
  resolveSceneCompilation,
  SCENE_COMPILER_PROFILE_SUMMARY_MAX_CHARS,
  sceneSpecToSceneCard,
  validateSceneCompilationOutput,
  validateSceneCompilationRequest
} from "../src/scene-compiler/index.mjs";
import { PROFILE_SUMMARY_MAX_CHARS } from "../src/harness/profile-summary.mjs";
import {
  DEFAULT_USER_PROFILE,
  ELIGIBILITY_MODES,
  evaluateEligibility,
  recommendForScene
} from "../src/recommendation-core/recommender.mjs";

const NOW = "2026-07-24T08:00:00.000Z";
const PRESET_SCENES = JSON.parse(
  await readFile(new URL("../data/scene-cards.json", import.meta.url), "utf8")
);
const execFileAsync = promisify(execFile);
const CLI_PATH = fileURLToPath(new URL("../tools/scene-compiler-cli.mjs", import.meta.url));
const CONFIDENCE_FIELDS = [
  "context.attention_mode",
  "context.screen_availability",
  "context.desired_outcome",
  "soft_preferences.duration_minutes",
  "soft_preferences.information_density",
  "soft_preferences.minimum_listenability",
  "soft_preferences.maximum_visual_dependency",
  "soft_preferences.maximum_emotional_intensity",
  "soft_preferences.pace",
  "hard_constraints"
];

test("只把简单描述、最小画像摘要、固定模板和合法词表交给 Hermes", () => {
  const marker = "SHOULD_NOT_LEAVE_CALLER";
  const request = makeRequest({
    watchHistory: [{ title: marker }],
    rawProfile: { private_note: marker }
  });
  const serialized = JSON.stringify(request);

  assert.deepEqual(validateSceneCompilationRequest(request), []);
  assert.equal(request.role, "scene_compiler");
  assert.equal(request.hermes_input.user_request.description, "午后整理资料，想听科技和商业内容");
  assert.equal(request.hermes_input.profile_summary.summary, "偏好理性讲解，通常接受中高信息密度。");
  assert.equal(request.hermes_input.preset_scenes.length, PRESET_SCENES.length);
  assert.equal(request.output_schema.properties.scene_type.enum.includes("temporary"), true);
  assert.equal(serialized.includes(marker), false);
  assert.equal(serialized.includes("watchHistory"), false);
  assert.equal(serialized.includes("rawProfile"), false);

  assert.throws(
    () => makeRequest({ userDescription: "帮我通勤时听，Cookie=SESSDATA-secret" }),
    /禁止字段/
  );
});

test("终选画像摘要上限与装配链路同为 800，超过 400 的摘要可正常编译", () => {
  assert.equal(PROFILE_SUMMARY_MAX_CHARS, 800);
  assert.equal(SCENE_COMPILER_PROFILE_SUMMARY_MAX_CHARS, PROFILE_SUMMARY_MAX_CHARS);
  const profileSummary = "优先推荐可靠的深度内容。".repeat(40);
  assert.ok(Array.from(profileSummary).length > 400);
  assert.ok(Array.from(profileSummary).length <= 800);
  const request = makeRequest({ profileSummary });
  assert.equal(request.hermes_input.profile_summary.summary, profileSummary);
  assert.deepEqual(validateSceneCompilationRequest(request), []);
});

test("屏幕条件只识别明确表述，没有说明时返回 null", () => {
  assert.equal(detectExplicitScreenConstraint("开车，只听不看画面"), "none");
  assert.equal(detectExplicitScreenConstraint("现在不可以看屏幕"), "none");
  assert.equal(detectExplicitScreenConstraint("不方便一直看屏幕，只能偶尔看"), "occasional");
  assert.equal(detectExplicitScreenConstraint("现在不能持续看屏幕"), "occasional");
  assert.equal(detectExplicitScreenConstraint("我可以持续看屏幕"), "available");
  assert.equal(detectExplicitScreenConstraint("午后整理资料，想听科技内容"), null);
});

test("未说明屏幕条件时只接受保守推断，并要求保留可追溯理由", () => {
  const request = makeRequest();
  const output = makeHermesSceneSpec(request);

  assert.deepEqual(validateSceneCompilationOutput(output, request), []);
  const resolved = resolveSceneCompilation({
    request,
    hermesOutput: output,
    presetSceneCards: PRESET_SCENES
  });
  assert.equal(resolved.accepted, true);
  assert.equal(resolved.source, "hermes");
  assert.equal(resolved.persist_to_profile, false);
  assert.equal(resolved.scene_card.type, "temporary");
  assert.equal(resolved.scene_card.context.screen_availability, "occasional");
  assert.equal(resolved.scene_card.runtime_metadata.persist_to_profile, false);

  const noAssumption = structuredClone(output);
  noAssumption.assumptions = [];
  assert.ok(hasError(validateSceneCompilationOutput(noAssumption, request), "missing_screen_assumption"));

  const optimistic = structuredClone(output);
  optimistic.context.screen_availability = "available";
  optimistic.assumptions[0].assumed_value = "available";
  assert.ok(hasError(validateSceneCompilationOutput(optimistic, request), "non_conservative_inference"));
});

test("用户明确无屏幕或偶尔看时，SceneSpec 不得放宽条件", () => {
  const noScreenRequest = makeRequest({ userDescription: "开车回家，只听不看画面" });
  const invalidNoScreen = makeHermesSceneSpec(noScreenRequest, { screenAvailability: "occasional" });
  assert.ok(hasError(
    validateSceneCompilationOutput(invalidNoScreen, noScreenRequest),
    "conflicts_with_explicit_no_screen"
  ));
  const validNoScreen = makeHermesSceneSpec(noScreenRequest, { screenAvailability: "none" });
  assert.deepEqual(validateSceneCompilationOutput(validNoScreen, noScreenRequest), []);

  const occasionalRequest = makeRequest({ userDescription: "做饭时只能偶尔看屏幕" });
  const invalidOccasional = makeHermesSceneSpec(occasionalRequest, { screenAvailability: "available" });
  assert.ok(hasError(
    validateSceneCompilationOutput(invalidOccasional, occasionalRequest),
    "exceeds_explicit_screen_availability"
  ));
});

test("输出绑定当前请求、提示词、时效和证据集合", () => {
  const request = makeRequest();
  const output = makeHermesSceneSpec(request);

  const wrongScene = structuredClone(output);
  wrongScene.scene_id = "scene_temp_other";
  assert.ok(hasError(validateSceneCompilationOutput(wrongScene, request), "scene_id_mismatch"));

  const oldPrompt = structuredClone(output);
  oldPrompt.generated_by.prompt_version = "task-012-scene-compiler-v0";
  assert.ok(hasError(validateSceneCompilationOutput(oldPrompt, request), "prompt_version_mismatch"));

  const forgedEvidence = structuredClone(output);
  forgedEvidence.evidence_refs.push({
    ref_id: "rule:forged",
    kind: "deterministic_rule",
    source_version: "forged",
    observed_at: NOW
  });
  assert.ok(hasError(validateSceneCompilationOutput(forgedEvidence, request), "untrusted_evidence_ref"));

  const rewrittenEvidence = structuredClone(output);
  rewrittenEvidence.evidence_refs[0].source_version = "rewritten";
  assert.ok(hasError(validateSceneCompilationOutput(rewrittenEvidence, request), "evidence_ref_mismatch"));

  const missingProfileEvidence = structuredClone(output);
  const profileRef = request.hermes_input.profile_summary.evidence_ref_id;
  missingProfileEvidence.evidence_refs = missingProfileEvidence.evidence_refs
    .filter((item) => item.ref_id !== profileRef);
  assert.ok(hasError(
    validateSceneCompilationOutput(missingProfileEvidence, request),
    "missing_required_evidence_ref"
  ));

  const overlong = structuredClone(output);
  overlong.valid_until = "2026-07-24T09:00:00.000Z";
  assert.ok(hasError(validateSceneCompilationOutput(overlong, request), "exceeds_request_expiry"));

  const tamperedRequest = structuredClone(request);
  tamperedRequest.expires_at = "2026-07-24T09:00:00.000Z";
  assert.ok(hasError(validateSceneCompilationRequest(tamperedRequest), "ttl_exceeds_limit"));
  const optimisticRequest = structuredClone(request);
  optimisticRequest.screen_condition = { explicit: true, required_maximum: null };
  assert.ok(hasError(validateSceneCompilationRequest(optimisticRequest), "inconsistent_screen_condition"));

  assert.throws(
    () => makeRequest({ expiresAt: "2026-07-24T09:00:00.000Z" }),
    /不能超过请求时间/
  );
});

test("固定场景与自定义场景复用同一个 realtime-hard-v2 推荐接口", () => {
  const request = makeRequest();
  const custom = sceneSpecToSceneCard(makeHermesSceneSpec(request));
  const pool = makeContentPool([makeVideo("custom-shared-interface")]);
  const fixedResult = recommendForScene(
    PRESET_SCENES,
    pool,
    "scene_commute",
    DEFAULT_USER_PROFILE,
    null,
    { eligibilityMode: ELIGIBILITY_MODES.REALTIME_HARD }
  );
  const customResult = recommendForScene(
    [...PRESET_SCENES, custom],
    pool,
    custom.scene_id,
    DEFAULT_USER_PROFILE,
    null,
    { eligibilityMode: ELIGIBILITY_MODES.REALTIME_HARD }
  );

  assert.equal(fixedResult.top?.video.video_id, "custom-shared-interface");
  assert.equal(customResult.top?.video.video_id, "custom-shared-interface");
  assert.equal(
    evaluateEligibility(pool.items[0], PRESET_SCENES[0]).policy_version,
    ELIGIBILITY_MODES.REALTIME_HARD
  );
  assert.equal(
    evaluateEligibility(pool.items[0], custom).policy_version,
    ELIGIBILITY_MODES.REALTIME_HARD
  );
  assert.deepEqual(custom.preferences.topics, Object.fromEntries(
    makeHermesSceneSpec(request).soft_preferences.topics.map((item) => [item.value, item.weight])
  ));
});

test("Hermes 不可用或输出非法时，只回退固定场景或要求用户补充", () => {
  const fallbackRequest = makeRequest({ fallbackSceneId: "scene_commute" });
  const fallback = resolveSceneCompilation({
    request: fallbackRequest,
    hermesOutput: null,
    presetSceneCards: PRESET_SCENES
  });
  assert.equal(fallback.accepted, false);
  assert.equal(fallback.source, "preset_fallback");
  assert.equal(fallback.fallback_action, "use_preset_scene");
  assert.equal(fallback.scene_spec.scene_type, "preset_fallback");
  assert.equal(fallback.scene_card.scene_id, "scene_commute");
  assert.equal(fallback.persist_to_profile, false);

  const clarificationRequest = makeRequest();
  const clarification = resolveSceneCompilation({
    request: clarificationRequest,
    hermesOutput: null,
    presetSceneCards: PRESET_SCENES
  });
  assert.equal(clarification.accepted, false);
  assert.equal(clarification.source, "clarification_required");
  assert.equal(clarification.fallback_action, "request_user_clarification");
  assert.equal(clarification.scene_spec, null);
  assert.match(clarification.clarification_prompt, /屏幕/);
});

test("临时场景只作为本轮返回值，不修改输入画像、固定模板或 Hermes 原始输出", () => {
  const profile = { profile_id: "profile_stage3", summary: "只用于比较是否被修改。" };
  const scenes = structuredClone(PRESET_SCENES);
  const request = buildSceneCompilationRequest({
    userDescription: "整理资料时想听科技内容",
    profileSummary: profile.summary,
    profileId: profile.profile_id,
    presetSceneCards: scenes,
    now: NOW,
    requestId: "req_stage3_no_persist"
  });
  const output = makeHermesSceneSpec(request);
  const beforeProfile = JSON.stringify(profile);
  const beforeScenes = JSON.stringify(scenes);
  const beforeOutput = JSON.stringify(output);
  const resolved = resolveSceneCompilation({
    request,
    hermesOutput: output,
    presetSceneCards: scenes
  });

  resolved.scene_spec.name = "调用方局部修改";
  assert.equal(resolved.persist_to_profile, false);
  assert.equal(JSON.stringify(profile), beforeProfile);
  assert.equal(JSON.stringify(scenes), beforeScenes);
  assert.equal(JSON.stringify(output), beforeOutput);
});

test("Hermes 可通过 JSON 文件边界准备请求并提交结构化输出，不写正式状态", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "task012-stage3-"));
  const inputPath = join(temporaryDirectory, "input.json");
  const requestPath = join(temporaryDirectory, "request.json");
  const outputPath = join(temporaryDirectory, "output.json");
  try {
    await writeFile(inputPath, JSON.stringify({
      user_description: "午后整理资料，想听科技和商业内容",
      profile_summary: "偏好理性讲解，通常接受中高信息密度。",
      profile_id: "profile_stage3_cli",
      profile_summary_version: "profile-summary-cli-v1",
      request_id: "req_stage3_cli",
      now: NOW
    }));
    const prepared = await execFileAsync(process.execPath, [
      CLI_PATH,
      "prepare",
      "--input-file",
      inputPath
    ]);
    const request = JSON.parse(prepared.stdout);
    assert.deepEqual(validateSceneCompilationRequest(request), []);
    await writeFile(requestPath, JSON.stringify(request));
    await writeFile(outputPath, JSON.stringify(makeHermesSceneSpec(request)));

    const resolved = await execFileAsync(process.execPath, [
      CLI_PATH,
      "resolve",
      "--request-file",
      requestPath,
      "--output-file",
      outputPath
    ]);
    const result = JSON.parse(resolved.stdout);
    assert.equal(result.accepted, true);
    assert.equal(result.scene_card.type, "temporary");
    assert.equal(result.persist_to_profile, false);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

function makeRequest(overrides = {}) {
  return buildSceneCompilationRequest({
    userDescription: "午后整理资料，想听科技和商业内容",
    profileSummary: "偏好理性讲解，通常接受中高信息密度。",
    profileId: "profile_stage3",
    profileSummaryVersion: "profile-summary-test-v1",
    presetSceneCards: PRESET_SCENES,
    now: NOW,
    requestId: "req_stage3_request",
    ...overrides
  });
}

function makeHermesSceneSpec(request, overrides = {}) {
  const template = request.hermes_input.preset_scenes.find((item) => item.scene_id === "scene_commute")
    ?? request.hermes_input.preset_scenes[0];
  const userRef = request.hermes_input.user_request.evidence_ref_id;
  const screenAvailability = overrides.screenAvailability
    ?? request.screen_condition.required_maximum
    ?? "occasional";
  return {
    schema_version: "1.0",
    contract_type: "SceneSpec",
    generated_by: {
      runtime: "hermes",
      role: "scene_compiler",
      prompt_version: request.prompt_version
    },
    evidence_refs: structuredClone(request.evidence_refs),
    field_confidence: CONFIDENCE_FIELDS.map((field) => ({
      field,
      status: "known",
      score: 0.86,
      evidence_ref_ids: [userRef]
    })),
    generated_at: request.created_at,
    valid_until: request.expires_at,
    fallback_reasons: [],
    review_reasons: [],
    scene_id: request.scene_id,
    scene_type: "temporary",
    name: "本轮资料整理",
    short_description: "整理资料时收听科技和商业内容，不默认持续占用屏幕。",
    intent: "在完成手头任务时获得适量的新信息。",
    context: {
      ...structuredClone(template.context),
      screen_availability: screenAvailability
    },
    soft_preferences: structuredClone(template.preferences),
    hard_constraints: structuredClone(template.hard_constraints),
    ranking_weights: structuredClone(template.ranking_weights),
    assumptions: request.screen_condition.explicit
      ? []
      : [{
          field: "context.screen_availability",
          assumed_value: screenAvailability,
          reason: "用户描述了整理资料这一并行活动，因此保守按只能偶尔看屏幕处理。",
          evidence_ref_ids: [userRef]
        }]
  };
}

function makeVideo(videoId) {
  return {
    video_id: videoId,
    title: "科技商业趋势解读",
    up_name: "测试创作者",
    url: `https://example.invalid/video/${videoId}`,
    duration_seconds: 20 * 60,
    source: "controlled_test",
    collected_at: "2026-07-24T07:00:00.000Z",
    published_at: "2026-07-23T07:00:00.000Z",
    basic_stats: { views: 100_000, likes: 5_000, favorites: 1_500 },
    ai_tags: {
      taxonomy_version: "4.0",
      topics: ["科技", "商业"],
      content_types: ["资讯解读"],
      creator_styles: ["严谨理性"],
      duration_bucket: "medium",
      information_density: "high",
      listenability: "high",
      listenability_score: 0.8,
      visual_dependency: "low",
      emotional_intensity: "medium",
      pace: "steady",
      suitable_scenes: ["scene_commute"],
      tagging_metadata: {
        field_confidence: {
          topics: "known",
          content_types: "known",
          creator_styles: "known",
          duration_bucket: "known",
          information_density: "known",
          listenability: "known",
          visual_dependency: "known",
          emotional_intensity: "known",
          pace: "known",
          suitable_scenes: "known"
        }
      }
    },
    summary: "受控的阶段 3 接口复用测试视频。",
    quality_score: 0.8,
    availability: "available"
  };
}

function makeContentPool(items) {
  return {
    schema_version: "4.0",
    pool_id: "task012-stage3-controlled",
    name: "TASK-012 阶段 3 受控池",
    generated_at: NOW,
    items
  };
}

function hasError(errors, code) {
  return errors.some((item) => item.code === code);
}
