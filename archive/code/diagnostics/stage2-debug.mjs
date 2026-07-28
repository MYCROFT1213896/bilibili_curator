#!/usr/bin/env node
import {
  validateFinalSelection,
  hashCandidateIds
} from "../src/hermes-contracts/index.mjs";

const NOW = "2026-07-24T08:00:00.000Z";
const VALID_UNTIL = "2026-07-24T08:30:00.000Z";
const ALLOWED_IDS = ["BVAllowed001", "BVAllowed002", "BVAllowed003"];
const HASH = hashCandidateIds(ALLOWED_IDS);

const validSelection = {
  schema_version: "1.0",
  contract_type: "FinalSelection",
  generated_by: { runtime: "hermes", role: "final_curator", prompt_version: "task-012-final_curator-v1" },
  evidence_refs: [{
    ref_id: "candidate_snapshot:req",
    kind: "candidate_snapshot",
    source_version: "realtime-hard-v2",
    observed_at: NOW
  }],
  field_confidence: [{
    field: "selections",
    status: "known",
    score: 0.9,
    evidence_ref_ids: ["candidate_snapshot:req"]
  }],
  generated_at: NOW,
  valid_until: VALID_UNTIL,
  fallback_reasons: [],
  review_reasons: [],
  request_id: "req_test",
  candidate_snapshot_hash: HASH,
  decision: "selected",
  selections: [{
    rank: 1,
    video_id: ALLOWED_IDS[0],
    reason: "测试",
    evidence_ref_ids: ["candidate_snapshot:req"]
  }],
  decision_reason: "测试"
};

const errors = validateFinalSelection(validSelection, { allowedCandidateIds: ALLOWED_IDS });
console.log("Errors:", JSON.stringify(errors, null, 2));
console.log("Count:", errors.length);
