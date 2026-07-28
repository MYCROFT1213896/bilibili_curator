#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import {
  chooseWorkflowVersion,
  compareRecommendationPaths,
  compareWorkflowEvaluations,
  evaluateWorkflowRuns,
  ORCHESTRATION_NODE_VERSIONS,
  ORCHESTRATION_WORKFLOW_VERSION
} from "../src/orchestration/index.mjs";
import { buildControlledJointCurationInput } from "./support/joint-curation-controlled-fixture.mjs";
import {
  ORCHESTRATION_CONTROLLED_SCENARIOS,
  runControlledOrchestrationScenario
} from "./support/orchestration-controlled-fixture.mjs";

try {
  const { command, options } = parseArguments(process.argv.slice(2));
  if (command === "run") {
    const scenario = options.scenario ?? "happy";
    const execution = await runControlledOrchestrationScenario(scenario, {
      resume: options["no-resume"] !== true,
      approved: options.reject !== true
    });
    writeJson({
      result: execution.result,
      initial_status: execution.initial.status,
      adapter_call_counts: execution.counters
    });
  } else if (command === "evaluate") {
    writeJson(await buildControlledEvaluation());
  } else if (command === "shadow") {
    writeJson(buildControlledShadowComparison());
  } else if (command === "acceptance") {
    const evaluation = await buildControlledEvaluation();
    const baseline = structuredClone(evaluation);
    baseline.workflow_version = "task-012-pre-langgraph-baseline-v1";
    const comparison = compareWorkflowEvaluations(baseline, evaluation);
    const failedCandidate = simulateFailedCandidate(evaluation);
    const failedComparison = compareWorkflowEvaluations(evaluation, failedCandidate);
    writeJson({
      ok: evaluation.quality_gate.passed
        && comparison.promotion_gate_passed
        && chooseWorkflowVersion({
          baselineVersion: evaluation.workflow_version,
          candidateVersion: failedCandidate.workflow_version,
          comparison: failedComparison,
          approved: true
        }).action === "rollback_to_baseline",
      workflow_version: ORCHESTRATION_WORKFLOW_VERSION,
      node_versions: ORCHESTRATION_NODE_VERSIONS,
      evaluation,
      same_snapshot_shadow: buildControlledShadowComparison(),
      promotion_probe: comparison,
      rollback_probe: {
        comparison: failedComparison,
        decision: chooseWorkflowVersion({
          baselineVersion: evaluation.workflow_version,
          candidateVersion: failedCandidate.workflow_version,
          comparison: failedComparison,
          approved: true
        })
      },
      writes_formal_profile: false,
      writes_feedback_state: false,
      writes_content_pool: false,
      writes_harness_ledger: false
    });
  } else if (command === "versions") {
    writeJson({
      workflow_version: ORCHESTRATION_WORKFLOW_VERSION,
      node_versions: ORCHESTRATION_NODE_VERSIONS
    });
  } else {
    throw new TypeError(`未知命令：${command || "(空)"}`);
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}

async function buildControlledEvaluation() {
  const goldenSet = JSON.parse(await readFile(
    new URL("../data/evaluation/orchestration-golden-set.json", import.meta.url),
    "utf8"
  ));
  const results = [];
  for (const scenario of ORCHESTRATION_CONTROLLED_SCENARIOS) {
    results.push((await runControlledOrchestrationScenario(scenario)).result);
  }
  return evaluateWorkflowRuns(results, goldenSet);
}

function buildControlledShadowComparison() {
  const input = buildControlledJointCurationInput({
    now: "2026-07-25T08:00:00.000Z"
  });
  return compareRecommendationPaths({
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
}

function simulateFailedCandidate(report) {
  const candidate = structuredClone(report);
  candidate.workflow_version = "task-012-controlled-regression";
  candidate.cases[0].passed = false;
  candidate.cases[0].findings = [{
    field: "controlled_probe",
    code: "intentional_regression"
  }];
  candidate.passed_case_count -= 1;
  candidate.pass_rate = candidate.passed_case_count / candidate.case_count;
  return candidate;
}

function parseArguments(args) {
  const command = args[0] ?? "";
  const allowed = new Set(["scenario", "no-resume", "reject"]);
  const options = {};
  for (let index = 1; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith("--")) throw new TypeError(`无法识别参数：${token}`);
    const key = token.slice(2);
    if (!allowed.has(key)) throw new TypeError(`未知选项：--${key}`);
    if (Object.hasOwn(options, key)) throw new TypeError(`重复选项：--${key}`);
    if (["no-resume", "reject"].includes(key)) {
      options[key] = true;
      continue;
    }
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new TypeError(`--${key} 缺少值`);
    options[key] = value;
    index += 1;
  }
  return { command, options };
}

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}
