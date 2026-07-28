import { createHash } from "node:crypto";
import {
  createFinalSelectionFallback,
  createSceneSpecFallback,
  hashCandidateIds
} from "../../src/hermes-contracts/index.mjs";
import { buildJointRecallSnapshot } from "../../src/joint-curation/index.mjs";
import {
  createThinOrchestrationRun,
  ORCHESTRATION_WORKFLOW_VERSION
} from "../../src/orchestration/index.mjs";
import { buildControlledJointCurationInput } from "./joint-curation-controlled-fixture.mjs";

export const ORCHESTRATION_CONTROLLED_NOW = "2026-07-25T08:00:00.000Z";
export const ORCHESTRATION_CONTROLLED_SCENARIOS = Object.freeze([
  "happy",
  "review",
  "retry",
  "content_timeout",
  "final_failure",
  "hard_failure",
  "pause_resume"
]);

export function buildControlledOrchestrationFixture(options = {}) {
  const scenario = options.scenario ?? "happy";
  if (!ORCHESTRATION_CONTROLLED_SCENARIOS.includes(scenario)) {
    throw new TypeError(`未知受控编排场景：${scenario}`);
  }
  const now = options.now ?? ORCHESTRATION_CONTROLLED_NOW;
  const input = buildControlledJointCurationInput({ now });
  const snapshot = buildJointRecallSnapshot({
    sceneCards: input.scene_cards,
    contentPool: input.content_pool,
    sceneId: input.scene_id,
    profile: input.profile,
    feedbackState: input.feedback_state,
    explicitRequest: input.explicit_request,
    targetSize: input.target_size,
    referenceTime: input.reference_time,
    now: input.now
  });
  const requestId = `req_stage7_${scenario}`;
  const runId = `run_stage7_${scenario}`;
  const validUntil = new Date(Date.parse(now) + 30 * 60_000).toISOString();
  const counters = Object.fromEntries([
    "scene_compiler",
    "profile_curator",
    "hard_filter",
    "content_analyst",
    "recall",
    "final_curator"
  ].map((node) => [node, 0]));
  const reviewIds = ["review", "content_timeout"].includes(scenario)
    ? snapshot.candidate_ids.slice(0, 2)
    : [];
  const adapters = {
    scene_compiler: async () => {
      counters.scene_compiler += 1;
      return {
        scene_spec: createSceneSpecFallback(snapshot.scene, {
          now,
          validUntil
        }, [])
      };
    },
    profile_curator: async () => {
      counters.profile_curator += 1;
      return { profile_patch: null };
    },
    hard_filter: async ({ attempt }) => {
      counters.hard_filter += 1;
      if (scenario === "hard_failure") throw stableFailure("controlled_hard_failure");
      if (scenario === "retry" && attempt === 1) throw stableFailure("controlled_transient");
      return {
        eligible_candidate_ids: [...snapshot.candidate_ids],
        review_candidate_ids: [...reviewIds],
        hard_constraint_violation_count: 0
      };
    },
    content_analyst: async ({ signal }) => {
      counters.content_analyst += 1;
      if (scenario === "content_timeout") {
        await waitForAbort(signal);
        throw stableFailure("controlled_timeout_abort");
      }
      return {
        content_analysis_patches: [],
        eligible_candidate_ids_after_review: [...snapshot.candidate_ids],
        hard_constraint_violation_count: 0
      };
    },
    recall: async ({ routing }) => {
      counters.recall += 1;
      const candidateIds = routing.hard_eligible_candidate_ids.slice(0, input.target_size);
      return {
        candidate_ids: candidateIds,
        candidate_snapshot_hash: hashCandidateIds(candidateIds),
        candidate_coverage_rate: candidateIds.length / routing.hard_eligible_candidate_ids.length
      };
    },
    final_curator: async ({ state, routing }) => {
      counters.final_curator += 1;
      if (scenario === "final_failure") throw stableFailure("controlled_final_failure");
      return {
        final_selection: createFinalSelectionFallback({
          requestId,
          allowedCandidateIds: routing.candidate_ids,
          fallbackCandidateIds: routing.candidate_ids.slice(0, 3),
          candidateSnapshotHash: routing.candidate_snapshot_hash,
          evidenceRefs: state.evidence_refs,
          now,
          validUntil
        }, []),
        source: "controlled_deterministic_selection"
      };
    }
  };
  const policies = {
    ...(scenario === "content_timeout"
      ? { content_analyst: { timeoutMs: 10, maxAttempts: 1 } }
      : {}),
    ...(scenario === "hard_failure"
      ? { hard_filter: { timeoutMs: 100, maxAttempts: 1 } }
      : {}),
    ...(scenario === "final_failure"
      ? { final_curator: { timeoutMs: 100, maxAttempts: 1 } }
      : {})
  };
  return {
    scenario,
    input,
    snapshot,
    counters,
    run_options: {
      runId,
      requestId,
      caseId: scenario,
      now,
      validUntil,
      reviewLimit: 20,
      pauseBeforeFinal: scenario === "pause_resume",
      inputSnapshotHash: sha256(snapshot.candidate_ids.join("\n")),
      inputVersions: {
        content_pool: snapshot.input_versions.content_pool,
        profile: snapshot.input_versions.profile,
        feedback_state: snapshot.input_versions.feedback_state,
        scene_source: snapshot.input_versions.scene
      },
      adapters,
      policies,
      context: {
        fixture_kind: "controlled_stage7",
        scenario,
        workflow_version: ORCHESTRATION_WORKFLOW_VERSION
      }
    }
  };
}

export async function runControlledOrchestrationScenario(scenario, options = {}) {
  const fixture = buildControlledOrchestrationFixture({ scenario, now: options.now });
  const run = createThinOrchestrationRun(fixture.run_options);
  const initial = await run.start();
  if (initial.status !== "paused") {
    return {
      result: initial,
      initial,
      counters: structuredClone(fixture.counters),
      fixture
    };
  }
  if (options.resume === false) {
    return {
      result: initial,
      initial,
      counters: structuredClone(fixture.counters),
      fixture,
      run
    };
  }
  const result = await run.resume(options.approved !== false);
  return {
    result,
    initial,
    counters: structuredClone(fixture.counters),
    fixture
  };
}

function stableFailure(code) {
  return Object.assign(new Error(code), { code });
}

function waitForAbort(signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(stableFailure("controlled_timeout_abort"));
      return;
    }
    signal.addEventListener("abort", () => reject(stableFailure("controlled_timeout_abort")), {
      once: true
    });
  });
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}
