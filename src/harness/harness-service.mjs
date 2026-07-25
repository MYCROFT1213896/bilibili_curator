import { createHash, randomUUID } from "node:crypto";
import {
  createEmptyFeedbackState,
  DEFAULT_ELIGIBILITY_MODE,
  ELIGIBILITY_MODES,
  normalizeContentPool,
  normalizeFeedbackState,
  normalizeUserProfile,
  recommendForScene
} from "../recommendation-core/recommender.mjs";
import { PATH_B_ALGORITHM_VERSION, rankPathB } from "../shadow-comparison/path-b-pipeline.mjs";
import { generateProfileSummary } from "./profile-summary.mjs";

export const HARNESS_SCHEMA_VERSION = "1.1";
export const HARNESS_ALGORITHM_VERSION = "task-012-stage1-harness-v2";
export const EXPERIMENT_MODES = new Set(["technical-shadow", "blind-choice", "production"]);

export function prepareRecommendation(input) {
  const warnings = [...(input.warnings ?? [])];
  const experimentMode = input.experimentMode ?? "technical-shadow";
  if (!EXPERIMENT_MODES.has(experimentMode)) throw new Error(`不支持的实验模式：${experimentMode}`);
  const scene = input.sceneCards?.find((item) => item.scene_id === input.sceneId);
  if (!scene) throw new Error(`找不到 Scene Card: ${input.sceneId}`);

  const profile = normalizeUserProfile(input.userProfile);
  const eligibilityMode = input.eligibilityMode ?? DEFAULT_ELIGIBILITY_MODE;
  if (!Object.values(ELIGIBILITY_MODES).includes(eligibilityMode)) {
    throw new Error(`不支持的资格策略：${String(eligibilityMode)}`);
  }
  if (eligibilityMode === ELIGIBILITY_MODES.LEGACY) {
    warnings.push("正在使用 legacy-v1 资格策略；该兼容模式不会执行 TASK-012 实时场景硬约束。");
  }
  const state = input.feedbackState
    ? normalizeFeedbackState(input.feedbackState, profile.profile_id)
    : createEmptyFeedbackState(profile.profile_id);
  const pool = normalizeContentPool(input.contentPool);
  const referenceTime = input.referenceTime ?? pool.metadata.generated_at ?? new Date().toISOString();
  const pathA = recommendForScene(
    input.sceneCards,
    input.contentPool,
    scene.scene_id,
    profile,
    state,
    { now: referenceTime, includeEligibleSnapshot: true, eligibilityMode }
  );
  const sharedEligibleSnapshot = pathA.eligibleSnapshot ?? [];
  const pathB = rankPathB(sharedEligibleSnapshot, pathA.scene, { referenceTime, limit: 10 });
  const pathATop1 = pathA.top ? serializePathACandidate(pathA.top, 0) : null;
  const pathATop5 = pathA.candidates.slice(0, 5).map(serializePathACandidate);
  const pathBTop10 = pathB.candidates.map(serializePathBCandidate);
  const baselineRankIndex = pathATop1
    ? pathBTop10.findIndex((candidate) => candidate.video_id === pathATop1.video_id)
    : -1;
  if (pool.items.length === 0) warnings.push("内容池为空，无法生成候选或基线推荐。");
  else if (sharedEligibleSnapshot.length === 0) warnings.push("共享资格判断后没有可用候选。");

  const requestId = input.requestId ?? `req_${randomUUID()}`;
  const createdAt = toIso(input.createdAt ?? new Date());
  const profileSummary = generateProfileSummary(profile);
  const response = {
    schema_version: HARNESS_SCHEMA_VERSION,
    request_id: requestId,
    created_at: createdAt,
    expires_at: toIso(new Date(new Date(createdAt).getTime() + 30 * 60 * 1000)),
    experiment_mode: experimentMode,
    scene: {
      scene_id: pathA.scene.scene_id,
      name: pathA.scene.name,
      short_description: pathA.scene.short_description ?? ""
    },
    profile_id: profile.profile_id,
    profile_summary: profileSummary,
    shared_eligible: {
      count: sharedEligibleSnapshot.length,
      hash: hashEligibleSnapshot(sharedEligibleSnapshot),
      policy_version: eligibilityMode
    },
    path_b: {
      algorithm_version: PATH_B_ALGORITHM_VERSION,
      top_10: pathBTop10
    },
    path_a: {
      baseline_top_1: pathATop1,
      baseline_top_5: pathATop5
    },
    baseline_in_path_b_top10: baselineRankIndex >= 0,
    baseline_natural_path_b_rank: baselineRankIndex >= 0 ? baselineRankIndex + 1 : null,
    versions: {
      content_pool: versionDescriptor(input.contentPool, ["schema_version", "pool_id", "generated_at"]),
      profile: versionDescriptor(profile, ["schema_version", "profile_id", "updated_at"]),
      feedback_state: versionDescriptor(state, ["schema_version", "profile_id", "recommendation_round"]),
      scene_card: versionDescriptor(pathA.scene, ["schema_version", "scene_id", "updated_at"]),
      algorithm: HARNESS_ALGORITHM_VERSION,
      eligibility_policy: eligibilityMode,
      git_commit: input.gitCommit ?? "unknown",
      reference_time: referenceTime
    },
    warnings,
    degraded: {
      profile: Boolean(input.degraded?.profile),
      feedback_state: Boolean(input.degraded?.feedbackState),
      content_pool: false,
      path_a: false,
      path_b: false
    }
  };

  const candidateVideoIndex = Object.fromEntries([
    ...pathB.candidates.map((candidate) => [candidate.video.video_id, feedbackVideo(candidate.video)]),
    ...pathA.candidates.slice(0, 5).map((candidate) => [candidate.video.video_id, feedbackVideo(candidate.video)])
  ]);
  return {
    response,
    ledgerSnapshot: {
      ...response,
      candidate_video_index: candidateVideoIndex
    },
    sharedEligibleIds: sharedEligibleSnapshot.map((candidate) => candidate.video.video_id)
  };
}

function feedbackVideo(video) {
  const tags = video?.ai_tags ?? {};
  const fieldConfidence = tags.tagging_metadata?.field_confidence ?? {};
  return {
    video_id: video.video_id,
    up_name: video.up_name,
    ai_tags: {
      topics: [...(tags.topics ?? [])],
      content_types: [...(tags.content_types ?? [])],
      creator_styles: [...(tags.creator_styles ?? [])],
      tagging_metadata: {
        field_confidence: {
          topics: fieldConfidence.topics ?? null,
          content_types: fieldConfidence.content_types ?? null,
          creator_styles: fieldConfidence.creator_styles ?? null
        }
      }
    }
  };
}

function serializePathACandidate(candidate, index) {
  return {
    rank: index + 1,
    video_id: candidate.video.video_id,
    title: candidate.video.title,
    up_name: candidate.video.up_name,
    url: candidate.video.url,
    duration_seconds: candidate.video.duration_seconds,
    score: candidate.score,
    reason: candidate.reason
  };
}

function serializePathBCandidate(candidate, index) {
  const tags = candidate.video.ai_tags ?? {};
  return {
    rank: index + 1,
    video_id: candidate.video.video_id,
    title: candidate.video.title,
    up_name: candidate.video.up_name,
    url: candidate.video.url,
    duration_seconds: candidate.video.duration_seconds,
    summary: candidate.video.summary ?? "",
    topics: tags.topics ?? [],
    content_types: tags.content_types ?? [],
    creator_styles: tags.creator_styles ?? [],
    simple_score: candidate.score,
    score_breakdown: candidate.breakdown
  };
}

function hashEligibleSnapshot(snapshot) {
  const signature = snapshot.map((candidate) => candidate.video.video_id).join("\n");
  return createHash("sha256").update(signature).digest("hex");
}

function versionDescriptor(value, keys) {
  const descriptor = Object.fromEntries(keys.map((key) => [key, value?.[key] ?? null]));
  return { ...descriptor, sha256: createHash("sha256").update(stableStringify(value)).digest("hex") };
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间必须是有效日期");
  return date.toISOString();
}
