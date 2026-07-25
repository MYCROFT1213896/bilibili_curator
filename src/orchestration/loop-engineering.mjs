import { createHash } from "node:crypto";
import { hashCandidateIds } from "../hermes-contracts/index.mjs";
import { buildJointRecallSnapshot } from "../joint-curation/index.mjs";
import {
  ELIGIBILITY_MODES,
  recommendForScene
} from "../recommendation-core/recommender.mjs";
import {
  PATH_B_ALGORITHM_VERSION,
  rankPathB
} from "../shadow-comparison/path-b-pipeline.mjs";
import {
  ORCHESTRATION_NODE_VERSIONS,
  ORCHESTRATION_WORKFLOW_VERSION
} from "./workflow.mjs";

export const ORCHESTRATION_EVALUATION_SCHEMA_VERSION = "1.0";
export const ORCHESTRATION_COMPARISON_SCHEMA_VERSION = "1.0";
export const ORCHESTRATION_DEFAULT_QUALITY_GATES = Object.freeze({
  minimum_pass_rate: 1,
  maximum_hard_constraint_violations: 0,
  require_successful_fallbacks: true,
  allow_case_regressions: false
});

export function createWorkflowRunRecord(result) {
  if (!result || typeof result !== "object") throw new TypeError("result 必须是编排结果");
  const caseId = safeIdentifier(result.case_id, "case_id");
  const inputSnapshotHash = assertHash(result.input_snapshot_hash, "input_snapshot_hash");
  if (!["completed", "degraded"].includes(result.status)) {
    throw new TypeError("只允许记录已经结束的编排结果");
  }
  return {
    schema_version: ORCHESTRATION_EVALUATION_SCHEMA_VERSION,
    case_id: caseId,
    workflow_version: String(result.workflow_version ?? ORCHESTRATION_WORKFLOW_VERSION),
    input_snapshot_hash: inputSnapshotHash,
    status: result.status,
    selected_ids: uniqueStrings(result.selected_ids ?? [], "selected_ids"),
    review_routed: result.routing?.review_routed === true,
    resumed: result.routing?.resumed === true,
    fallback_used: result.telemetry?.fallback_used === true,
    fallback_succeeded: result.telemetry?.fallback_succeeded,
    retry_count: nonNegativeInteger(result.telemetry?.retry_count, "retry_count"),
    hard_constraint_violation_count: nonNegativeInteger(
      result.telemetry?.hard_constraint_violation_count,
      "hard_constraint_violation_count"
    ),
    node_metrics: (result.node_metrics ?? []).map((item) => ({
      node: String(item.node),
      version: String(item.version),
      status: String(item.status),
      attempts: nonNegativeInteger(item.attempts, "node_metrics.attempts"),
      fallback_used: item.fallback_used === true,
      latency_ms: finiteNonNegative(item.latency_ms, "node_metrics.latency_ms"),
      cost_usd: item.cost_usd === null
        ? null
        : finiteNonNegative(item.cost_usd, "node_metrics.cost_usd"),
      error_codes: uniqueStrings(item.error_codes ?? [], "node_metrics.error_codes")
    }))
  };
}

export function evaluateWorkflowRuns(records, goldenSet, options = {}) {
  const normalizedGolden = normalizeGoldenSet(goldenSet);
  const recordByCase = new Map();
  for (const rawRecord of records ?? []) {
    const record = createWorkflowRunRecord(rawRecord);
    if (recordByCase.has(record.case_id)) throw new TypeError(`评价结果重复：${record.case_id}`);
    recordByCase.set(record.case_id, record);
  }
  const caseResults = normalizedGolden.cases.map((testCase) => {
    const record = recordByCase.get(testCase.case_id);
    const findings = record
      ? evaluateCase(record, testCase)
      : [{ field: "record", code: "missing_run_record" }];
    return {
      case_id: testCase.case_id,
      input_snapshot_hash: record?.input_snapshot_hash ?? null,
      passed: findings.length === 0,
      findings,
      observed: record
        ? {
            status: record.status,
            selected_count: record.selected_ids.length,
            review_routed: record.review_routed,
            resumed: record.resumed,
            fallback_used: record.fallback_used,
            fallback_succeeded: record.fallback_succeeded,
            retry_count: record.retry_count,
            hard_constraint_violation_count: record.hard_constraint_violation_count
          }
        : null
    };
  });
  const presentRecords = caseResults
    .map((item) => recordByCase.get(item.case_id))
    .filter(Boolean);
  const passCount = caseResults.filter((item) => item.passed).length;
  const fallbackRecords = presentRecords.filter((item) => item.fallback_used);
  const nodeMetrics = presentRecords.flatMap((item) => item.node_metrics);
  const nodeNames = [...new Set(nodeMetrics.map((item) => item.node))].sort();
  const report = {
    schema_version: ORCHESTRATION_EVALUATION_SCHEMA_VERSION,
    evaluation_set_id: normalizedGolden.evaluation_set_id,
    evaluation_set_hash: sha256(stableStringify(normalizedGolden)),
    workflow_version: String(options.workflowVersion
      ?? presentRecords[0]?.workflow_version
      ?? ORCHESTRATION_WORKFLOW_VERSION),
    node_versions: structuredClone(options.nodeVersions ?? ORCHESTRATION_NODE_VERSIONS),
    case_count: caseResults.length,
    passed_case_count: passCount,
    pass_rate: ratio(passCount, caseResults.length),
    hard_constraint_violation_count: presentRecords.reduce(
      (sum, item) => sum + item.hard_constraint_violation_count,
      0
    ),
    fallback_attempt_count: fallbackRecords.length,
    fallback_success_rate: fallbackRecords.length
      ? ratio(fallbackRecords.filter((item) => item.fallback_succeeded === true).length, fallbackRecords.length)
      : null,
    stage_metrics: Object.fromEntries(nodeNames.map((node) => {
      const metrics = nodeMetrics.filter((item) => item.node === node);
      const reached = metrics.filter((item) => item.status !== "skipped");
      return [node, {
        reached_count: reached.length,
        success_rate: reached.length
          ? ratio(reached.filter((item) => ["succeeded", "degraded"].includes(item.status)).length, reached.length)
          : null,
        fallback_rate: reached.length
          ? ratio(reached.filter((item) => item.fallback_used).length, reached.length)
          : null,
        retry_count: reached.reduce((sum, item) => sum + Math.max(0, item.attempts - 1), 0),
        average_latency_ms: reached.length
          ? round(reached.reduce((sum, item) => sum + item.latency_ms, 0) / reached.length)
          : null,
        total_cost_usd: sumOptionalCosts(reached.map((item) => item.cost_usd))
      }];
    })),
    cases: caseResults
  };
  return {
    ...report,
    quality_gate: evaluateQualityGate(report, options.qualityGates)
  };
}

export function compareWorkflowEvaluations(baseline, candidate, options = {}) {
  assertComparableEvaluations(baseline, candidate);
  const baselineByCase = new Map(baseline.cases.map((item) => [item.case_id, item]));
  const regressions = candidate.cases
    .filter((item) => baselineByCase.get(item.case_id)?.passed && !item.passed)
    .map((item) => item.case_id);
  const snapshotMismatches = candidate.cases
    .filter((item) => baselineByCase.get(item.case_id)?.input_snapshot_hash !== item.input_snapshot_hash)
    .map((item) => item.case_id);
  if (snapshotMismatches.length > 0) {
    throw new TypeError(`版本比较必须使用相同输入快照：${snapshotMismatches.join(",")}`);
  }
  const gates = normalizeQualityGates(options.qualityGates);
  const candidateGate = evaluateQualityGate(candidate, gates);
  const gatePassed = candidateGate.passed
    && (gates.allow_case_regressions || regressions.length === 0);
  return {
    schema_version: ORCHESTRATION_COMPARISON_SCHEMA_VERSION,
    evaluation_set_id: candidate.evaluation_set_id,
    evaluation_set_hash: candidate.evaluation_set_hash,
    baseline_version: String(baseline.workflow_version),
    candidate_version: String(candidate.workflow_version),
    same_input_snapshots: true,
    baseline_pass_rate: baseline.pass_rate,
    candidate_pass_rate: candidate.pass_rate,
    pass_rate_delta_percentage_points: round((candidate.pass_rate - baseline.pass_rate) * 100),
    baseline_hard_constraint_violation_count: baseline.hard_constraint_violation_count,
    candidate_hard_constraint_violation_count: candidate.hard_constraint_violation_count,
    regression_case_ids: regressions,
    candidate_quality_gate: candidateGate,
    promotion_gate_passed: gatePassed,
    decision_reasons: [
      ...(candidateGate.reasons ?? []),
      ...(regressions.length > 0 && !gates.allow_case_regressions
        ? ["case_regression_detected"]
        : [])
    ]
  };
}

export function chooseWorkflowVersion(input) {
  const baselineVersion = requiredText(input?.baselineVersion, "baselineVersion");
  const candidateVersion = requiredText(input?.candidateVersion, "candidateVersion");
  const comparison = input?.comparison;
  if (!comparison || typeof comparison !== "object") throw new TypeError("comparison 必须存在");
  if (comparison.baseline_version !== baselineVersion
    || comparison.candidate_version !== candidateVersion) {
    throw new TypeError("版本选择必须与比较报告中的版本完全一致");
  }
  const approved = input?.approved === true;
  const promote = comparison.promotion_gate_passed === true && approved;
  return {
    schema_version: ORCHESTRATION_COMPARISON_SCHEMA_VERSION,
    active_version: promote ? candidateVersion : baselineVersion,
    candidate_version: candidateVersion,
    baseline_version: baselineVersion,
    action: promote ? "promote_candidate" : "rollback_to_baseline",
    approved,
    gate_passed: comparison.promotion_gate_passed === true,
    reason: promote
      ? "quality_gate_passed_and_approved"
      : comparison.promotion_gate_passed === true
        ? "approval_required"
        : "quality_gate_failed"
  };
}

export function compareRecommendationPaths(input = {}) {
  const referenceTime = input.referenceTime
    ?? input.contentPool?.generated_at
    ?? input.now
    ?? new Date().toISOString();
  const baseline = recommendForScene(
    input.sceneCards,
    input.contentPool,
    input.sceneId,
    input.profile,
    input.feedbackState,
    {
      now: referenceTime,
      includeEligibleSnapshot: true,
      candidateLimit: 30,
      eligibilityMode: ELIGIBILITY_MODES.REALTIME_HARD
    }
  );
  const sharedEligible = baseline.eligibleSnapshot ?? [];
  const sharedEligibleIds = sharedEligible.map((item) => item.video.video_id);
  const sharedSnapshotHash = hashCandidateIds(sharedEligibleIds);
  const pathB = rankPathB(sharedEligible, baseline.scene, {
    referenceTime,
    limit: 10
  });
  const joint = buildJointRecallSnapshot({
    sceneCards: input.sceneCards,
    contentPool: input.contentPool,
    sceneId: input.sceneId,
    profile: input.profile,
    feedbackState: input.feedbackState,
    explicitRequest: input.explicitRequest,
    targetSize: input.targetSize,
    referenceTime,
    now: input.now
  });
  const eligibleSet = new Set(sharedEligibleIds);
  if (joint.candidates.some((item) => !eligibleSet.has(item.video.video_id))) {
    throw new TypeError("联合召回出现共享实时硬约束快照之外的候选");
  }
  if (joint.eligible_count !== sharedEligibleIds.length) {
    throw new TypeError("新旧路径没有使用相同的实时硬约束输入快照");
  }
  if (joint.eligible_snapshot_hash !== sharedSnapshotHash) {
    throw new TypeError("新旧路径的实时硬约束输入快照哈希不一致");
  }
  const baselineIds = pathB.candidates.map((item) => item.video.video_id);
  const candidateIds = [...joint.candidate_ids];
  const overlap = baselineIds.filter((videoId) => candidateIds.includes(videoId));
  return {
    schema_version: ORCHESTRATION_COMPARISON_SCHEMA_VERSION,
    comparison_kind: "same_snapshot_shadow",
    input_snapshot: {
      hash: sharedSnapshotHash,
      eligible_count: sharedEligibleIds.length,
      eligibility_policy: ELIGIBILITY_MODES.REALTIME_HARD
    },
    baseline: {
      version: PATH_B_ALGORITHM_VERSION,
      candidate_ids: baselineIds,
      candidate_count: baselineIds.length,
      coverage_rate: ratio(baselineIds.length, sharedEligibleIds.length),
      hard_constraint_violation_count: 0
    },
    candidate: {
      version: ORCHESTRATION_WORKFLOW_VERSION,
      recall_version: ORCHESTRATION_NODE_VERSIONS.recall,
      candidate_ids: candidateIds,
      candidate_snapshot_hash: joint.candidate_snapshot_hash,
      candidate_count: candidateIds.length,
      coverage_rate: ratio(candidateIds.length, sharedEligibleIds.length),
      hard_constraint_violation_count: joint.hard_constraint_violation_count
    },
    overlap: {
      count: overlap.length,
      baseline_coverage_rate: ratio(overlap.length, baselineIds.length),
      candidate_coverage_rate: ratio(overlap.length, candidateIds.length),
      top_1_same: baselineIds[0] === candidateIds[0]
    },
    comparable: true,
    quality_claim: "none"
  };
}

function normalizeGoldenSet(value) {
  if (value?.schema_version !== ORCHESTRATION_EVALUATION_SCHEMA_VERSION) {
    throw new TypeError("固定评价集 schema_version 必须为 1.0");
  }
  const evaluationSetId = safeIdentifier(value.evaluation_set_id, "evaluation_set_id");
  if (!Array.isArray(value.cases) || value.cases.length < 1 || value.cases.length > 100) {
    throw new TypeError("固定评价集 cases 必须为 1～100 条");
  }
  const seen = new Set();
  const cases = value.cases.map((item) => {
    const caseId = safeIdentifier(item?.case_id, "case_id");
    if (seen.has(caseId)) throw new TypeError(`固定评价集 case_id 重复：${caseId}`);
    seen.add(caseId);
    const expected = item?.expected;
    if (!expected || typeof expected !== "object" || Array.isArray(expected)) {
      throw new TypeError(`${caseId}.expected 必须是对象`);
    }
    return {
      case_id: caseId,
      description: requiredText(item.description, `${caseId}.description`),
      expected: structuredClone(expected)
    };
  });
  return {
    schema_version: ORCHESTRATION_EVALUATION_SCHEMA_VERSION,
    evaluation_set_id: evaluationSetId,
    cases
  };
}

function evaluateCase(record, testCase) {
  const findings = [];
  const expected = testCase.expected;
  compareExpected(findings, "status", record.status, expected.status);
  compareExpected(findings, "review_routed", record.review_routed, expected.review_routed);
  compareExpected(findings, "resumed", record.resumed, expected.resumed);
  compareExpected(findings, "fallback_used", record.fallback_used, expected.fallback_used);
  compareExpected(
    findings,
    "fallback_succeeded",
    record.fallback_succeeded,
    expected.fallback_succeeded
  );
  compareExpected(
    findings,
    "hard_constraint_violation_count",
    record.hard_constraint_violation_count,
    expected.hard_constraint_violation_count
  );
  if (expected.selected_count !== undefined
    && record.selected_ids.length !== expected.selected_count) {
    findings.push({ field: "selected_count", code: "unexpected_value" });
  }
  if (expected.minimum_selected_count !== undefined
    && record.selected_ids.length < expected.minimum_selected_count) {
    findings.push({ field: "selected_count", code: "below_minimum" });
  }
  if (expected.minimum_retry_count !== undefined
    && record.retry_count < expected.minimum_retry_count) {
    findings.push({ field: "retry_count", code: "below_minimum" });
  }
  return findings;
}

function compareExpected(findings, field, actual, expected) {
  if (expected !== undefined && actual !== expected) {
    findings.push({ field, code: "unexpected_value" });
  }
}

function evaluateQualityGate(report, value) {
  const gates = normalizeQualityGates(value);
  const reasons = [];
  if (report.pass_rate < gates.minimum_pass_rate) reasons.push("pass_rate_below_gate");
  if (report.hard_constraint_violation_count > gates.maximum_hard_constraint_violations) {
    reasons.push("hard_constraint_violation");
  }
  if (gates.require_successful_fallbacks
    && report.fallback_attempt_count > 0
    && report.fallback_success_rate !== 1) {
    reasons.push("fallback_failure");
  }
  return {
    passed: reasons.length === 0,
    gates,
    reasons
  };
}

function normalizeQualityGates(value = {}) {
  const gates = {
    ...ORCHESTRATION_DEFAULT_QUALITY_GATES,
    ...(value ?? {})
  };
  if (!Number.isFinite(gates.minimum_pass_rate)
    || gates.minimum_pass_rate < 0
    || gates.minimum_pass_rate > 1) {
    throw new TypeError("minimum_pass_rate 必须是 0～1");
  }
  if (!Number.isInteger(gates.maximum_hard_constraint_violations)
    || gates.maximum_hard_constraint_violations < 0) {
    throw new TypeError("maximum_hard_constraint_violations 必须是非负整数");
  }
  gates.require_successful_fallbacks = gates.require_successful_fallbacks !== false;
  gates.allow_case_regressions = gates.allow_case_regressions === true;
  return gates;
}

function assertComparableEvaluations(baseline, candidate) {
  if (!baseline || !candidate) throw new TypeError("baseline 和 candidate 评价报告必须存在");
  if (baseline.evaluation_set_id !== candidate.evaluation_set_id
    || baseline.evaluation_set_hash !== candidate.evaluation_set_hash) {
    throw new TypeError("版本比较必须使用同一固定评价集");
  }
  const baselineIds = baseline.cases.map((item) => item.case_id);
  const candidateIds = candidate.cases.map((item) => item.case_id);
  if (JSON.stringify(baselineIds) !== JSON.stringify(candidateIds)) {
    throw new TypeError("版本比较的 case 顺序必须一致");
  }
}

function sumOptionalCosts(values) {
  const costs = values.filter(Number.isFinite);
  return costs.length ? round(costs.reduce((sum, value) => sum + value, 0)) : null;
}

function uniqueStrings(value, field) {
  if (!Array.isArray(value)
    || value.some((item) => typeof item !== "string" || item.length < 1 || item.length > 160)
    || new Set(value).size !== value.length) {
    throw new TypeError(`${field} 必须是不重复的非空字符串数组`);
  }
  return [...value];
}

function nonNegativeInteger(value, field) {
  if (!Number.isInteger(value) || value < 0) throw new TypeError(`${field} 必须是非负整数`);
  return value;
}

function finiteNonNegative(value, field) {
  if (!Number.isFinite(value) || value < 0) throw new TypeError(`${field} 必须是非负数`);
  return round(value);
}

function safeIdentifier(value, field) {
  const text = String(value ?? "").trim();
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(text)) throw new TypeError(`${field} 格式无效`);
  return text;
}

function requiredText(value, field) {
  const text = String(value ?? "").trim();
  if (!text) throw new TypeError(`${field} 不能为空`);
  return text;
}

function assertHash(value, field) {
  const hash = String(value ?? "");
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new TypeError(`${field} 必须是 SHA-256`);
  return hash;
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

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${stableStringify(value[key])}`
    ).join(",")}}`;
  }
  return JSON.stringify(value);
}
