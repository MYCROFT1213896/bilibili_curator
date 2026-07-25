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
  validateSceneSpec,
  validateRecommendationState,
  hashCandidateIds,
  createRecommendationState
} from "../src/hermes-contracts/index.mjs";

const NOW = "2026-07-24T08:00:00.000Z";
const VALID_UNTIL = "2026-07-24T08:30:00.000Z";
const ALLOWED_IDS = ["BVAllowed001", "BVAllowed002", "BVAllowed003"];
const HASH = hashCandidateIds(ALLOWED_IDS);
const sceneCards = JSON.parse(await readFile(new URL("../data/scene-cards.json", import.meta.url), "utf8"));

let pass = 0, fail = 0;
function check(name, fn) {
  try {
    const ok = fn();
    console.log(`  ${ok ? "✅" : "❌"} ${name}`);
    if (ok) pass++; else fail++;
  } catch (err) {
    console.log(`  ❌ ${name} (异常: ${err.message})`);
    fail++;
  }
}

console.log("=== 验证 A: 隐私闸门（6 项） ===\n");
const A1 = validateHermesPayloadSafety({ api_key: "sk-xxx" });
check("拦截 api_key", () => A1.some(f => f.path.endsWith("api_key")));

const A2 = validateHermesPayloadSafety({ nested: { Cookie: "SESSDATA=x" } });
check("拦截嵌套 Cookie", () => A2.some(f => f.path.endsWith("Cookie")));

const A3 = validateHermesPayloadSafety({ full_watch_history: [{ title: "x" }] });
check("拦截完整观看历史", () => A3.some(f => f.path.endsWith("full_watch_history")));

const A4 = validateHermesPayloadSafety({ sensitive_attributes: { gender: "猜" } });
check("拦截敏感属性推断", () => A4.some(f => f.path.endsWith("sensitive_attributes")));

const A5 = validateHermesPayloadSafety({ profile_summary: "偏好科技", aggregated_feedback: {} });
check("合法负载通过", () => A5.length === 0);

const A6 = validateHermesPayloadSafety({});
check("空负载通过", () => A6.length === 0);

console.log("\n=== 验证 B: 五类 Schema 非法→降级（5 项） ===\n");
const badOutput = { schema_version: "corrupted", garbage: true };

const B1 = resolveContentAnalysisPatch(badOutput, { videoId: "BVSafe1", baseContentVersion: "pool-v4", now: NOW, validUntil: VALID_UNTIL });
check("ContentAnalysisPatch 非法→keep_existing_tags", () => B1.accepted === false && B1.fallback_action === "keep_existing_tags" && Object.values(B1.output.changes).every(v => v === null));

const B2 = resolveProfilePatch(badOutput, { profileId: "prof_safe", baseProfileVersion: "v3", now: NOW, validUntil: VALID_UNTIL });
check("ProfilePatch 非法→keep_existing_profile", () => B2.accepted === false && B2.fallback_action === "keep_existing_profile" && B2.output.operations.length === 0);

const B3 = resolveSceneSpec(badOutput, { fallbackSceneCard: sceneCards[0], now: NOW, validUntil: VALID_UNTIL });
check("SceneSpec 非法→use_preset_scene", () => B3.accepted === false && B3.fallback_action === "use_preset_scene" && B3.output.scene_type === "preset_fallback");

const B4 = resolveFinalSelection(badOutput, { requestId: "req_safe", allowedCandidateIds: ALLOWED_IDS, fallbackCandidateIds: ["BVOutside", ALLOWED_IDS[1]], now: NOW, validUntil: VALID_UNTIL });
check("FinalSelection 非法→use_deterministic_candidate", () => B4.accepted === false && B4.output.selections[0].video_id === ALLOWED_IDS[1]);

const B5 = resolveRecommendationState(badOutput, { runId: "run_safe", requestId: "req_safe", now: NOW, validUntil: VALID_UNTIL });
check("RecommendationState 非法→degraded", () => B5.accepted === false && B5.output.status === "degraded");

console.log("\n=== 验证 C: 候选集边界强制（4 项） ===\n");
const validSelection = {
  schema_version: "1.0",
  contract_type: "FinalSelection",
  generated_by: { runtime: "hermes", role: "final_curator", prompt_version: "task-012-final_curator-v1" },
  evidence_refs: [{ ref_id: "candidate_snapshot:req", kind: "candidate_snapshot", source_version: "realtime-hard-v2", observed_at: NOW }],
  field_confidence: [{ field: "selections", status: "known", score: 0.9, evidence_ref_ids: ["candidate_snapshot:req"] }],
  generated_at: NOW, valid_until: VALID_UNTIL, fallback_reasons: [], review_reasons: [],
  request_id: "req_c", candidate_snapshot_hash: HASH, decision: "selected",
  selections: [{ rank: 1, video_id: ALLOWED_IDS[0], reason: "测试", evidence_ref_ids: ["candidate_snapshot:req"] }],
  decision_reason: "测试"
};

check("合法选择通过", () => validateFinalSelection(validSelection, { allowedCandidateIds: ALLOWED_IDS }).length === 0);

const outside = structuredClone(validSelection);
outside.selections[0].video_id = "BVOutside999";
check("候选集外拒绝", () => validateFinalSelection(outside, { allowedCandidateIds: ALLOWED_IDS }).some(e => e.code === "candidate_outside_snapshot"));

const wrongHash = structuredClone(validSelection);
wrongHash.candidate_snapshot_hash = "0".repeat(64);
check("哈希不匹配拒绝", () => validateFinalSelection(wrongHash, { allowedCandidateIds: ALLOWED_IDS }).some(e => e.code === "snapshot_mismatch"));

const tooMany = structuredClone(validSelection);
tooMany.selections = ALLOWED_IDS.map((id, i) => ({ rank: i + 1, video_id: id, reason: "测试", evidence_ref_ids: ["candidate_snapshot:req"] }));
tooMany.selections.push({ rank: 4, video_id: "BVExtra", reason: "测试", evidence_ref_ids: ["candidate_snapshot:req"] });
check("超过 3 个拒绝", () => validateFinalSelection(tooMany, { allowedCandidateIds: ALLOWED_IDS.concat("BVExtra") }).some(e => e.code === "too_many_items"));

console.log("\n=== 验证 D: runtime/版本绑定（2 项） ===\n");
const deterministic = {
  schema_version: "1.0", contract_type: "ContentAnalysisPatch",
  generated_by: { runtime: "deterministic", role: "content_analyst", prompt_version: "task-012-content_analyst-v1" },
  evidence_refs: [{ ref_id: "video:BV1", kind: "public_video_metadata", source_version: "v4", observed_at: NOW }],
  field_confidence: [{ field: "changes", status: "known", score: 1, evidence_ref_ids: ["video:BV1"] }],
  generated_at: NOW, valid_until: VALID_UNTIL, fallback_reasons: [], review_reasons: [],
  video_id: "BV1", base_content_version: "v4",
  changes: { topics: ["AI"], content_types: null, creator_styles: null, information_density: null, listenability: null, visual_dependency: null, emotional_intensity: null, pace: null, suitable_scenes: null },
  change_reason: "测试"
};
const D1 = resolveContentAnalysisPatch(deterministic, { videoId: "BV1", baseContentVersion: "v4", expectedPromptVersion: "task-012-content_analyst-v1", now: NOW, validUntil: VALID_UNTIL });
check("deterministic runtime 被拦截", () => D1.accepted === false && D1.validation_errors.some(e => e.code === "runtime_mismatch"));

const stalePrompt = {
  schema_version: "1.0", contract_type: "ContentAnalysisPatch",
  generated_by: { runtime: "hermes", role: "content_analyst", prompt_version: "old-stale-v0" },
  evidence_refs: [{ ref_id: "video:BV1", kind: "public_video_metadata", source_version: "v4", observed_at: NOW }],
  field_confidence: [{ field: "changes", status: "known", score: 0.8, evidence_ref_ids: ["video:BV1"] }],
  generated_at: NOW, valid_until: VALID_UNTIL, fallback_reasons: [], review_reasons: [],
  video_id: "BV1", base_content_version: "v4",
  changes: { topics: ["AI"], content_types: null, creator_styles: null, information_density: null, listenability: null, visual_dependency: null, emotional_intensity: null, pace: null, suitable_scenes: null },
  change_reason: "测试"
};
const D2 = resolveContentAnalysisPatch(stalePrompt, { videoId: "BV1", baseContentVersion: "v4", expectedPromptVersion: "task-012-content_analyst-v1", now: NOW, validUntil: VALID_UNTIL });
check("过时 prompt 版本被拦截", () => D2.accepted === false && D2.validation_errors.some(e => e.code === "prompt_version_mismatch"));

console.log("\n=== 验证 E: 共享状态不泄露隐私（3 项） ===\n");
const safeState = createRecommendationState({
  runId: "run_e", requestId: "req_e", now: NOW, validUntil: VALID_UNTIL,
  evidenceRefs: [{ ref_id: "candidate_snapshot:req_e", kind: "candidate_snapshot", source_version: "v2", observed_at: NOW }],
  inputVersions: { content_pool: "v4:abc", profile: "v3:def", feedback_state: "v3:ghi", scene_source: "v2:jkl" }
});
check("安全状态无 interest_weights", () => !JSON.stringify(safeState).includes("interest_weights"));
check("安全状态无 watch_history", () => !JSON.stringify(safeState).includes("watch_history"));

const polluted = { ...safeState, watch_history: [{ title: "隐私" }] };
const E3 = validateRecommendationState(polluted);
check("污染状态被拒绝", () => E3.some(e => e.code === "sensitive_field"));

console.log("\n========================================");
console.log(`阶段 2 实机验证结果: ${pass}/${pass + fail} 通过`);
console.log("========================================");
process.exit(fail > 0 ? 1 : 0);
