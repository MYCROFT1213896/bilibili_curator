import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { applySceneAwareFilter } from "../src/data-collection/scene-aware-filter.mjs";
import { calculateSceneFitScore } from "../src/recommendation-core/recommender.mjs";

const realScenes = JSON.parse(await readFile(new URL("../data/scene-cards.json", import.meta.url), "utf8"));

test("每个场景独立执行等级和排除类型硬约束", () => {
  const focus = makeScene("focus", { minimum_listenability: "very_high" });
  const commute = makeScene("commute", {}, { excluded_content_types: ["游戏实况"] });
  const high = makeVideo("high", { listenability: "high" });
  const game = makeVideo("game", { content_types: ["游戏实况"] });
  const result = applySceneAwareFilter([high, game], [focus, commute], { sceneFitThreshold: 0, minimumCandidates: 0 });
  assert.ok(result.rejectedByScene.get("focus").find((item) => item.video.video_id === "high").reasons.includes("listenability_below_minimum"));
  assert.ok(result.rejectedByScene.get("commute").find((item) => item.video.video_id === "game").reasons.includes("scene_excluded_content_type"));
});

test("无屏幕场景对 unknown 和 low_confidence 均要求先复审", () => {
  const strict = makeScene("strict", {
    minimum_listenability: "very_high",
    maximum_visual_dependency: "very_low"
  });
  const unknown = makeVideo("unknown", { listenability: "very_low", visual_dependency: "very_high" }, {
    listenability: "unknown", visual_dependency: "unknown"
  });
  const relaxed = makeVideo("relaxed", { listenability: "high", visual_dependency: "low" }, {
    listenability: "low_confidence", visual_dependency: "low_confidence"
  });
  const result = applySceneAwareFilter([unknown, relaxed], [strict], { sceneFitThreshold: 0, minimumCandidates: 0 });
  assert.deepEqual(result.candidatesByScene.get("strict"), []);
  assert.ok(result.rejectedByScene.get("strict").every((item) => item.reasons.includes("listenability_review_required")));
});

test("场景匹配分低于 0.4 时淘汰，并对少于 6 条候选发出告警", () => {
  const scene = makeScene("story", {
    topics: { 故事: 1 }, content_types: { 故事叙述: 1 }, creator_styles: { 温和陪伴: 1 },
    duration_minutes: { min: 30, max: 60 }, information_density: "low",
    minimum_listenability: "very_high", maximum_visual_dependency: "very_low",
    maximum_emotional_intensity: "low", pace: ["relaxed"]
  });
  const mismatch = makeVideo("mismatch", {
    topics: ["科技"], content_types: ["教程"], creator_styles: ["严谨理性"],
    information_density: "high", listenability: "very_high", visual_dependency: "very_low",
    emotional_intensity: "very_high", pace: "fast", suitable_scenes: []
  });
  mismatch.duration_seconds = 45 * 60;
  const score = calculateSceneFitScore(mismatch, scene).score;
  assert.ok(score < 0.4, `受控样本分数应低于 0.4，实际为 ${score}`);
  const result = applySceneAwareFilter([mismatch], [scene]);
  assert.ok(result.rejectedByScene.get("story")[0].reasons.includes("scene_fit_score_low"));
  assert.equal(result.warnings.length, 1);
});

test("150 条 LLM 标签按四张场景卡过滤后每个场景保留 6-50 条", () => {
  const matching = realScenes.flatMap((scene) => Array.from({ length: 10 }, (_, index) => matchingVideo(scene, index)));
  const rejected = Array.from({ length: 110 }, (_, index) => makeVideo(`rejected-${index}`, {
    topics: ["游戏"], content_types: ["游戏实况"], creator_styles: ["视觉表达"],
    information_density: "very_high", listenability: "very_low", visual_dependency: "very_high",
    emotional_intensity: "very_high", pace: "fast", suitable_scenes: []
  }));
  const result = applySceneAwareFilter([...matching, ...rejected], realScenes);
  for (const scene of realScenes) {
    const count = result.candidatesByScene.get(scene.scene_id).length;
    assert.ok(count >= 6 && count <= 50, `${scene.scene_id} 候选数应在 6-50，实际为 ${count}`);
  }
  assert.deepEqual(result.warnings, []);
});

function makeScene(sceneId, preferences = {}, hardConstraints = {}) {
  return {
    scene_id: sceneId,
    context: { screen_availability: "none" },
    preferences: {
      topics: {}, content_types: {}, creator_styles: {}, duration_minutes: { min: 1, max: 300 },
      information_density: "medium", minimum_listenability: "very_low",
      maximum_visual_dependency: "very_high", maximum_emotional_intensity: "very_high",
      pace: ["relaxed", "steady", "fast"], ...preferences
    },
    hard_constraints: { excluded_topics: [], excluded_content_types: [], ...hardConstraints }
  };
}

function makeVideo(videoId, overrides = {}, confidence = {}) {
  return {
    video_id: videoId,
    duration_seconds: 40 * 60,
    quality_score: 0.9,
    availability: "available",
    ai_tags: {
      topics: ["故事"], content_types: ["故事叙述"], creator_styles: ["温和陪伴"],
      information_density: "low", listenability: "very_high", visual_dependency: "very_low",
      emotional_intensity: "low", pace: "relaxed", suitable_scenes: [],
      ...overrides,
      tagging_metadata: {
        field_confidence: {
          topics: "known", content_types: "known", creator_styles: "known", information_density: "known",
          listenability: "known", visual_dependency: "known", emotional_intensity: "known", pace: "known",
          suitable_scenes: "known", ...confidence
        }
      }
    }
  };
}

function matchingVideo(scene, index) {
  const prefs = scene.preferences;
  const video = makeVideo(`${scene.scene_id}-${index}`, {
    topics: [Object.keys(prefs.topics)[0]],
    content_types: [Object.keys(prefs.content_types)[0]],
    creator_styles: [Object.keys(prefs.creator_styles)[0]],
    information_density: prefs.information_density,
    listenability: prefs.minimum_listenability,
    visual_dependency: prefs.maximum_visual_dependency,
    emotional_intensity: prefs.maximum_emotional_intensity,
    pace: prefs.pace[0],
    suitable_scenes: [scene.scene_id]
  });
  video.duration_seconds = ((prefs.duration_minutes.min + prefs.duration_minutes.max) / 2) * 60;
  return video;
}
