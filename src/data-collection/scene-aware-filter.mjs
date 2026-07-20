import { calculateSceneFitScore } from "../recommendation-core/recommender.mjs";
import { ORDINAL_LEVELS } from "../recommendation-core/schema.mjs";

export const DEFAULT_SCENE_FILTER_OPTIONS = Object.freeze({
  sceneFitThreshold: 0.4,
  minimumCandidates: 6
});

/**
 * 第三层场景化淘汰过滤器。
 * 每个场景独立过滤；未知字段不参与硬淘汰，低置信度的等级约束放宽一级。
 */
export function applySceneAwareFilter(videos, sceneConfigs, options = {}) {
  assertInputs(videos, sceneConfigs);
  const settings = { ...DEFAULT_SCENE_FILTER_OPTIONS, ...options };
  assertSettings(settings);
  const candidatesByScene = new Map();
  const rejectedByScene = new Map();
  const byScene = {};
  const warnings = [];

  for (const scene of sceneConfigs) {
    assertScene(scene);
    const accepted = [];
    const rejected = [];
    const reasonCounts = {};
    for (const video of videos) {
      const reasons = hardConstraintReasons(video, scene);
      const sceneFitScore = calculateSceneFitScore(video, scene).score;
      if (sceneFitScore < settings.sceneFitThreshold) reasons.push("scene_fit_score_low");
      const uniqueReasons = [...new Set(reasons)];
      if (uniqueReasons.length === 0) accepted.push(video);
      else {
        rejected.push({ video, reasons: uniqueReasons, sceneFitScore });
        for (const reason of uniqueReasons) reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1;
      }
    }
    candidatesByScene.set(scene.scene_id, accepted);
    rejectedByScene.set(scene.scene_id, rejected);
    byScene[scene.scene_id] = {
      input_count: videos.length,
      output_count: accepted.length,
      rejected_count: rejected.length,
      rejection_rate: ratio(rejected.length, videos.length),
      rejected_reasons: reasonCounts
    };
    if (accepted.length < settings.minimumCandidates) {
      warnings.push(`场景 ${scene.scene_id} 仅剩 ${accepted.length} 条候选，低于最小候选数 ${settings.minimumCandidates}`);
    }
  }

  return {
    candidatesByScene,
    rejectedByScene,
    stats: {
      input_count: videos.length,
      scene_fit_threshold: settings.sceneFitThreshold,
      minimum_candidates: settings.minimumCandidates,
      by_scene: byScene
    },
    warnings
  };
}

function hardConstraintReasons(video, scene) {
  const tags = video?.ai_tags ?? {};
  const prefs = scene.preferences ?? {};
  const hard = scene.hard_constraints ?? {};
  const reasons = [];
  if (violatesMinimum(tags.listenability, prefs.minimum_listenability, confidence(tags, "listenability"))) {
    reasons.push("listenability_too_low");
  }
  if (violatesMaximum(tags.visual_dependency, prefs.maximum_visual_dependency, confidence(tags, "visual_dependency"))) {
    reasons.push("visual_dependency_too_high");
  }
  if (violatesMaximum(tags.emotional_intensity, prefs.maximum_emotional_intensity, confidence(tags, "emotional_intensity"))) {
    reasons.push("emotional_intensity_too_high");
  }
  if (confidence(tags, "topics") !== "unknown" && hasOverlap(tags.topics, hard.excluded_topics)) {
    reasons.push("excluded_topics");
  }
  if (confidence(tags, "content_types") !== "unknown" && hasOverlap(tags.content_types, hard.excluded_content_types)) {
    reasons.push("excluded_content_types");
  }
  return reasons;
}

function violatesMinimum(actual, required, fieldConfidence) {
  if (!required || fieldConfidence === "unknown") return false;
  const actualIndex = ORDINAL_LEVELS.indexOf(actual);
  const requiredIndex = ORDINAL_LEVELS.indexOf(required);
  if (actualIndex < 0 || requiredIndex < 0) return false;
  const relaxedRequired = fieldConfidence === "low_confidence" ? Math.max(0, requiredIndex - 1) : requiredIndex;
  return actualIndex < relaxedRequired;
}

function violatesMaximum(actual, maximum, fieldConfidence) {
  if (!maximum || fieldConfidence === "unknown") return false;
  const actualIndex = ORDINAL_LEVELS.indexOf(actual);
  const maximumIndex = ORDINAL_LEVELS.indexOf(maximum);
  if (actualIndex < 0 || maximumIndex < 0) return false;
  const relaxedMaximum = fieldConfidence === "low_confidence"
    ? Math.min(ORDINAL_LEVELS.length - 1, maximumIndex + 1)
    : maximumIndex;
  return actualIndex > relaxedMaximum;
}

function confidence(tags, field) {
  return tags?.tagging_metadata?.field_confidence?.[field] ?? "known";
}

function hasOverlap(values, excluded) {
  const excludedSet = new Set(Array.isArray(excluded) ? excluded : []);
  return Array.isArray(values) && values.some((value) => excludedSet.has(value));
}

function ratio(numerator, denominator) {
  return denominator === 0 ? 0 : Math.round((numerator / denominator) * 1000) / 1000;
}

function assertInputs(videos, sceneConfigs) {
  if (!Array.isArray(videos)) throw new TypeError("videos 必须是数组");
  if (!Array.isArray(sceneConfigs)) throw new TypeError("sceneConfigs 必须是数组");
}

function assertScene(scene) {
  if (!scene || typeof scene.scene_id !== "string" || !scene.scene_id) throw new TypeError("每个场景必须包含 scene_id");
}

function assertSettings(settings) {
  if (!Number.isFinite(settings.sceneFitThreshold) || settings.sceneFitThreshold < 0 || settings.sceneFitThreshold > 1) {
    throw new TypeError("sceneFitThreshold 必须在 0 到 1 之间");
  }
  if (!Number.isInteger(settings.minimumCandidates) || settings.minimumCandidates < 0) {
    throw new TypeError("minimumCandidates 必须是非负整数");
  }
}
