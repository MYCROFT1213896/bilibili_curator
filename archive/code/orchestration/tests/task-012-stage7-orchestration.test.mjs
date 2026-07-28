import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import {
  chooseWorkflowVersion,
  compareRecommendationPaths,
  compareWorkflowEvaluations,
  createThinOrchestrationRun,
  evaluateWorkflowRuns,
  ORCHESTRATION_NODES,
  ORCHESTRATION_NODE_VERSIONS,
  ORCHESTRATION_WORKFLOW_VERSION
} from "../src/orchestration/index.mjs";
import { validateRecommendationState } from "../src/hermes-contracts/index.mjs";
import { buildJointRecallSnapshot } from "../src/joint-curation/index.mjs";
import { buildControlledJointCurationInput } from "../tools/support/joint-curation-controlled-fixture.mjs";
import {
  buildControlledOrchestrationFixture,
  ORCHESTRATION_CONTROLLED_SCENARIOS,
  runControlledOrchestrationScenario
} from "../tools/support/orchestration-controlled-fixture.mjs";

const GOLDEN_SET_URL = new URL(
  "../data/evaluation/orchestration-golden-set.json",
  import.meta.url
);

test("阶段 7 使用真实固定版本 LangGraph 依赖", async () => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const packageManifest = JSON.parse(await readFile(
    new URL("../node_modules/@langchain/langgraph/package.json", import.meta.url),
    "utf8"
  ));

  assert.equal(manifest.dependencies["@langchain/langgraph"], "1.4.8");
  assert.equal(packageManifest.version, "1.4.8");
  assert.equal(ORCHESTRATION_WORKFLOW_VERSION, "task-012-langgraph-thin-v1");
});

test("正常薄编排按顺序完成并保留可校验 RecommendationState", async () => {
  const { result } = await runControlledOrchestrationScenario("happy");

  assert.equal(result.status, "completed");
  assert.deepEqual(validateRecommendationState(result.recommendation_state), []);
  assert.deepEqual(
    result.node_metrics.map((item) => item.node),
    ["scene_compiler", "profile_curator", "hard_filter", "content_analyst", "recall", "final_curator"]
  );
  assert.equal(result.node_metrics[3].status, "skipped");
  assert.ok(result.selected_ids.length >= 1);
  assertNoWrites(result);
});

test("只有低置信度候选存在时才路由内容复审", async () => {
  const happy = await runControlledOrchestrationScenario("happy");
  const review = await runControlledOrchestrationScenario("review");

  assert.equal(happy.counters.content_analyst, 0);
  assert.equal(happy.result.routing.review_routed, false);
  assert.equal(review.counters.content_analyst, 1);
  assert.equal(review.result.routing.review_routed, true);
  assert.equal(review.result.node_metrics.find((item) => item.node === "content_analyst").status, "succeeded");
});

test("节点瞬时失败受最大尝试次数约束并记录重试", async () => {
  const { result, counters } = await runControlledOrchestrationScenario("retry");

  assert.equal(result.status, "completed");
  assert.equal(counters.hard_filter, 2);
  assert.equal(result.telemetry.retry_count, 1);
  assert.ok(result.errors.some((item) => item.code === "controlled_transient"));
  assert.equal(result.node_metrics.find((item) => item.node === "hard_filter").attempts, 2);
});

test("内容复审超时后使用无副作用降级并继续召回", async () => {
  const { result } = await runControlledOrchestrationScenario("content_timeout");
  const contentMetric = result.node_metrics.find((item) => item.node === "content_analyst");

  assert.equal(result.status, "completed");
  assert.equal(contentMetric.status, "degraded");
  assert.equal(contentMetric.fallback_used, true);
  assert.ok(contentMetric.error_codes.includes("node_timeout"));
  assert.equal(result.telemetry.fallback_succeeded, true);
  assert.ok(result.selected_ids.length >= 1);
  assertNoWrites(result);
});

test("实时硬过滤不可用时安全终止且绝不越界猜测候选", async () => {
  const { result, counters } = await runControlledOrchestrationScenario("hard_failure");

  assert.equal(result.status, "degraded");
  assert.deepEqual(result.selected_ids, []);
  assert.equal(counters.recall, 0);
  assert.equal(counters.final_curator, 0);
  assert.equal(result.telemetry.hard_constraint_violation_count, 0);
  assert.equal(result.recommendation_state.final_selection, null);
  assertNoWrites(result);
});

test("终选失败只在本轮候选快照内确定性回退", async () => {
  const { result } = await runControlledOrchestrationScenario("final_failure");

  assert.equal(result.status, "completed");
  assert.equal(result.routing.final_source, "deterministic_fallback");
  assert.equal(result.telemetry.fallback_succeeded, true);
  assert.ok(result.routing.candidate_ids.includes(result.selected_ids[0]));
  assert.equal(result.telemetry.hard_constraint_violation_count, 0);
});

test("LangGraph interrupt 在终选前暂停并从内存检查点恢复", async () => {
  const fixture = buildControlledOrchestrationFixture({ scenario: "pause_resume" });
  const run = createThinOrchestrationRun(fixture.run_options);
  const paused = await run.start();

  assert.equal(paused.status, "paused");
  assert.equal(paused.interrupt.kind, "before_final_curator");
  assert.equal(fixture.counters.final_curator, 0);
  assert.equal((await run.inspect()).status, "paused");

  const completed = await run.resume(true);
  assert.equal(completed.status, "completed");
  assert.equal(completed.routing.resumed, true);
  assert.equal(completed.routing.pause_count, 1);
  assert.equal(fixture.counters.scene_compiler, 1);
  assert.equal(fixture.counters.hard_filter, 1);
  assert.equal(fixture.counters.recall, 1);
  assert.equal(fixture.counters.final_curator, 1);
});

test("暂停后拒绝批准会跳过终选并安全降级", async () => {
  const fixture = buildControlledOrchestrationFixture({ scenario: "pause_resume" });
  const run = createThinOrchestrationRun(fixture.run_options);
  await run.start();
  const rejected = await run.resume(false);

  assert.equal(rejected.status, "degraded");
  assert.equal(rejected.routing.approval, "rejected");
  assert.deepEqual(rejected.selected_ids, []);
  assert.equal(fixture.counters.final_curator, 0);
  assert.equal(
    rejected.node_metrics.find((item) => item.node === "final_curator").status,
    "skipped"
  );
});

test("重复 start 或无暂停点 resume 会被拒绝", async () => {
  const fixture = buildControlledOrchestrationFixture({ scenario: "happy" });
  const run = createThinOrchestrationRun(fixture.run_options);
  await run.start();

  await assert.rejects(() => run.start(), /只能 start 一次/);
  await assert.rejects(() => run.resume(true), /没有等待恢复的暂停点/);
});

test("节点声称写正式数据时被拦截并走硬过滤安全终止", async () => {
  const fixture = buildControlledOrchestrationFixture({ scenario: "happy" });
  fixture.run_options.adapters.hard_filter = async () => ({
    eligible_candidate_ids: fixture.snapshot.candidate_ids,
    review_candidate_ids: [],
    hard_constraint_violation_count: 0,
    writes_content_pool: true
  });
  const result = await createThinOrchestrationRun({
    ...fixture.run_options,
    policies: {
      ...fixture.run_options.policies,
      hard_filter: { timeoutMs: 100, maxAttempts: 1 }
    }
  }).start();

  assert.equal(result.status, "degraded");
  assert.deepEqual(result.selected_ids, []);
  assert.ok(result.errors.some((item) => item.code === "node_output_forbidden"));
  assertNoWrites(result);
});

test("召回输出越过硬约束快照时被拒绝并回退到合法候选", async () => {
  const fixture = buildControlledOrchestrationFixture({ scenario: "happy" });
  fixture.run_options.adapters.recall = async () => ({
    candidate_ids: ["outside-stage7"],
    candidate_snapshot_hash: "0".repeat(64),
    candidate_coverage_rate: 1
  });
  const result = await createThinOrchestrationRun({
    ...fixture.run_options,
    policies: {
      ...fixture.run_options.policies,
      recall: { timeoutMs: 100, maxAttempts: 1 }
    }
  }).start();

  assert.equal(result.status, "completed");
  assert.equal(result.node_metrics.find((item) => item.node === "recall").status, "degraded");
  assert.ok(result.errors.some((item) => item.code === "candidate_outside_hard_snapshot"));
  assert.ok(result.selected_ids.every((videoId) =>
    fixture.snapshot.candidate_ids.includes(videoId)
  ));
});

test("内容复审不能把本轮复审宇宙之外的候选带回合法集", async () => {
  const fixture = buildControlledOrchestrationFixture({ scenario: "review" });
  fixture.run_options.adapters.content_analyst = async () => ({
    content_analysis_patches: [],
    eligible_candidate_ids_after_review: ["outside-stage7-review"],
    hard_constraint_violation_count: 0
  });
  const result = await createThinOrchestrationRun({
    ...fixture.run_options,
    policies: {
      ...fixture.run_options.policies,
      content_analyst: { timeoutMs: 100, maxAttempts: 1 }
    }
  }).start();

  assert.equal(result.status, "completed");
  assert.ok(result.errors.some((item) => item.code === "candidate_outside_review_snapshot"));
  assert.equal(
    result.node_metrics.find((item) => item.node === "content_analyst").status,
    "degraded"
  );
  assert.ok(result.selected_ids.every((videoId) =>
    fixture.snapshot.candidate_ids.includes(videoId)
  ));
});

test("每个节点都记录固定版本、耗时、成本、状态和错误码", async () => {
  const { result } = await runControlledOrchestrationScenario("content_timeout");

  assert.equal(result.node_metrics.length, ORCHESTRATION_NODES.length);
  for (const metric of result.node_metrics) {
    assert.equal(metric.version, ORCHESTRATION_NODE_VERSIONS[metric.node]);
    assert.ok(Number.isFinite(metric.latency_ms));
    assert.ok(Array.isArray(metric.error_codes));
    assert.ok(["succeeded", "degraded", "skipped"].includes(metric.status));
  }
});

test("固定评价集覆盖七类路径且质量闸门通过", async () => {
  const goldenSet = JSON.parse(await readFile(GOLDEN_SET_URL, "utf8"));
  const results = [];
  for (const scenario of ORCHESTRATION_CONTROLLED_SCENARIOS) {
    results.push((await runControlledOrchestrationScenario(scenario)).result);
  }
  const report = evaluateWorkflowRuns(results, goldenSet);

  assert.equal(report.case_count, 7);
  assert.equal(report.pass_rate, 1);
  assert.equal(report.fallback_success_rate, 1);
  assert.equal(report.hard_constraint_violation_count, 0);
  assert.equal(report.quality_gate.passed, true);
  assert.equal(report.stage_metrics.hard_filter.retry_count, 1);
});

test("同评价集回归会阻断晋级并选择上一版本", async () => {
  const baseline = await controlledEvaluation();
  baseline.workflow_version = "baseline-v1";
  const candidate = structuredClone(baseline);
  candidate.workflow_version = "candidate-regression-v2";
  candidate.cases[0].passed = false;
  candidate.passed_case_count -= 1;
  candidate.pass_rate = candidate.passed_case_count / candidate.case_count;
  const comparison = compareWorkflowEvaluations(baseline, candidate);
  const decision = chooseWorkflowVersion({
    baselineVersion: baseline.workflow_version,
    candidateVersion: candidate.workflow_version,
    comparison,
    approved: true
  });

  assert.equal(comparison.promotion_gate_passed, false);
  assert.deepEqual(comparison.regression_case_ids, ["happy"]);
  assert.equal(decision.action, "rollback_to_baseline");
  assert.equal(decision.active_version, "baseline-v1");
});

test("版本选择拒绝与比较报告不一致的版本号", async () => {
  const baseline = await controlledEvaluation();
  baseline.workflow_version = "baseline-v1";
  const candidate = structuredClone(baseline);
  candidate.workflow_version = "candidate-v2";
  const comparison = compareWorkflowEvaluations(baseline, candidate);

  assert.throws(() => chooseWorkflowVersion({
    baselineVersion: "wrong-baseline",
    candidateVersion: candidate.workflow_version,
    comparison,
    approved: true
  }), /版本完全一致/);
});

test("新旧推荐路径只在同一个实时硬约束输入快照上做影子比较", () => {
  const input = buildControlledJointCurationInput({
    now: "2026-07-25T08:00:00.000Z"
  });
  const comparison = compareRecommendationPaths(mapInput(input));

  assert.equal(comparison.comparable, true);
  assert.equal(comparison.input_snapshot.eligible_count, 36);
  assert.match(comparison.input_snapshot.hash, /^[a-f0-9]{64}$/);
  assert.equal(comparison.baseline.hard_constraint_violation_count, 0);
  assert.equal(comparison.candidate.hard_constraint_violation_count, 0);
  assert.equal(comparison.baseline.candidate_count, 10);
  assert.equal(comparison.candidate.candidate_count, 24);
  assert.equal(comparison.quality_claim, "none");
});

test("原有联合召回模块仍可脱离 LangGraph 独立运行", () => {
  const input = buildControlledJointCurationInput({
    now: "2026-07-25T08:00:00.000Z"
  });
  const snapshot = buildJointRecallSnapshot(mapInput(input));

  assert.equal(snapshot.eligible_count, 36);
  assert.equal(snapshot.candidate_count, 24);
  assert.equal(snapshot.hard_constraint_violation_count, 0);
});

test("阶段 7 CLI 一键验收覆盖评价、影子比较和回退探针", () => {
  const execution = spawnSync(process.execPath, [
    "tools/orchestration-cli.mjs",
    "acceptance"
  ], {
    cwd: new URL("..", import.meta.url),
    encoding: "utf8"
  });

  assert.equal(execution.status, 0, execution.stderr);
  const report = JSON.parse(execution.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.evaluation.pass_rate, 1);
  assert.equal(report.same_snapshot_shadow.comparable, true);
  assert.equal(report.rollback_probe.decision.action, "rollback_to_baseline");
  assertNoWrites(report);
});

async function controlledEvaluation() {
  const goldenSet = JSON.parse(await readFile(GOLDEN_SET_URL, "utf8"));
  const results = [];
  for (const scenario of ORCHESTRATION_CONTROLLED_SCENARIOS) {
    results.push((await runControlledOrchestrationScenario(scenario)).result);
  }
  return evaluateWorkflowRuns(results, goldenSet);
}

function mapInput(input) {
  return {
    sceneCards: input.scene_cards,
    contentPool: input.content_pool,
    sceneId: input.scene_id,
    profile: input.profile,
    feedbackState: input.feedback_state,
    explicitRequest: input.explicit_request,
    targetSize: input.target_size,
    referenceTime: input.reference_time,
    now: input.now
  };
}

function assertNoWrites(result) {
  assert.equal(result.writes_formal_profile, false);
  assert.equal(result.writes_feedback_state, false);
  assert.equal(result.writes_content_pool, false);
  assert.equal(result.writes_harness_ledger, false);
}
