import {
  ELIGIBILITY_MODES,
  evaluateEligibility
} from "../recommendation-core/eligibility.mjs";
import { calculateSceneFitScore } from "../recommendation-core/recommender.mjs";

export const DEFAULT_MINIMUM_STRICT_CANDIDATES = 6;
export const DEFAULT_MINIMUM_SCENE_FIT = 0.4;

export function analyzeStrictSceneSupply(input = {}) {
  if (!Array.isArray(input.videos)) throw new TypeError("videos 必须是数组");
  if (!Array.isArray(input.sceneCards)) throw new TypeError("sceneCards 必须是数组");
  if (!Array.isArray(input.userProfiles) || input.userProfiles.length === 0) {
    throw new TypeError("userProfiles 必须是非空数组");
  }
  const minimumCandidates = input.minimumCandidates ?? DEFAULT_MINIMUM_STRICT_CANDIDATES;
  if (!Number.isInteger(minimumCandidates) || minimumCandidates < 1) {
    throw new TypeError("minimumCandidates 必须是正整数");
  }
  const minimumSceneFit = input.minimumSceneFit ?? DEFAULT_MINIMUM_SCENE_FIT;
  if (!Number.isFinite(minimumSceneFit) || minimumSceneFit < 0 || minimumSceneFit > 1) {
    throw new TypeError("minimumSceneFit 必须在 0 到 1 之间");
  }

  const scenes = {};
  for (const scene of input.sceneCards.filter((item) => item?.context?.screen_availability === "none")) {
    const eligibleIds = new Set();
    const hardEligibleIds = new Set();
    const byProfile = {};
    const aggregateRejections = {};
    for (const profile of input.userProfiles) {
      const rejectionCounts = {};
      let eligibleCount = 0;
      for (const video of input.videos) {
        const result = evaluateEligibility(video, scene, profile, null, {
          eligibilityMode: ELIGIBILITY_MODES.REALTIME_HARD
        });
        if (result.eligible) {
          hardEligibleIds.add(video.video_id);
          if (isSceneSpecificCandidate(video, scene, minimumSceneFit)) {
            eligibleCount += 1;
            eligibleIds.add(video.video_id);
          } else {
            rejectionCounts.semantic_scene_mismatch = (rejectionCounts.semantic_scene_mismatch ?? 0) + 1;
            aggregateRejections.semantic_scene_mismatch = (aggregateRejections.semantic_scene_mismatch ?? 0) + 1;
          }
        } else {
          const code = result.code ?? "unknown_rejection";
          rejectionCounts[code] = (rejectionCounts[code] ?? 0) + 1;
          aggregateRejections[code] = (aggregateRejections[code] ?? 0) + 1;
        }
      }
      byProfile[profile.profile_id] = {
        eligible_count: eligibleCount,
        rejection_counts: sortCounts(rejectionCounts)
      };
    }
    const eligibleVideos = input.videos.filter((video) => eligibleIds.has(video.video_id));
    scenes[scene.scene_id] = {
      eligible_count: eligibleIds.size,
      hard_eligible_count: hardEligibleIds.size,
      minimum_candidate_target: minimumCandidates,
      minimum_scene_fit: minimumSceneFit,
      ready: eligibleIds.size >= minimumCandidates,
      deficit: Math.max(0, minimumCandidates - eligibleIds.size),
      eligible_source_counts: countSources(eligibleVideos),
      aggregate_rejection_counts: sortCounts(aggregateRejections),
      by_profile: byProfile
    };
  }

  const entries = Object.values(scenes);
  return {
    policy_version: ELIGIBILITY_MODES.REALTIME_HARD,
    minimum_candidate_target: minimumCandidates,
    minimum_scene_fit: minimumSceneFit,
    strict_scene_count: entries.length,
    ready_scene_count: entries.filter((scene) => scene.ready).length,
    all_strict_scenes_ready: entries.length > 0 && entries.every((scene) => scene.ready),
    scenes
  };
}

function isSceneSpecificCandidate(video, scene, minimumSceneFit) {
  if (video.collection_sources?.includes(`strict_supply:${scene.scene_id}`)) return true;
  const topics = new Set(video.ai_tags?.topics ?? []);
  const contentTypes = new Set(video.ai_tags?.content_types ?? []);
  const preferredTopics = positivePreferenceKeys(scene.preferences?.topics);
  const preferredContentTypes = positivePreferenceKeys(scene.preferences?.content_types);
  const hasSemanticMatch = preferredTopics.some((value) => topics.has(value))
    || preferredContentTypes.some((value) => contentTypes.has(value));
  return hasSemanticMatch && calculateSceneFitScore(video, scene).score >= minimumSceneFit;
}

function positivePreferenceKeys(weights = {}) {
  return Object.entries(weights)
    .filter(([, weight]) => Number(weight) > 0)
    .map(([value]) => value);
}

function countSources(videos) {
  const counts = {
    strict_supply: 0,
    popular: 0,
    category: 0,
    homepage_recommend: 0,
    following_updates: 0
  };
  for (const video of videos) {
    const sources = video.collection_sources ?? [];
    if (sources.some((source) => source.startsWith("strict_supply:"))) counts.strict_supply += 1;
    if (sources.includes("popular")) counts.popular += 1;
    if (sources.some((source) => source.startsWith("category:"))) counts.category += 1;
    if (sources.includes("homepage_recommend")) counts.homepage_recommend += 1;
    if (sources.includes("following_updates")) counts.following_updates += 1;
  }
  return counts;
}

function sortCounts(counts) {
  return Object.fromEntries(Object.entries(counts).sort((left, right) =>
    right[1] - left[1] || left[0].localeCompare(right[0])
  ));
}
