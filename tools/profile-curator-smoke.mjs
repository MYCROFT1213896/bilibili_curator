#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import {
  buildDeterministicProfileCuratorBaseline,
  buildProfileCuratorRequest,
  evaluateProfileCuratorAdoptionGate,
  evaluateProfileCuratorPatch,
  resolveProfileCuratorReview,
  revertProfileCuratorPatch,
  validateProfileCuratorOutput
} from "../src/profile-curator/index.mjs";

const now = "2026-07-24T08:00:00.000Z";
const fixture = JSON.parse(
  await readFile(new URL("../tests/fixtures/task-012-stage5-profile-curator-input.json", import.meta.url), "utf8")
);
const golden = JSON.parse(
  await readFile(new URL("../data/evaluation/profile-curator-golden-set.json", import.meta.url), "utf8")
);
const request = buildProfileCuratorRequest({
  profile: fixture.profile,
  evidenceSummaries: fixture.evidence_summaries,
  allowedSceneIds: fixture.allowed_scene_ids,
  allowedCreatorKeys: fixture.allowed_creator_keys,
  requestId: "req_stage5_smoke",
  now
});
const patch = makePatch(request);
const resolved = resolveProfileCuratorReview({
  profile: fixture.profile,
  request,
  hermesOutput: patch,
  now,
  qualityGate: {
    baselineScore: 0.2,
    candidateScore: 1,
    sameEvaluationSet: true,
    task011RealBaselineReady: false,
    productApproved: false
  }
});
const reverted = revertProfileCuratorPatch(resolved.profile, resolved.audit_entry, { now });
const baseline = evaluateProfileCuratorPatch(
  golden,
  buildDeterministicProfileCuratorBaseline(golden)
);
const candidate = evaluateProfileCuratorPatch(golden, patch);
const unsafeNegative = structuredClone(patch);
unsafeNegative.operations[0].numeric_value = -0.05;
unsafeNegative.operations[0].evidence_ref_ids = [
  request.evidence_refs.find((item) => item.source_version === "controlled-ai-trend-v1").ref_id
];
const unavailable = resolveProfileCuratorReview({
  profile: fixture.profile,
  request,
  hermesOutput: null,
  now
});
const openGate = evaluateProfileCuratorAdoptionGate({
  baselineScore: baseline.score,
  candidateScore: candidate.score,
  sameEvaluationSet: true,
  task011RealBaselineReady: true,
  productApproved: true
});

const checks = {
  minimized_aggregate_input: !JSON.stringify(request.hermes_input).includes("raw_watch_history")
    && request.hermes_input.current_profile.behavior_sample_count === 0,
  protected_manual_override: resolved.profile.interest_weights.topics.科技 === 0.95,
  scene_feedback_not_global: !(resolved.profile.avoidance.content_types ?? []).includes("高能混剪")
    && resolved.profile.profile_metadata.curator_scene_avoidance.scene_sleep.content_types.includes("高能混剪"),
  deterministic_merge_auditable: resolved.accepted
    && resolved.audit_entry.changes.length >= 5
    && resolved.writes_formal_profile === false,
  reversible: reverted.reverted
    && reverted.profile.long_term_weights.topics.AI === fixture.profile.long_term_weights.topics.AI,
  silence_cannot_be_negative: validateProfileCuratorOutput(unsafeNegative, request)
    .some((item) => item.code === "negative_change_requires_explicit_negative_evidence"),
  controlled_quality_gate: baseline.score < candidate.score
    && candidate.passed
    && openGate.formal_refresh_allowed,
  real_baseline_gate_stays_closed: resolved.formal_refresh_allowed === false
    && resolved.execution_mode === "shadow",
  unavailable_keeps_profile: unavailable.accepted === false
    && unavailable.fallback_action === "keep_existing_profile"
    && unavailable.writes_formal_profile === false
};

const output = {
  schema_version: "1.0",
  command: "task-012-stage5-profile-curator-smoke",
  passed: Object.values(checks).every(Boolean),
  checks
};
process.stdout.write(`${JSON.stringify(output)}\n`);
if (!output.passed) process.exitCode = 1;

function makePatch(profileRequest) {
  const ref = (version) =>
    profileRequest.evidence_refs.find((item) => item.source_version === version).ref_id;
  const operations = [
    operation("op_ai", "adjust_interest_weight", "global", null, "topics", "AI", 0.05, null, ref("controlled-ai-trend-v1")),
    operation("op_sleep", "add_scene_avoidance", "scene", "scene_sleep", "content_types", "高能混剪", null, null, ref("controlled-scene-feedback-v1")),
    operation("op_game", "add_avoidance", "global", null, "topics", "游戏", null, null, ref("controlled-user-request-v1")),
    operation("op_listen", "set_consumption_preference", "global", null, "consumption_preferences", "minimum_listenability", null, "high", ref("controlled-listenability-v1")),
    operation("op_creator", "set_creator_affinity", "global", null, "creator_affinity", "受控科技作者", 0.8, null, ref("controlled-creator-v1"))
  ];
  return {
    schema_version: "1.0",
    contract_type: "ProfilePatch",
    generated_by: {
      runtime: "hermes",
      role: "profile_curator",
      prompt_version: profileRequest.prompt_version
    },
    evidence_refs: structuredClone(profileRequest.evidence_refs),
    field_confidence: operations.map((item) => ({
      field: item.operation_id,
      status: "known",
      score: 0.9,
      evidence_ref_ids: item.evidence_ref_ids
    })),
    generated_at: profileRequest.created_at,
    valid_until: profileRequest.result_valid_until,
    fallback_reasons: [],
    review_reasons: [],
    profile_id: profileRequest.profile_id,
    base_profile_version: profileRequest.base_profile_version,
    operations,
    patch_explanation: "仅依据聚合证据提出五项受控、可撤销的影子变化。"
  };
}

function operation(id, operationType, scope, sceneId, group, key, numericValue, levelValue, evidenceRefId) {
  return {
    operation_id: id,
    operation: operationType,
    scope,
    scene_id: sceneId,
    group,
    key,
    numeric_value: numericValue,
    level_value: levelValue,
    effective_until: null,
    explanation: "受控聚合证据支持该项建议。",
    evidence_ref_ids: [evidenceRefId]
  };
}
