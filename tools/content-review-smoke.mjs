#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import {
  CONTENT_REVIEW_FIELDS,
  buildContentAnalysisRequest,
  evaluateListenabilityReview,
  planDeepContentReviews,
  resolveContentAnalysisReview,
  validateContentAnalysisOutput
} from "../src/content-review/index.mjs";
import { evaluateEligibility } from "../src/recommendation-core/eligibility.mjs";

const now = "2026-07-24T08:00:00.000Z";
const scenes = JSON.parse(await readFile(new URL("../data/scene-cards.json", import.meta.url), "utf8"));
const fixture = JSON.parse(
  await readFile(new URL("../tests/fixtures/task-012-stage4-content-review-input.json", import.meta.url), "utf8")
);
const golden = JSON.parse(
  await readFile(new URL("../data/evaluation/listenability-review-golden-set.json", import.meta.url), "utf8")
);
const strictScene = scenes.find((scene) => scene.scene_id === fixture.strict_scene_ids[0]);
if (!strictScene) throw new TypeError("受控复审样本引用的严格场景不存在");
const video = structuredClone(fixture.video);
const request = buildContentAnalysisRequest({
  video,
  reviewDepth: "deep",
  evidenceSummaries: fixture.evidence_summaries,
  strictSceneIds: fixture.strict_scene_ids,
  triggerCodes: fixture.trigger_codes,
  sceneCards: scenes,
  requestId: "req_stage4_smoke",
  now
});
const patch = makePatch(request, "very_high", "very_low");
const resolved = resolveContentAnalysisReview({ request, video, hermesOutput: patch, now });
const laterRequest = buildContentAnalysisRequest({
  video,
  reviewDepth: "deep",
  evidenceSummaries: fixture.evidence_summaries,
  strictSceneIds: fixture.strict_scene_ids,
  triggerCodes: fixture.trigger_codes,
  sceneCards: scenes,
  requestId: "req_stage4_smoke_later",
  now: "2026-07-25T08:00:00.000Z"
});
const cached = resolveContentAnalysisReview({
  request: laterRequest,
  video,
  hermesOutput: null,
  cacheEntries: [resolved.cache_entry],
  now: "2026-07-25T08:00:00.000Z"
});
const noEvidencePlan = planDeepContentReviews({
  videos: [video],
  sceneCards: scenes,
  evidenceByVideo: {},
  now,
  maxReviews: 0
});
const timeout = resolveContentAnalysisReview({ request, video, hermesOutput: null, now });
const metadataRequest = buildContentAnalysisRequest({
  video,
  reviewDepth: "metadata",
  sceneCards: scenes,
  requestId: "req_stage4_metadata_smoke",
  now
});
const metadataKnown = makeMetadataPatch(metadataRequest);
const goldenPredictions = golden.items.map((item) => ({
  video_id: item.video_id,
  listenability: item.expected.listenability,
  visual_dependency: item.expected.visual_dependency,
  listenability_confidence: "known",
  visual_dependency_confidence: "known"
}));
const evaluation = evaluateListenabilityReview(golden, goldenPredictions);

const checks = {
  minimized_public_input: !JSON.stringify(request.hermes_input).includes("raw_subtitle")
    && !JSON.stringify(request.hermes_input).includes("raw_audio"),
  deep_evidence_required: request.evidence_refs.some((item) => item.kind === "public_subtitle_summary"),
  metadata_cannot_claim_known: validateContentAnalysisOutput(metadataKnown, metadataRequest)
    .some((item) => item.code === "critical_known_requires_deep_review"),
  valid_deep_patch_applied: resolved.accepted
    && resolved.video.ai_tags.tagging_metadata.source === "hermes-v1",
  strict_filter_reused: evaluateEligibility(resolved.video, strictScene).eligible,
  version_cache_reused: cached.accepted && cached.source === "cache",
  unavailable_does_not_block_pool: noEvidencePlan.requests.length === 0
    && noEvidencePlan.diagnostics.blocks_pool_publication === false
    && timeout.blocks_pool_publication === false
    && timeout.fallback_action === "keep_existing_tags",
  must_look_violation_zero: evaluation.passed
    && evaluation.must_look_violation_count === 0
};

const output = {
  schema_version: "1.0",
  command: "task-012-stage4-content-review-smoke",
  passed: Object.values(checks).every(Boolean),
  checks
};
process.stdout.write(`${JSON.stringify(output)}\n`);
if (!output.passed) process.exitCode = 1;

function makePatch(reviewRequest, listenability, visualDependency) {
  const metadataRef = reviewRequest.evidence_refs[0].ref_id;
  const deepRef = reviewRequest.evidence_refs.find((item) => item.kind !== "public_video_metadata").ref_id;
  return {
    schema_version: "1.0",
    contract_type: "ContentAnalysisPatch",
    generated_by: {
      runtime: "hermes",
      role: "content_analyst",
      prompt_version: reviewRequest.prompt_version
    },
    evidence_refs: structuredClone(reviewRequest.evidence_refs),
    field_confidence: [
      confidence("listenability", "known", deepRef),
      confidence("visual_dependency", "known", deepRef),
      confidence("suitable_scenes", "known", metadataRef)
    ],
    generated_at: reviewRequest.created_at,
    valid_until: reviewRequest.result_valid_until,
    fallback_reasons: [],
    review_reasons: [],
    video_id: reviewRequest.video_id,
    base_content_version: reviewRequest.base_content_version,
    changes: {
      topics: null,
      content_types: null,
      creator_styles: null,
      information_density: null,
      listenability,
      visual_dependency: visualDependency,
      emotional_intensity: null,
      pace: null,
      suitable_scenes: [strictScene.scene_id]
    },
    change_reason: "公开摘要显示完整人声内容不依赖画面。"
  };
}

function makeMetadataPatch(reviewRequest) {
  const metadataRef = reviewRequest.evidence_refs[0].ref_id;
  const changes = {
    topics: ["AI", "科技"],
    content_types: ["人声杂谈"],
    creator_styles: ["严谨理性"],
    information_density: "medium",
    listenability: "high",
    visual_dependency: "low",
    emotional_intensity: "low",
    pace: "steady",
    suitable_scenes: [strictScene.scene_id]
  };
  return {
    schema_version: "1.0",
    contract_type: "ContentAnalysisPatch",
    generated_by: {
      runtime: "hermes",
      role: "content_analyst",
      prompt_version: reviewRequest.prompt_version
    },
    evidence_refs: structuredClone(reviewRequest.evidence_refs),
    field_confidence: CONTENT_REVIEW_FIELDS.map((field) => confidence(field, "known", metadataRef)),
    generated_at: reviewRequest.created_at,
    valid_until: reviewRequest.result_valid_until,
    fallback_reasons: [],
    review_reasons: [],
    video_id: reviewRequest.video_id,
    base_content_version: reviewRequest.base_content_version,
    changes,
    change_reason: "元数据复审受控反例。"
  };
}

function confidence(field, status, refId) {
  return {
    field,
    status,
    score: status === "known" ? 0.92 : 0.62,
    evidence_ref_ids: [refId]
  };
}
