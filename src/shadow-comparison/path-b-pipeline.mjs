import {
  calculateFreshnessScore,
  calculateQualityScore,
  calculateSceneFitScore
} from "../recommendation-core/recommender.mjs";

export const PATH_B_ALGORITHM_VERSION = "path-b-simple-v1";

/**
 * 对已由共享资格函数筛出的同一快照做独立简化排序。
 */
export function simplifiedSort(eligibleSnapshot, scene, options = {}) {
  const referenceTime = options.referenceTime;
  return eligibleSnapshot
    .map((item) => {
      const video = item?.video ?? item;
      const sceneFit = calculateSceneFitScore(video, scene).score;
      const quality = calculateQualityScore(video);
      const freshness = calculateFreshnessScore(video, referenceTime);
      const score = round(sceneFit * 0.6 + quality * 0.3 + freshness * 0.1);
      return {
        video,
        score,
        breakdown: {
          scene_fit: round(sceneFit),
          quality: round(quality),
          freshness: round(freshness)
        }
      };
    })
    .sort(comparePathBCandidates);
}

export function rankPathB(eligibleSnapshot, scene, options = {}) {
  const limit = Math.min(10, Math.max(0, Number(options.limit ?? 10)));
  const ranked = simplifiedSort(eligibleSnapshot, scene, options);
  return {
    algorithm_version: PATH_B_ALGORITHM_VERSION,
    reference_time: options.referenceTime ?? null,
    eligible_count: eligibleSnapshot.length,
    candidates: ranked.slice(0, limit)
  };
}

function comparePathBCandidates(left, right) {
  if (right.score !== left.score) return right.score - left.score;
  if (right.breakdown.quality !== left.breakdown.quality) return right.breakdown.quality - left.breakdown.quality;
  return String(left.video.video_id).localeCompare(String(right.video.video_id));
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}
