#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import {
  buildSceneCompilationRequest,
  resolveSceneCompilation,
  validateSceneCompilationOutput
} from "../src/scene-compiler/index.mjs";
import {
  DEFAULT_ELIGIBILITY_PROFILE,
  ELIGIBILITY_MODES,
  evaluateEligibility
} from "../src/recommendation-core/eligibility.mjs";

const now = "2026-07-24T08:00:00.000Z";
const presetSceneCards = JSON.parse(
  await readFile(new URL("../data/scene-cards.json", import.meta.url), "utf8")
).filter((scene) => scene.type === "preset");
const request = buildSceneCompilationRequest({
  userDescription: "整理资料时想听科技和商业内容",
  profileSummary: "偏好理性讲解，可接受中高信息密度。",
  profileId: "profile_stage3_smoke",
  profileSummaryVersion: "profile-summary-smoke-v1",
  requestId: "req_stage3_smoke",
  now,
  presetSceneCards
});
const hermesOutput = makeHermesOutput(request);
const accepted = resolveSceneCompilation({ request, hermesOutput, presetSceneCards });
const fixedScene = presetSceneCards[0];
if (!fixedScene) throw new TypeError("场景编译 smoke 至少需要一张运行时 Scene Card");
const video = makeVideo();
const fixedEligibility = evaluateEligibility(video, fixedScene, DEFAULT_ELIGIBILITY_PROFILE, null, {
  eligibilityMode: ELIGIBILITY_MODES.REALTIME_HARD
});
const customEligibility = evaluateEligibility(video, accepted.scene_card, DEFAULT_ELIGIBILITY_PROFILE, null, {
  eligibilityMode: ELIGIBILITY_MODES.REALTIME_HARD
});

const explicitNoScreenRequest = buildSceneCompilationRequest({
  userDescription: "开车回家，只听不看画面",
  profileSummary: "偏好理性讲解，可接受中高信息密度。",
  profileId: "profile_stage3_smoke",
  requestId: "req_stage3_no_screen_smoke",
  now,
  presetSceneCards
});
const unsafeNoScreenOutput = makeHermesOutput(explicitNoScreenRequest, "available");
const unsafeNoScreenErrors = validateSceneCompilationOutput(unsafeNoScreenOutput, explicitNoScreenRequest);

const fallbackRequest = buildSceneCompilationRequest({
  userDescription: "通勤路上想听点新内容",
  profileSummary: "偏好理性讲解，可接受中高信息密度。",
  profileId: "profile_stage3_smoke",
  fallbackSceneId: fixedScene.scene_id,
  requestId: "req_stage3_fallback_smoke",
  now,
  presetSceneCards
});
const fallback = resolveSceneCompilation({
  request: fallbackRequest,
  hermesOutput: null,
  presetSceneCards
});
const clarification = resolveSceneCompilation({
  request,
  hermesOutput: null,
  presetSceneCards
});
const serializedInput = JSON.stringify(request.hermes_input);

const checks = {
  minimized_input: serializedInput.includes("user_request")
    && serializedInput.includes("profile_summary")
    && serializedInput.includes("preset_scenes")
    && !serializedInput.includes("watch_history"),
  valid_temporary_scene: accepted.accepted
    && accepted.source === "hermes"
    && accepted.scene_spec.scene_type === "temporary",
  conservative_screen_reason: accepted.scene_spec.context.screen_availability === "occasional"
    && accepted.scene_spec.assumptions.some((item) => item.field === "context.screen_availability"),
  explicit_screen_guard: unsafeNoScreenErrors.some((item) => item.code === "conflicts_with_explicit_no_screen"),
  shared_filter_interface: fixedEligibility.eligible
    && customEligibility.eligible
    && fixedEligibility.policy_version === ELIGIBILITY_MODES.REALTIME_HARD
    && customEligibility.policy_version === ELIGIBILITY_MODES.REALTIME_HARD,
  temporary_not_persisted: accepted.persist_to_profile === false
    && accepted.scene_card.runtime_metadata.persist_to_profile === false,
  preset_fallback: fallback.source === "preset_fallback"
    && fallback.fallback_action === "use_preset_scene"
    && fallback.scene_card.scene_id === fixedScene.scene_id,
  clarification_fallback: clarification.source === "clarification_required"
    && clarification.fallback_action === "request_user_clarification"
};

const result = {
  schema_version: "1.0",
  command: "task-012-stage3-scene-compiler-smoke",
  passed: Object.values(checks).every(Boolean),
  checks
};

process.stdout.write(`${JSON.stringify(result)}\n`);
if (!result.passed) process.exitCode = 1;

function makeHermesOutput(compilationRequest, screenAvailability = "occasional") {
  const template = compilationRequest.hermes_input.preset_scenes[0];
  const userRef = compilationRequest.hermes_input.user_request.evidence_ref_id;
  const confidenceFields = [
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
  return {
    schema_version: "1.0",
    contract_type: "SceneSpec",
    generated_by: {
      runtime: "hermes",
      role: "scene_compiler",
      prompt_version: compilationRequest.prompt_version
    },
    evidence_refs: structuredClone(compilationRequest.evidence_refs),
    field_confidence: confidenceFields.map((field) => ({
      field,
      status: "known",
      score: 0.86,
      evidence_ref_ids: [userRef]
    })),
    generated_at: compilationRequest.created_at,
    valid_until: compilationRequest.expires_at,
    fallback_reasons: [],
    review_reasons: [],
    scene_id: compilationRequest.scene_id,
    scene_type: "temporary",
    name: "本轮资料整理",
    short_description: "整理资料时收听科技和商业内容。",
    intent: "在完成手头任务时获得适量的新信息。",
    context: {
      ...structuredClone(template.context),
      screen_availability: screenAvailability
    },
    soft_preferences: structuredClone(template.preferences),
    hard_constraints: structuredClone(template.hard_constraints),
    ranking_weights: structuredClone(template.ranking_weights),
    assumptions: compilationRequest.screen_condition.explicit
      ? []
      : [{
          field: "context.screen_availability",
          assumed_value: screenAvailability,
          reason: "用户在整理资料，因此保守按只能偶尔看屏幕处理。",
          evidence_ref_ids: [userRef]
        }]
  };
}

function makeVideo() {
  return {
    video_id: "stage3-smoke-video",
    title: "科技商业趋势解读",
    up_name: "测试创作者",
    url: "https://example.invalid/video/stage3-smoke-video",
    duration_seconds: 20 * 60,
    basic_stats: { views: 100_000, likes: 5_000, favorites: 1_500 },
    ai_tags: {
      topics: ["科技", "商业"],
      content_types: ["资讯解读"],
      creator_styles: ["严谨理性"],
      duration_bucket: "medium",
      information_density: "high",
      listenability: "high",
      visual_dependency: "low",
      emotional_intensity: "medium",
      pace: "steady",
      suitable_scenes: [fixedScene.scene_id],
      tagging_metadata: {
        field_confidence: {
          listenability: "known",
          visual_dependency: "known"
        }
      }
    },
    quality_score: 0.8,
    availability: "available"
  };
}
