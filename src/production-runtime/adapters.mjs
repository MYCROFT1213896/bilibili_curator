import {
  planDeepContentReviews,
  resolveContentAnalysisReview
} from "../content-review/index.mjs";
import { generateProfileSummary } from "../harness/profile-summary.mjs";
import {
  buildJointCurationRequest,
  buildJointRecallSnapshot,
  resolveJointCuration
} from "../joint-curation/index.mjs";
import {
  buildProfileCuratorRequest,
  resolveProfileCuratorReview
} from "../profile-curator/index.mjs";
import {
  ELIGIBILITY_MODES,
  normalizeContentPool,
  recommendForScene
} from "../recommendation-core/recommender.mjs";
import {
  buildSceneCompilationRequest,
  resolveSceneCompilation
} from "../scene-compiler/index.mjs";

export const PRODUCTION_ADAPTER_VERSION = "task-014-production-adapters-v2";

export function createProductionAdapters() {
  return Object.freeze({
    scene_compiler: {
      createRequest(input) {
        const presetSceneCards = approvedPresetSceneCards(input.sceneCards);
        return buildSceneCompilationRequest({
          userDescription: input.userDescription,
          profileSummary: generateProfileSummary(input.profile),
          profileId: input.profile.profile_id,
          profileSummaryVersion: input.profileVersion,
          presetSceneCards,
          fallbackSceneId: input.fallbackSceneId,
          requestId: input.requestId,
          sceneId: input.temporarySceneId,
          now: input.now
        });
      },
      resolve(input) {
        return resolveSceneCompilation({
          request: input.request,
          hermesOutput: input.hermesOutput,
          presetSceneCards: approvedPresetSceneCards(input.sceneCards)
        });
      }
    },

    profile_curator: {
      createRequest(input) {
        return buildProfileCuratorRequest({
          profile: input.profile,
          evidenceSummaries: input.evidenceSummaries,
          behaviorEvidenceBatch: input.behaviorEvidenceBatch,
          allowedSceneIds: input.sceneCards.map((scene) => scene.scene_id),
          allowedCreatorKeys: input.allowedCreatorKeys,
          requestId: input.requestId,
          now: input.now
        });
      },
      resolve(input) {
        return resolveProfileCuratorReview({
          profile: input.profile,
          request: input.request,
          hermesOutput: input.hermesOutput,
          qualityGate: input.qualityGate,
          now: input.now
        });
      }
    },

    hard_filter: {
      run(input) {
        const sceneCards = mergeSceneCards(input.sceneCards, input.sceneCard);
        const recommendation = recommendForScene(
          sceneCards,
          input.contentPool,
          input.sceneCard.scene_id,
          input.profile,
          input.feedbackState,
          {
            now: input.referenceTime,
            includeEligibleSnapshot: true,
            candidateLimit: 30,
            eligibilityMode: ELIGIBILITY_MODES.REALTIME_HARD
          }
        );
        const pool = normalizeContentPool(input.contentPool);
        const evidenceIds = Object.keys(input.evidenceByVideo ?? {});
        const reviewPlan = planDeepContentReviews({
          videos: pool.items,
          sceneCards,
          highValueCandidateIds: evidenceIds,
          evidenceByVideo: input.evidenceByVideo ?? {},
          maxReviews: input.maxReviews,
          cacheEntries: input.cacheEntries ?? [],
          userProfile: input.profile,
          feedbackState: input.feedbackState,
          now: input.now
        });
        return {
          policy_version: ELIGIBILITY_MODES.REALTIME_HARD,
          eligible_candidate_ids: (recommendation.eligibleSnapshot ?? [])
            .map((item) => item.video.video_id),
          review_plan: reviewPlan,
          hard_constraint_violation_count: 0,
          diagnostics: recommendation.diagnostics
        };
      }
    },

    content_analyst: {
      resolve(input) {
        return resolveContentAnalysisReview({
          request: input.request,
          video: input.video,
          hermesOutput: input.hermesOutput,
          cacheEntries: input.cacheEntries ?? [],
          now: input.now
        });
      }
    },

    recall: {
      run(input) {
        const mapped = jointInput(input);
        return {
          snapshot: buildJointRecallSnapshot(mapped),
          request: buildJointCurationRequest(mapped)
        };
      }
    },

    final_curator: {
      resolve(input) {
        return resolveJointCuration({
          request: input.request,
          currentSnapshot: input.currentSnapshot,
          hermesOutput: input.hermesOutput,
          now: input.now,
          latencyMs: input.latencyMs,
          costUsd: input.costUsd
        });
      }
    }
  });
}

function approvedPresetSceneCards(sceneCards) {
  return (sceneCards ?? []).filter((scene) => scene?.type === "preset");
}

function jointInput(input) {
  return {
    sceneCards: mergeSceneCards(input.sceneCards, input.sceneCard),
    contentPool: input.contentPool,
    sceneId: input.sceneCard.scene_id,
    profile: input.profile,
    feedbackState: input.feedbackState,
    explicitRequest: input.explicitRequest,
    targetSize: input.targetSize,
    requestId: input.requestId,
    now: input.now,
    referenceTime: input.referenceTime
  };
}

function mergeSceneCards(sceneCards, sceneCard) {
  return [
    ...(sceneCards ?? []).filter((item) => item.scene_id !== sceneCard?.scene_id),
    ...(sceneCard ? [sceneCard] : [])
  ];
}
