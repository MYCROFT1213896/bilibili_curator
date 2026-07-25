#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import {
  HERMES_CONTRACT_SCHEMAS,
  resolveContentAnalysisPatch,
  resolveFinalSelection,
  resolveProfilePatch,
  resolveRecommendationState,
  resolveSceneSpec,
  validateContentAnalysisPatch,
  validateFinalSelection,
  validateHermesPayloadSafety,
  validateProfilePatch,
  validateRecommendationState,
  validateSceneSpec
} from "../src/hermes-contracts/index.mjs";

const now = "2026-07-24T08:00:00.000Z";
const validUntil = "2026-07-24T08:30:00.000Z";
const invalidHermesOutput = { schema_version: "broken", video_id: "BVOutsideCandidate" };
const sceneCards = JSON.parse(await readFile(new URL("../data/scene-cards.json", import.meta.url), "utf8"));

const content = resolveContentAnalysisPatch(invalidHermesOutput, {
  videoId: "BVSafeContent01",
  baseContentVersion: "pool-v4",
  now,
  validUntil
});
const profile = resolveProfilePatch(invalidHermesOutput, {
  profileId: "profile_smoke",
  baseProfileVersion: "profile-v3",
  now,
  validUntil
});
const scene = resolveSceneSpec(invalidHermesOutput, {
  fallbackSceneCard: sceneCards[0],
  now,
  validUntil
});
const allowedCandidateIds = ["BVAllowed001", "BVAllowed002"];
const selection = resolveFinalSelection(invalidHermesOutput, {
  requestId: "req_stage2_smoke",
  allowedCandidateIds,
  fallbackCandidateIds: ["BVOutsideCandidate", "BVAllowed002"],
  now,
  validUntil
});
const state = resolveRecommendationState(invalidHermesOutput, {
  runId: "run_stage2_smoke",
  requestId: "req_stage2_smoke",
  now,
  validUntil
});
const privacyFindings = validateHermesPayloadSafety({
  api_key: "redacted-fixture",
  Cookie: "SESSDATA=redacted-fixture",
  full_watch_history: [],
  sensitive_attributes: {}
});

const checks = {
  five_contract_schemas: Object.keys(HERMES_CONTRACT_SCHEMAS).length === 5,
  content_invalid_intercepted: !content.accepted
    && content.output
    && Object.values(content.output.changes).every((item) => item === null)
    && validateContentAnalysisPatch(content.output).length === 0,
  profile_invalid_intercepted: !profile.accepted
    && profile.output?.operations?.length === 0
    && validateProfilePatch(profile.output).length === 0,
  scene_preset_fallback: !scene.accepted
    && scene.fallback_action === "use_preset_scene"
    && validateSceneSpec(scene.output).length === 0,
  final_candidate_boundary: !selection.accepted
    && selection.output?.selections?.[0]?.video_id === "BVAllowed002"
    && validateFinalSelection(selection.output, { allowedCandidateIds }).length === 0,
  safe_state_rebuilt: !state.accepted
    && state.output?.status === "degraded"
    && validateRecommendationState(state.output).length === 0,
  privacy_gate: privacyFindings.length >= 4
};

const output = {
  schema_version: "1.0",
  command: "task-012-stage2-contract-smoke",
  passed: Object.values(checks).every(Boolean),
  checks
};

process.stdout.write(`${JSON.stringify(output)}\n`);
if (!output.passed) process.exitCode = 1;
