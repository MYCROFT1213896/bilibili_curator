import {
  DEFAULT_ELIGIBILITY_MODE,
  DEFAULT_ELIGIBILITY_PROFILE as DEFAULT_USER_PROFILE,
  evaluateEligibility
} from "../recommendation-core/eligibility.mjs";
import { calculateSceneFitScore } from "../recommendation-core/recommender.mjs";

export const DEFAULT_SCENE_FILTER_OPTIONS = Object.freeze({
  sceneFitThreshold: 0.4,
  minimumCandidates: 6,
  eligibilityMode: DEFAULT_ELIGIBILITY_MODE
});

/**
 * 构建可重建的场景候选缓存。
 * 硬约束完全复用实时资格函数；场景匹配阈值只负责缩小缓存，不是实时资格真相源。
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
      const eligibility = evaluateEligibility(
        video,
        scene,
        options.userProfile ?? DEFAULT_USER_PROFILE,
        options.feedbackState ?? null,
        { eligibilityMode: settings.eligibilityMode }
      );
      const reasons = eligibility.eligible ? [] : [eligibility.code];
      const sceneFitScore = calculateSceneFitScore(video, scene).score;
      if (eligibility.eligible && sceneFitScore < settings.sceneFitThreshold) reasons.push("scene_fit_score_low");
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
      eligibility_mode: settings.eligibilityMode,
      by_scene: byScene
    },
    warnings
  };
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
