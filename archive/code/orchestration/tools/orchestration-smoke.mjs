#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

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
assert.equal(report.evaluation.case_count, 7);
assert.equal(report.evaluation.pass_rate, 1);
assert.equal(report.evaluation.fallback_success_rate, 1);
assert.equal(report.evaluation.hard_constraint_violation_count, 0);
assert.equal(report.same_snapshot_shadow.comparable, true);
assert.equal(report.same_snapshot_shadow.quality_claim, "none");
assert.equal(report.rollback_probe.decision.action, "rollback_to_baseline");
assert.equal(report.writes_formal_profile, false);
assert.equal(report.writes_feedback_state, false);
assert.equal(report.writes_content_pool, false);

process.stdout.write(`${JSON.stringify({
  ok: true,
  workflow_version: report.workflow_version,
  controlled_cases: report.evaluation.case_count,
  pass_rate: report.evaluation.pass_rate,
  fallback_success_rate: report.evaluation.fallback_success_rate,
  hard_constraint_violation_count: report.evaluation.hard_constraint_violation_count,
  same_snapshot_shadow: report.same_snapshot_shadow.comparable,
  rollback_probe: report.rollback_probe.decision.action,
  writes_formal_profile: false,
  writes_feedback_state: false,
  writes_content_pool: false
})}\n`);
