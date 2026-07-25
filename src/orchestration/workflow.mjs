import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  Annotation,
  Command,
  END,
  interrupt,
  MemorySaver,
  START,
  StateGraph
} from "@langchain/langgraph";
import {
  createFinalSelectionFallback,
  createRecommendationState,
  hashCandidateIds,
  validateContentAnalysisPatch,
  validateFinalSelection,
  validateHermesPayloadSafety,
  validateProfilePatch,
  validateRecommendationState,
  validateSceneSpec
} from "../hermes-contracts/index.mjs";
import { CONTENT_REVIEW_PROMPT_VERSION } from "../content-review/index.mjs";
import { JOINT_CURATION_PROMPT_VERSION } from "../joint-curation/index.mjs";
import { PROFILE_CURATOR_PROMPT_VERSION } from "../profile-curator/index.mjs";
import { SCENE_COMPILER_PROMPT_VERSION } from "../scene-compiler/index.mjs";

export const ORCHESTRATION_SCHEMA_VERSION = "1.0";
export const ORCHESTRATION_WORKFLOW_VERSION = "task-012-langgraph-thin-v1";
export const ORCHESTRATION_DEFAULT_TIMEOUT_MS = 2_000;
export const ORCHESTRATION_DEFAULT_MAX_ATTEMPTS = 2;
export const ORCHESTRATION_DEFAULT_REVIEW_LIMIT = 20;

export const ORCHESTRATION_NODES = Object.freeze([
  "scene_compiler",
  "profile_curator",
  "hard_filter",
  "content_analyst",
  "recall",
  "final_curator"
]);

export const ORCHESTRATION_NODE_VERSIONS = Object.freeze({
  scene_compiler: SCENE_COMPILER_PROMPT_VERSION,
  profile_curator: PROFILE_CURATOR_PROMPT_VERSION,
  hard_filter: "realtime-hard-v2",
  content_analyst: CONTENT_REVIEW_PROMPT_VERSION,
  recall: "task-012-joint-recall-v1",
  final_curator: JOINT_CURATION_PROMPT_VERSION
});

const GraphState = Annotation.Root({
  envelope: Annotation()
});

class StableNodeError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function createThinOrchestrationRun(options = {}) {
  const runId = safeIdentifier(options.runId, "runId");
  const requestId = safeIdentifier(options.requestId, "requestId");
  const now = toIso(options.now ?? new Date());
  const validUntil = toIso(options.validUntil
    ?? new Date(Date.parse(now) + 60 * 60_000));
  if (Date.parse(validUntil) <= Date.parse(now)) {
    throw new TypeError("validUntil 必须晚于 now");
  }
  const reviewLimit = normalizeReviewLimit(options.reviewLimit);
  const nodeVersions = normalizeNodeVersions(options.nodeVersions);
  const policies = normalizePolicies(options.policies);
  const adapters = normalizeNodeFunctions(options.adapters);
  const fallbacks = normalizeNodeFunctions(options.fallbacks);
  const context = options.context ?? {};
  const caseId = options.caseId === undefined || options.caseId === null
    ? null
    : safeIdentifier(options.caseId, "caseId");
  const checkpointer = options.checkpointer ?? new MemorySaver();
  const initialEnvelope = createInitialEnvelope({
    runId,
    requestId,
    now,
    validUntil,
    inputVersions: options.inputVersions,
    inputSnapshotHash: options.inputSnapshotHash,
    nodeVersions,
    pauseBeforeFinal: options.pauseBeforeFinal === true,
    reviewLimit,
    caseId
  });
  const graph = buildGraph({
    adapters,
    fallbacks,
    context,
    nodeVersions,
    policies,
    reviewLimit
  }).compile({ checkpointer });
  const config = {
    configurable: {
      thread_id: runId
    },
    recursionLimit: 30
  };
  let started = false;
  let paused = false;

  return {
    workflow_version: ORCHESTRATION_WORKFLOW_VERSION,
    run_id: runId,
    request_id: requestId,

    async start() {
      if (started) throw new TypeError("同一个编排实例只能 start 一次");
      started = true;
      const output = await graph.invoke({ envelope: initialEnvelope }, config);
      paused = Array.isArray(output.__interrupt__) && output.__interrupt__.length > 0;
      return publicResult(output, paused ? "paused" : null);
    },

    async resume(approved) {
      if (!started || !paused) throw new TypeError("当前编排没有等待恢复的暂停点");
      const output = await graph.invoke(new Command({
        resume: { approved: approved === true }
      }), config);
      paused = Array.isArray(output.__interrupt__) && output.__interrupt__.length > 0;
      return publicResult(output, paused ? "paused" : null);
    },

    async inspect() {
      const snapshot = await graph.getState(config);
      return snapshot?.values?.envelope
        ? publicResult({ envelope: snapshot.values.envelope }, paused ? "paused" : null)
        : null;
    }
  };
}

function buildGraph(runtime) {
  const graph = new StateGraph(GraphState);
  for (const node of ORCHESTRATION_NODES) {
    graph.addNode(node, async (state) => ({
      envelope: await executeBusinessNode(state.envelope, node, runtime)
    }));
  }
  graph.addNode("approval_gate", (state) => ({
    envelope: executeApprovalGate(state.envelope)
  }));
  graph
    .addEdge(START, "scene_compiler")
    .addEdge("scene_compiler", "profile_curator")
    .addEdge("profile_curator", "hard_filter")
    .addConditionalEdges("hard_filter", routeAfterHardFilter, {
      review: "content_analyst",
      recall: "recall",
      end: END
    })
    .addEdge("content_analyst", "recall")
    .addConditionalEdges("recall", routeAfterRecall, {
      approval: "approval_gate",
      end: END
    })
    .addConditionalEdges("approval_gate", routeAfterApproval, {
      final: "final_curator",
      end: END
    })
    .addEdge("final_curator", END);
  return graph;
}

async function executeBusinessNode(envelopeValue, node, runtime) {
  const envelope = structuredClone(envelopeValue);
  if (envelope.control.terminal) {
    markNodeSkipped(envelope, node, "workflow_already_terminal", runtime.nodeVersions[node]);
    return envelope;
  }
  const policy = runtime.policies[node];
  const startedAt = new Date().toISOString();
  const started = performance.now();
  markNodeRunning(envelope, node, startedAt, runtime.nodeVersions[node]);
  let attempts = 0;
  let finalCode = "node_unavailable";
  const adapter = runtime.adapters[node];

  if (adapter) {
    while (attempts < policy.maxAttempts) {
      attempts += 1;
      try {
        const output = await invokeWithTimeout(adapter, {
          node,
          attempt: attempts,
          signal: null,
          state: structuredClone(envelope.recommendation_state),
          routing: structuredClone(envelope.routing),
          context: runtime.context
        }, policy.timeoutMs);
        validateAndApplyNodeOutput(envelope, node, output, runtime.reviewLimit);
        completeNode(envelope, node, {
          status: "succeeded",
          version: runtime.nodeVersions[node],
          startedAt,
          latencyMs: performance.now() - started,
          costUsd: output?.cost_usd,
          attempts,
          fallbackUsed: false,
          errorCodes: []
        });
        finalizeNodeRouting(envelope, node);
        validateStateOrTerminate(envelope, node);
        return envelope;
      } catch (error) {
        finalCode = stableErrorCode(error);
        envelope.errors.push({
          node,
          code: finalCode,
          attempt: attempts,
          occurred_at: new Date().toISOString()
        });
      }
    }
  }

  try {
    const fallback = runtime.fallbacks[node] ?? defaultFallback(node);
    const output = await invokeWithTimeout(fallback, {
      node,
      attempt: 1,
      signal: null,
      state: structuredClone(envelope.recommendation_state),
      routing: structuredClone(envelope.routing),
      context: runtime.context,
      failure_code: finalCode
    }, policy.timeoutMs);
    validateAndApplyNodeOutput(envelope, node, output, runtime.reviewLimit);
    completeNode(envelope, node, {
      status: "degraded",
      version: runtime.nodeVersions[node],
      startedAt,
      latencyMs: performance.now() - started,
      costUsd: output?.cost_usd,
      attempts,
      fallbackUsed: true,
      errorCodes: [finalCode],
      fallbackReason: finalCode
    });
    finalizeNodeRouting(envelope, node);
    validateStateOrTerminate(envelope, node);
    return envelope;
  } catch (error) {
    const fallbackCode = stableErrorCode(error);
    envelope.errors.push({
      node,
      code: fallbackCode,
      attempt: attempts + 1,
      occurred_at: new Date().toISOString()
    });
    envelope.control.terminal = true;
    envelope.control.terminal_reason = `${node}:${fallbackCode}`;
    envelope.recommendation_state.status = "degraded";
    completeNode(envelope, node, {
      status: "failed",
      version: runtime.nodeVersions[node],
      startedAt,
      latencyMs: performance.now() - started,
      costUsd: null,
      attempts,
      fallbackUsed: true,
      errorCodes: [finalCode, fallbackCode],
      fallbackReason: fallbackCode
    });
    markRemainingSkipped(envelope, node, runtime.nodeVersions);
    return envelope;
  }
}

function executeApprovalGate(envelopeValue) {
  const envelope = structuredClone(envelopeValue);
  if (!envelope.control.pause_before_final) {
    envelope.routing.approval = "not_required";
    return envelope;
  }
  const resumeValue = interrupt({
    kind: "before_final_curator",
    schema_version: ORCHESTRATION_SCHEMA_VERSION,
    run_id: envelope.run_id,
    request_id: envelope.request_id,
    candidate_count: envelope.routing.candidate_ids.length,
    candidate_snapshot_hash: envelope.routing.candidate_snapshot_hash
  });
  envelope.routing.pause_count += 1;
  envelope.routing.resumed = true;
  const approved = resumeValue?.approved === true;
  envelope.routing.approval = approved ? "approved" : "rejected";
  if (!approved) {
    envelope.control.terminal = true;
    envelope.control.terminal_reason = "approval_rejected";
    envelope.recommendation_state.status = "degraded";
    markNodeSkipped(
      envelope,
      "final_curator",
      "approval_rejected",
      envelope.node_versions.final_curator
    );
  }
  return envelope;
}

function routeAfterHardFilter(state) {
  const envelope = state.envelope;
  if (envelope.control.terminal) return "end";
  if (envelope.recommendation_state.review_candidate_ids.length > 0
    && envelope.control.review_limit > 0) {
    return "review";
  }
  return "recall";
}

function routeAfterRecall(state) {
  return state.envelope.control.terminal ? "end" : "approval";
}

function routeAfterApproval(state) {
  return state.envelope.control.terminal ? "end" : "final";
}

function validateAndApplyNodeOutput(envelope, node, value, reviewLimit) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new StableNodeError("node_output_invalid");
  }
  if (validateHermesPayloadSafety(value).length > 0 || containsForbiddenWrite(value)) {
    throw new StableNodeError("node_output_forbidden");
  }
  const state = envelope.recommendation_state;
  switch (node) {
    case "scene_compiler": {
      if (value.scene_spec !== null && value.scene_spec !== undefined) {
        assertNoErrors(validateSceneSpec(value.scene_spec), "scene_output_invalid");
        state.scene_spec = structuredClone(value.scene_spec);
      }
      state.status = "scene_ready";
      break;
    }
    case "profile_curator": {
      if (value.profile_patch !== null && value.profile_patch !== undefined) {
        assertNoErrors(validateProfilePatch(value.profile_patch), "profile_output_invalid");
        state.profile_patch = structuredClone(value.profile_patch);
      }
      break;
    }
    case "hard_filter": {
      const eligibleIds = uniqueIdentifiers(value.eligible_candidate_ids, "hard_filter_output_invalid");
      const reviewIds = uniqueIdentifiers(value.review_candidate_ids, "hard_filter_output_invalid")
        .slice(0, reviewLimit);
      if (value.hard_constraint_violation_count !== 0) {
        throw new StableNodeError("hard_constraint_violation");
      }
      envelope.routing.hard_eligible_candidate_ids = eligibleIds;
      envelope.routing.hard_constraint_violation_count = 0;
      state.eligible_candidate_ids = eligibleIds;
      state.review_candidate_ids = reviewIds;
      state.status = reviewIds.length > 0 && reviewLimit > 0 ? "review_pending" : "eligible_ready";
      if (reviewIds.length > 0 && reviewLimit > 0) {
        envelope.routing.review_routed = true;
      }
      if (value.terminal === true) {
        envelope.control.terminal = true;
        envelope.control.terminal_reason = "hard_filter_unavailable";
        state.status = "degraded";
      }
      break;
    }
    case "content_analyst": {
      const reviewCandidateIds = new Set(state.review_candidate_ids);
      const patches = Array.isArray(value.content_analysis_patches)
        ? value.content_analysis_patches
        : [];
      for (const patch of patches) {
        assertNoErrors(validateContentAnalysisPatch(patch), "content_output_invalid");
        if (!reviewCandidateIds.has(patch.video_id)) {
          throw new StableNodeError("content_patch_outside_review_snapshot");
        }
      }
      if (value.eligible_candidate_ids_after_review !== undefined) {
        const afterReview = uniqueIdentifiers(
          value.eligible_candidate_ids_after_review,
          "content_output_invalid"
        );
        const reviewUniverse = new Set([
          ...envelope.routing.hard_eligible_candidate_ids,
          ...reviewCandidateIds
        ]);
        if (afterReview.some((videoId) => !reviewUniverse.has(videoId))) {
          throw new StableNodeError("candidate_outside_review_snapshot");
        }
        if (value.hard_constraint_violation_count !== 0) {
          throw new StableNodeError("hard_constraint_violation");
        }
        envelope.routing.hard_eligible_candidate_ids = afterReview;
        state.eligible_candidate_ids = afterReview;
      }
      state.content_analysis_patches = structuredClone(patches);
      state.review_candidate_ids = [];
      state.status = "eligible_ready";
      break;
    }
    case "recall": {
      const candidateIds = uniqueIdentifiers(value.candidate_ids, "recall_output_invalid");
      const allowed = new Set(envelope.routing.hard_eligible_candidate_ids);
      if (candidateIds.some((videoId) => !allowed.has(videoId))) {
        throw new StableNodeError("candidate_outside_hard_snapshot");
      }
      const expectedHash = hashCandidateIds(candidateIds);
      if (value.candidate_snapshot_hash !== expectedHash) {
        throw new StableNodeError("candidate_snapshot_mismatch");
      }
      envelope.routing.candidate_ids = candidateIds;
      envelope.routing.candidate_snapshot_hash = expectedHash;
      envelope.routing.candidate_coverage_rate = normalizeOptionalRatio(
        value.candidate_coverage_rate
      );
      state.eligible_candidate_ids = candidateIds;
      state.status = "eligible_ready";
      if (value.terminal === true) {
        envelope.control.terminal = true;
        envelope.control.terminal_reason = "recall_unavailable";
        state.status = "degraded";
      }
      break;
    }
    case "final_curator": {
      assertNoErrors(validateFinalSelection(value.final_selection, {
        expectedRequestId: envelope.request_id,
        allowedCandidateIds: envelope.routing.candidate_ids,
        candidateSnapshotHash: envelope.routing.candidate_snapshot_hash
      }), "final_output_invalid");
      state.final_selection = structuredClone(value.final_selection);
      state.status = "completed";
      envelope.routing.final_source = value.source ?? value.final_selection.generated_by.runtime;
      break;
    }
    default:
      throw new StableNodeError("unknown_node");
  }
}

function finalizeNodeRouting(envelope, node) {
  if (node !== "hard_filter"
    || envelope.routing.review_routed
    || envelope.control.terminal) {
    return;
  }
  markNodeSkipped(
    envelope,
    "content_analyst",
    envelope.control.review_limit === 0 ? "review_budget_zero" : "no_review_candidates",
    envelope.node_versions.content_analyst
  );
}

function defaultFallback(node) {
  return async ({ state, routing, failure_code: failureCode }) => {
    switch (node) {
      case "scene_compiler":
        return { scene_spec: null };
      case "profile_curator":
        return { profile_patch: null };
      case "content_analyst":
        return {
          content_analysis_patches: [],
          eligible_candidate_ids_after_review: routing.hard_eligible_candidate_ids,
          hard_constraint_violation_count: 0
        };
      case "hard_filter":
        return {
          eligible_candidate_ids: [],
          review_candidate_ids: [],
          hard_constraint_violation_count: 0,
          terminal: true
        };
      case "recall": {
        const candidateIds = routing.hard_eligible_candidate_ids.slice(0, 3);
        return {
          candidate_ids: candidateIds,
          candidate_snapshot_hash: hashCandidateIds(candidateIds),
          candidate_coverage_rate: ratio(candidateIds.length, routing.hard_eligible_candidate_ids.length)
        };
      }
      case "final_curator": {
        const selection = createFinalSelectionFallback({
          requestId: state.request_id,
          allowedCandidateIds: routing.candidate_ids,
          fallbackCandidateIds: routing.candidate_ids.slice(0, 3),
          candidateSnapshotHash: routing.candidate_snapshot_hash,
          evidenceRefs: state.evidence_refs,
          now: new Date(),
          validUntil: state.valid_until
        }, [{ path: "$orchestration", code: failureCode ?? "node_unavailable" }]);
        return {
          final_selection: selection,
          source: "deterministic_fallback"
        };
      }
      default:
        throw new StableNodeError("fallback_unavailable");
    }
  };
}

async function invokeWithTimeout(fn, args, timeoutMs) {
  const controller = new AbortController();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      controller.abort();
      reject(new StableNodeError("node_timeout"));
    }, timeoutMs);
    Promise.resolve()
      .then(() => fn({ ...args, signal: controller.signal }))
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      }, (error) => {
        clearTimeout(timer);
        reject(error);
      });
  });
}

function createInitialEnvelope(input) {
  const evidenceRef = {
    ref_id: `rule:${sha256(input.runId).slice(0, 40)}`,
    kind: "deterministic_rule",
    source_version: ORCHESTRATION_WORKFLOW_VERSION,
    observed_at: input.now
  };
  const state = createRecommendationState({
    runId: input.runId,
    requestId: input.requestId,
    now: input.now,
    validUntil: input.validUntil,
    evidenceRefs: [evidenceRef],
    inputVersions: normalizeInputVersions(input.inputVersions)
  });
  state.node_status = state.node_status.map((item) => ({
    ...item,
    version: input.nodeVersions[item.node]
  }));
  return {
    schema_version: ORCHESTRATION_SCHEMA_VERSION,
    workflow_version: ORCHESTRATION_WORKFLOW_VERSION,
    run_id: input.runId,
    request_id: input.requestId,
    case_id: input.caseId ?? null,
    input_snapshot_hash: normalizeSnapshotHash(input.inputSnapshotHash),
    node_versions: input.nodeVersions,
    recommendation_state: state,
    node_metrics: [],
    errors: [],
    routing: {
      hard_eligible_candidate_ids: [],
      candidate_ids: [],
      candidate_snapshot_hash: hashCandidateIds([]),
      candidate_coverage_rate: null,
      hard_constraint_violation_count: 0,
      review_routed: false,
      final_source: null,
      pause_count: 0,
      resumed: false,
      approval: input.pauseBeforeFinal ? "pending" : "not_required"
    },
    control: {
      terminal: false,
      terminal_reason: null,
      pause_before_final: input.pauseBeforeFinal,
      review_limit: input.reviewLimit
    },
    writes_formal_profile: false,
    writes_feedback_state: false,
    writes_content_pool: false,
    writes_harness_ledger: false
  };
}

function publicResult(graphOutput, statusOverride = null) {
  const envelope = structuredClone(graphOutput.envelope);
  const stateErrors = validateRecommendationState(envelope.recommendation_state);
  if (stateErrors.length > 0) {
    throw new TypeError(`编排结果 RecommendationState 无效：${stateErrors[0].path}/${stateErrors[0].code}`);
  }
  const totalLatency = round(envelope.node_metrics.reduce(
    (sum, item) => sum + (item.latency_ms ?? 0),
    0
  ));
  const costs = envelope.node_metrics.map((item) => item.cost_usd).filter(Number.isFinite);
  const fallbackMetrics = envelope.node_metrics.filter((item) => item.fallback_used);
  const selectedIds = envelope.recommendation_state.final_selection?.selections
    ?.map((item) => item.video_id) ?? [];
  return {
    schema_version: ORCHESTRATION_SCHEMA_VERSION,
    workflow_version: envelope.workflow_version,
    run_id: envelope.run_id,
    request_id: envelope.request_id,
    case_id: envelope.case_id,
    input_snapshot_hash: envelope.input_snapshot_hash,
    status: statusOverride ?? envelope.recommendation_state.status,
    recommendation_state: envelope.recommendation_state,
    node_metrics: envelope.node_metrics,
    errors: envelope.errors,
    routing: envelope.routing,
    interrupt: statusOverride === "paused"
      ? structuredClone(graphOutput.__interrupt__?.[0]?.value ?? null)
      : null,
    telemetry: {
      total_latency_ms: totalLatency,
      total_cost_usd: costs.length
        ? round(costs.reduce((sum, item) => sum + item, 0))
        : null,
      fallback_used: fallbackMetrics.length > 0,
      fallback_succeeded: fallbackMetrics.length > 0
        ? envelope.routing.hard_constraint_violation_count === 0
          && ["completed", "degraded"].includes(envelope.recommendation_state.status)
        : null,
      retry_count: envelope.node_metrics.reduce(
        (sum, item) => sum + Math.max(0, item.attempts - 1),
        0
      ),
      selected_count: selectedIds.length,
      hard_constraint_violation_count: envelope.routing.hard_constraint_violation_count
    },
    selected_ids: selectedIds,
    writes_formal_profile: false,
    writes_feedback_state: false,
    writes_content_pool: false,
    writes_harness_ledger: false
  };
}

function completeNode(envelope, node, metric) {
  const completedAt = new Date().toISOString();
  updateNodeStatus(envelope, node, {
    status: metric.status,
    version: metric.version,
    started_at: metric.startedAt,
    completed_at: completedAt,
    fallback_reason: metric.fallbackReason ?? null
  });
  envelope.node_metrics.push({
    node,
    version: metric.version,
    status: metric.status,
    attempts: metric.attempts,
    started_at: metric.startedAt,
    completed_at: completedAt,
    latency_ms: round(metric.latencyMs),
    cost_usd: finiteNonNegativeOrNull(metric.costUsd),
    fallback_used: metric.fallbackUsed,
    error_codes: [...new Set(metric.errorCodes)]
  });
  if (envelope.control.terminal) {
    markRemainingSkipped(envelope, node, envelope.node_versions);
  }
}

function markNodeRunning(envelope, node, startedAt, version) {
  updateNodeStatus(envelope, node, {
    status: "running",
    version,
    started_at: startedAt,
    completed_at: null,
    fallback_reason: null
  });
}

function markNodeSkipped(envelope, node, reason, version) {
  const existing = nodeStatus(envelope, node);
  if (!existing || existing.status !== "pending") return;
  const now = new Date().toISOString();
  updateNodeStatus(envelope, node, {
    status: "skipped",
    version,
    started_at: null,
    completed_at: now,
    fallback_reason: reason
  });
  envelope.node_metrics.push({
    node,
    version,
    status: "skipped",
    attempts: 0,
    started_at: null,
    completed_at: now,
    latency_ms: 0,
    cost_usd: null,
    fallback_used: false,
    error_codes: []
  });
}

function markRemainingSkipped(envelope, currentNode, versions) {
  const currentIndex = ORCHESTRATION_NODES.indexOf(currentNode);
  for (let index = currentIndex + 1; index < ORCHESTRATION_NODES.length; index += 1) {
    markNodeSkipped(envelope, ORCHESTRATION_NODES[index], "upstream_terminal", versions[ORCHESTRATION_NODES[index]]);
  }
}

function updateNodeStatus(envelope, node, update) {
  const index = envelope.recommendation_state.node_status.findIndex((item) => item.node === node);
  if (index < 0) throw new StableNodeError("node_status_missing");
  envelope.recommendation_state.node_status[index] = {
    ...envelope.recommendation_state.node_status[index],
    ...update
  };
}

function nodeStatus(envelope, node) {
  return envelope.recommendation_state.node_status.find((item) => item.node === node);
}

function validateStateOrTerminate(envelope, node) {
  const errors = validateRecommendationState(envelope.recommendation_state);
  if (errors.length === 0) return;
  envelope.errors.push({
    node,
    code: "recommendation_state_invalid",
    attempt: 0,
    occurred_at: new Date().toISOString()
  });
  envelope.control.terminal = true;
  envelope.control.terminal_reason = "recommendation_state_invalid";
  envelope.recommendation_state.status = "degraded";
  envelope.recommendation_state.final_selection = null;
  markRemainingSkipped(envelope, node, envelope.node_versions);
}

function assertNoErrors(errors, code) {
  if (errors.length > 0) throw new StableNodeError(code);
}

function uniqueIdentifiers(value, code) {
  if (!Array.isArray(value)
    || value.some((item) => typeof item !== "string" || item.length < 1 || item.length > 80)
    || new Set(value).size !== value.length
    || value.length > 100) {
    throw new StableNodeError(code);
  }
  return [...value];
}

function containsForbiddenWrite(value) {
  if (!value || typeof value !== "object") return false;
  for (const [key, child] of Object.entries(value)) {
    if (/^(?:writes_|persist_)/.test(key) && child === true) return true;
    if (child && typeof child === "object" && containsForbiddenWrite(child)) return true;
  }
  return false;
}

function normalizePolicies(value = {}) {
  return Object.fromEntries(ORCHESTRATION_NODES.map((node) => {
    const timeoutMs = Number(value[node]?.timeoutMs ?? ORCHESTRATION_DEFAULT_TIMEOUT_MS);
    const maxAttempts = Number(value[node]?.maxAttempts ?? ORCHESTRATION_DEFAULT_MAX_ATTEMPTS);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
      throw new TypeError(`${node}.timeoutMs 必须是 1～60000 的整数`);
    }
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3) {
      throw new TypeError(`${node}.maxAttempts 必须是 1～3 的整数`);
    }
    return [node, { timeoutMs, maxAttempts }];
  }));
}

function normalizeNodeFunctions(value = {}) {
  return Object.fromEntries(Object.entries(value).filter(([node, fn]) => {
    if (!ORCHESTRATION_NODES.includes(node)) throw new TypeError(`未知编排节点：${node}`);
    if (typeof fn !== "function") throw new TypeError(`${node} 适配器必须是函数`);
    return true;
  }));
}

function normalizeNodeVersions(value = {}) {
  return Object.fromEntries(ORCHESTRATION_NODES.map((node) => {
    const version = String(value[node] ?? ORCHESTRATION_NODE_VERSIONS[node]);
    if (version.length < 1 || version.length > 120) {
      throw new TypeError(`${node} 版本号无效`);
    }
    return [node, version];
  }));
}

function normalizeInputVersions(value = {}) {
  return {
    content_pool: String(value.content_pool ?? "unknown"),
    profile: String(value.profile ?? "unknown"),
    feedback_state: String(value.feedback_state ?? "unknown"),
    scene_source: String(value.scene_source ?? value.scene ?? "unknown")
  };
}

function normalizeReviewLimit(value) {
  const limit = value ?? ORCHESTRATION_DEFAULT_REVIEW_LIMIT;
  if (!Number.isInteger(limit) || limit < 0 || limit > 50) {
    throw new TypeError("reviewLimit 必须是 0～50 的整数");
  }
  return limit;
}

function normalizeSnapshotHash(value) {
  const hash = value ?? hashCandidateIds([]);
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new TypeError("inputSnapshotHash 必须是 SHA-256");
  return hash;
}

function normalizeOptionalRatio(value) {
  if (value === null || value === undefined) return null;
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new StableNodeError("invalid_coverage_rate");
  }
  return round(value);
}

function safeIdentifier(value, field) {
  const text = String(value ?? "").trim();
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(text)
    || ["__proto__", "prototype", "constructor"].includes(text)) {
    throw new TypeError(`${field} 格式无效`);
  }
  return text;
}

function stableErrorCode(error) {
  const code = typeof error?.code === "string" ? error.code : "";
  return /^[a-z][a-z0-9_]{1,80}$/.test(code) ? code : "node_failed";
}

function finiteNonNegativeOrNull(value) {
  if (value === undefined || value === null) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new StableNodeError("invalid_node_cost");
  return round(number);
}

function ratio(value, total) {
  return total > 0 ? round(value / total) : null;
}

function round(value) {
  return Math.round((Number(value) || 0) * 10_000) / 10_000;
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间必须是有效日期");
  return date.toISOString();
}
