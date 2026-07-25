#!/usr/bin/env node
import assert from "node:assert/strict";
import {
  buildJointCurationRequest,
  buildJointRecallSnapshot,
  resolveJointCuration,
  validateJointCurationRequest
} from "../src/joint-curation/index.mjs";
import { buildControlledJointCurationInput } from "./support/joint-curation-controlled-fixture.mjs";

const now = "2026-07-25T08:00:00.000Z";
const input = buildControlledJointCurationInput({ now });
const mapped = {
  sceneCards: input.scene_cards,
  contentPool: input.content_pool,
  sceneId: input.scene_id,
  profile: input.profile,
  feedbackState: input.feedback_state,
  explicitRequest: input.explicit_request,
  targetSize: input.target_size,
  requestId: input.request_id,
  now: input.now,
  referenceTime: input.reference_time
};
const snapshot = buildJointRecallSnapshot(mapped);
const request = buildJointCurationRequest(mapped);

assert.equal(snapshot.eligible_count, 36);
assert.equal(snapshot.candidate_count, 24);
assert.equal(snapshot.hard_constraint_violation_count, 0);
assert.deepEqual(validateJointCurationRequest(request), []);
assert.equal(request.candidate_snapshot.hard_constraint_violation_count, 0);
assert.equal(request.hermes_input.candidates.length, 24);

const fallback = resolveJointCuration({
  request,
  currentSnapshot: snapshot,
  hermesOutput: null,
  now: "2026-07-25T08:05:00.000Z",
  latencyMs: 0,
  costUsd: 0
});
assert.equal(fallback.accepted, false);
assert.equal(fallback.fallback_action, "use_current_eligible_candidate");
assert.equal(fallback.telemetry.fallback_succeeded, true);
assert.equal(fallback.telemetry.hard_constraint_violation_count, 0);

process.stdout.write(`${JSON.stringify({
  ok: true,
  eligible_count: snapshot.eligible_count,
  candidate_count: snapshot.candidate_count,
  candidate_coverage_rate: snapshot.candidate_coverage_rate,
  fallback_action: fallback.fallback_action,
  hard_constraint_violation_count: fallback.telemetry.hard_constraint_violation_count
})}\n`);
