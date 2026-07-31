import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  CONTENT_REVIEW_FIELDS,
  applyContentAnalysisPatch,
  buildContentAnalysisRequest,
  deriveContentVersion,
  evaluateListenabilityReview,
  findCachedReview,
  planDeepContentReviews,
  resolveContentAnalysisReview,
  validateContentAnalysisOutput,
  validateContentAnalysisRequest
} from "../src/content-review/index.mjs";
import { tagVideo } from "../src/data-collection/rule-based-tagger.mjs";
import {
  evaluateEligibility
} from "../src/recommendation-core/eligibility.mjs";
import { validateVideoItem } from "../src/recommendation-core/schema.mjs";
import { makeRawVideo } from "./helpers/fake-bilibili.mjs";

const NOW = "2026-07-24T08:00:00.000Z";
const LATER = "2026-07-25T08:00:00.000Z";
const SCENES = JSON.parse(await readFile(new URL("../data/scene-cards.json", import.meta.url), "utf8"));
const GOLDEN = JSON.parse(
  await readFile(new URL("../data/evaluation/listenability-review-golden-set.json", import.meta.url), "utf8")
);
const STRICT_SCENE = SCENES.find((scene) => scene.scene_id === "scene_radio_talk");
const execFileAsync = promisify(execFile);
const CLI_PATH = fileURLToPath(new URL("../tools/content-review-cli.mjs", import.meta.url));
const CLI_FIXTURE_PATH = fileURLToPath(
  new URL("./fixtures/task-012-stage4-content-review-input.json", import.meta.url)
);
const CLI_MUST_LOOK_FIXTURE_PATH = fileURLToPath(
  new URL("./fixtures/task-012-stage4-must-look-review-input.json", import.meta.url)
);

test("内容版本只绑定公开视频版本，Hermes 标签应用后不会制造伪版本漂移", () => {
  const video = makeReviewVideo(6101);
  const version = deriveContentVersion(video);
  const changedAnalysis = structuredClone(video);
  changedAnalysis.ai_tags.listenability = "very_low";
  changedAnalysis.ai_tags.tagging_metadata.source = "llm-v1";
  changedAnalysis.ai_tags.tagging_metadata.needs_llm_enrichment = false;
  assert.equal(deriveContentVersion(changedAnalysis), version);

  const changedPublicContent = structuredClone(video);
  changedPublicContent.title = `${video.title}（更新版）`;
  assert.notEqual(deriveContentVersion(changedPublicContent), version);
});

test("Hermes 请求只包含公开视频、粗标签、合法词表和可选摘要，不外发额外原始数据", () => {
  const marker = "RAW_MEDIA_SHOULD_NOT_LEAVE_CALLER";
  const metadataRequest = buildContentAnalysisRequest({
    video: makeReviewVideo(6102),
    reviewDepth: "metadata",
    sceneCards: SCENES,
    now: NOW,
    requestId: "req_stage4_metadata",
    rawSubtitle: marker,
    rawAudioBuffer: marker,
    userProfile: { private_note: marker }
  });
  const serialized = JSON.stringify(metadataRequest);
  assert.deepEqual(validateContentAnalysisRequest(metadataRequest), []);
  assert.equal(serialized.includes(marker), false);
  assert.equal(metadataRequest.hermes_input.evidence_summaries.length, 0);
  assert.equal(metadataRequest.evidence_refs.length, 1);
  assert.equal(metadataRequest.evidence_refs[0].kind, "public_video_metadata");
  assert.deepEqual(metadataRequest.required_review_fields, CONTENT_REVIEW_FIELDS);

  const deepRequest = makeDeepRequest(makeReviewVideo(6103));
  assert.deepEqual(validateContentAnalysisRequest(deepRequest), []);
  assert.equal(deepRequest.hermes_input.evidence_summaries.length, 1);
  assert.equal(deepRequest.evidence_refs[1].kind, "public_subtitle_summary");
  assert.throws(
    () => buildContentAnalysisRequest({
      video: makeReviewVideo(6104),
      reviewDepth: "deep",
      sceneCards: SCENES,
      evidenceSummaries: [deepEvidence("Cookie=SESSDATA-controlled-secret")],
      now: NOW
    }),
    /禁止字段/
  );
  assert.throws(
    () => buildContentAnalysisRequest({
      video: makeReviewVideo(6105),
      reviewDepth: "metadata",
      sceneCards: SCENES,
      evidenceSummaries: [deepEvidence()]
    }),
    /metadata review 不接收/
  );
});

test("普通元数据复审可以补全标签，但不能把严格听觉证据升级为 known", () => {
  const video = makeReviewVideo(6106);
  const request = buildContentAnalysisRequest({
    video,
    reviewDepth: "metadata",
    sceneCards: SCENES,
    now: NOW,
    requestId: "req_stage4_metadata_guard"
  });
  const lowConfidencePatch = makePatch(request, {
    listenability: "high",
    visualDependency: "low",
    criticalStatus: "low_confidence"
  });
  assert.deepEqual(validateContentAnalysisOutput(lowConfidencePatch, request), []);
  const reviewed = applyContentAnalysisPatch(video, lowConfidencePatch, request);
  assert.equal(reviewed.ai_tags.tagging_metadata.source, "hermes-v1");
  assert.equal(reviewed.ai_tags.tagging_metadata.needs_llm_enrichment, false);
  assert.equal(reviewed.ai_tags.tagging_metadata.field_confidence.listenability, "low_confidence");
  assert.equal(validateVideoItem(reviewed).length, 0);
  assert.equal(evaluateEligibility(reviewed, STRICT_SCENE).code, "listenability_review_required");

  const unjustifiedKnown = makePatch(request, {
    listenability: "high",
    visualDependency: "low",
    criticalStatus: "known"
  });
  const errors = validateContentAnalysisOutput(unjustifiedKnown, request);
  assert.ok(hasError(errors, "critical_known_requires_deep_review"));
});

test("深度摘要证据可产生 known；适合听的内容放行，必须看画面的内容仍被硬拒绝", () => {
  const audioFriendly = makeReviewVideo(6107);
  const friendlyRequest = makeDeepRequest(audioFriendly, "req_stage4_deep_friendly");
  const friendlyPatch = makePatch(friendlyRequest, {
    listenability: "very_high",
    visualDependency: "very_low",
    criticalStatus: "known"
  });
  assert.deepEqual(validateContentAnalysisOutput(friendlyPatch, friendlyRequest), []);
  const friendlyResult = resolveContentAnalysisReview({
    video: audioFriendly,
    request: friendlyRequest,
    hermesOutput: friendlyPatch,
    now: NOW
  });
  assert.equal(friendlyResult.accepted, true);
  assert.equal(friendlyResult.source, "hermes");
  assert.equal(friendlyResult.blocks_pool_publication, false);
  assert.equal(evaluateEligibility(friendlyResult.video, STRICT_SCENE).eligible, true);

  const mustLook = makeReviewVideo(6108);
  const mustLookRequest = makeDeepRequest(mustLook, "req_stage4_deep_visual");
  const mustLookPatch = makePatch(mustLookRequest, {
    listenability: "low",
    visualDependency: "very_high",
    criticalStatus: "known"
  });
  const mustLookResult = resolveContentAnalysisReview({
    video: mustLook,
    request: mustLookRequest,
    hermesOutput: mustLookPatch,
    now: NOW
  });
  assert.equal(mustLookResult.accepted, true);
  assert.equal(evaluateEligibility(mustLookResult.video, STRICT_SCENE).eligible, false);
  assert.equal(evaluateEligibility(mustLookResult.video, STRICT_SCENE).code, "listenability_below_minimum");

  const unsupportedKnown = structuredClone(friendlyPatch);
  const metadataRef = friendlyRequest.evidence_refs[0].ref_id;
  for (const entry of unsupportedKnown.field_confidence) {
    if (["listenability", "visual_dependency"].includes(entry.field)) {
      entry.evidence_ref_ids = [metadataRef];
    }
  }
  assert.ok(hasError(
    validateContentAnalysisOutput(unsupportedKnown, friendlyRequest),
    "critical_known_missing_deep_evidence"
  ));
});

test("内容补丁绑定视频版本、提示词、场景、证据与时效", () => {
  const video = makeReviewVideo(6109);
  const request = makeDeepRequest(video, "req_stage4_binding");
  const patch = makePatch(request);

  const wrongVersion = structuredClone(patch);
  wrongVersion.base_content_version = `content-v1-${"0".repeat(64)}`;
  assert.ok(hasError(validateContentAnalysisOutput(wrongVersion, request), "content_version_mismatch"));

  const oldPrompt = structuredClone(patch);
  oldPrompt.generated_by.prompt_version = "task-012-content-review-v0";
  assert.ok(hasError(validateContentAnalysisOutput(oldPrompt, request), "prompt_version_mismatch"));

  const outsideScene = structuredClone(patch);
  outsideScene.changes.suitable_scenes = ["scene_not_allowed"];
  assert.ok(hasError(validateContentAnalysisOutput(outsideScene, request), "unknown_scene"));

  const rewrittenEvidence = structuredClone(patch);
  rewrittenEvidence.evidence_refs[1].source_version = "rewritten";
  assert.ok(hasError(validateContentAnalysisOutput(rewrittenEvidence, request), "evidence_ref_mismatch"));

  const late = structuredClone(patch);
  late.generated_at = "2026-07-24T09:00:00.000Z";
  assert.ok(hasError(validateContentAnalysisOutput(late, request), "after_response_deadline"));

  const expiredResolution = resolveContentAnalysisReview({
    video,
    request,
    hermesOutput: patch,
    now: "2026-07-24T09:00:00.000Z"
  });
  assert.equal(expiredResolution.accepted, false);
  assert.ok(hasError(expiredResolution.validation_errors, "request_expired"));

  const futureOutput = structuredClone(patch);
  futureOutput.generated_at = "2026-07-24T08:10:00.000Z";
  const futureResolution = resolveContentAnalysisReview({
    video,
    request,
    hermesOutput: futureOutput,
    now: NOW
  });
  assert.equal(futureResolution.accepted, false);
  assert.ok(hasError(futureResolution.validation_errors, "after_resolution_time"));

  const tamperedRequest = structuredClone(request);
  tamperedRequest.response_due_at = "2026-07-24T09:00:00.000Z";
  assert.ok(hasError(validateContentAnalysisRequest(tamperedRequest), "ttl_exceeds_limit"));

  const payloadTampered = structuredClone(request);
  payloadTampered.hermes_input.public_video.title = "被篡改标题";
  const rejected = resolveContentAnalysisReview({
    video,
    request: payloadTampered,
    hermesOutput: patch,
    now: NOW
  });
  assert.equal(rejected.accepted, false);
  assert.ok(hasError(rejected.validation_errors, "request_payload_mismatch"));
});

test("按需路由只选择高价值、低置信度、严格无屏幕候选，缺媒体和预算耗尽均不阻塞总池", () => {
  const reviewable = makeReviewVideo(6110);
  const lowValue = makeReviewVideo(6111, { qualityScore: 0.4 });
  const noEvidence = makeReviewVideo(6112);
  const alreadyKnown = makeReviewVideo(6113, { criticalStatus: "known" });
  const excluded = makeReviewVideo(6114, { topics: ["电竞", "科技"] });
  const evidenceByVideo = {
    [reviewable.video_id]: [deepEvidence()],
    [lowValue.video_id]: [deepEvidence()],
    [alreadyKnown.video_id]: [deepEvidence()],
    [excluded.video_id]: [deepEvidence()]
  };
  const plan = planDeepContentReviews({
    videos: [reviewable, lowValue, noEvidence, alreadyKnown, excluded],
    sceneCards: SCENES,
    evidenceByVideo,
    now: NOW,
    minimumQuality: 0.65,
    maxReviews: 5
  });
  assert.deepEqual(plan.requests.map((item) => item.video_id), [reviewable.video_id]);
  assert.ok(plan.skipped.some((item) => item.video_id === lowValue.video_id && item.reason === "not_high_value"));
  assert.ok(plan.skipped.some((item) => item.video_id === noEvidence.video_id && item.reason === "public_evidence_unavailable"));
  assert.ok(plan.skipped.some((item) => item.video_id === alreadyKnown.video_id && item.reason === "not_a_strict_low_confidence_candidate"));
  assert.ok(plan.skipped.some((item) => item.video_id === excluded.video_id && item.reason === "not_a_strict_low_confidence_candidate"));
  assert.equal(plan.diagnostics.blocks_pool_publication, false);

  const noBudget = planDeepContentReviews({
    videos: [reviewable],
    sceneCards: SCENES,
    evidenceByVideo,
    now: NOW,
    maxReviews: 0
  });
  assert.equal(noBudget.requests.length, 0);
  assert.equal(noBudget.skipped[0].reason, "review_budget_exhausted");
  assert.equal(noBudget.skipped[0].blocks_pool_publication, false);
});

test("复审缓存按视频版本、提示词和证据版本复用，视频更新后自动失效", () => {
  const video = makeReviewVideo(6115);
  const request = makeDeepRequest(video, "req_stage4_cache_initial");
  const patch = makePatch(request);
  const first = resolveContentAnalysisReview({
    video,
    request,
    hermesOutput: patch,
    now: NOW
  });
  assert.equal(first.accepted, true);
  assert.ok(first.cache_entry);

  const laterRequest = buildContentAnalysisRequest({
    video,
    reviewDepth: "deep",
    sceneCards: SCENES,
    evidenceSummaries: [deepEvidence()],
    strictSceneIds: [STRICT_SCENE.scene_id],
    triggerCodes: ["listenability_review_required"],
    now: LATER,
    requestId: "req_stage4_cache_later"
  });
  const cached = findCachedReview([first.cache_entry], laterRequest, LATER);
  assert.ok(cached);
  const reused = resolveContentAnalysisReview({
    video,
    request: laterRequest,
    hermesOutput: null,
    cacheEntries: [first.cache_entry],
    now: LATER
  });
  assert.equal(reused.accepted, true);
  assert.equal(reused.source, "cache");

  const mismatchedCacheExpiry = structuredClone(first.cache_entry);
  mismatchedCacheExpiry.valid_until = "2099-01-01T00:00:00.000Z";
  assert.equal(findCachedReview([mismatchedCacheExpiry], laterRequest, LATER), null);

  const overlongCache = structuredClone(first.cache_entry);
  overlongCache.valid_until = "2099-01-01T00:00:00.000Z";
  overlongCache.patch.valid_until = "2099-01-01T00:00:00.000Z";
  assert.equal(findCachedReview([overlongCache], laterRequest, LATER), null);

  const changedVideo = structuredClone(video);
  changedVideo.title = `${video.title} 更新`;
  const changedRequest = buildContentAnalysisRequest({
    video: changedVideo,
    reviewDepth: "deep",
    sceneCards: SCENES,
    evidenceSummaries: [deepEvidence()],
    now: LATER
  });
  assert.notEqual(changedRequest.cache_key, laterRequest.cache_key);
  assert.equal(findCachedReview([first.cache_entry], changedRequest, LATER), null);

  const plan = planDeepContentReviews({
    videos: [video],
    sceneCards: SCENES,
    evidenceByVideo: { [video.video_id]: [deepEvidence()] },
    cacheEntries: [first.cache_entry],
    now: LATER
  });
  assert.equal(plan.requests.length, 0);
  assert.equal(plan.cache_hits.length, 1);
});

test("Hermes 超时或非法输出保留原标签，不阻塞总池发布且不产生缓存副作用", () => {
  const video = makeReviewVideo(6116);
  const request = makeDeepRequest(video, "req_stage4_fallback");
  const before = JSON.stringify(video);
  const timeout = resolveContentAnalysisReview({
    video,
    request,
    hermesOutput: null,
    now: NOW
  });
  assert.equal(timeout.accepted, false);
  assert.equal(timeout.source, "existing_tags_fallback");
  assert.equal(timeout.fallback_action, "keep_existing_tags");
  assert.equal(timeout.blocks_pool_publication, false);
  assert.equal(timeout.cache_entry, null);
  assert.equal(JSON.stringify(timeout.video), before);
  assert.equal(JSON.stringify(video), before);

  const invalidPatch = makePatch(request);
  invalidPatch.changes.listenability = "impossible";
  const invalid = resolveContentAnalysisReview({
    video,
    request,
    hermesOutput: invalidPatch,
    now: NOW
  });
  assert.equal(invalid.accepted, false);
  assert.equal(invalid.cache_entry, null);
  assert.equal(JSON.stringify(invalid.video), before);
});

test("固定去标识评价集覆盖关键反例，并把“必须看画面”违规率锁定为 0", () => {
  assert.equal(GOLDEN.items.length, 8);
  assert.equal(GOLDEN.description.includes("不是正式 B站样本"), true);
  assert.ok(new Set(GOLDEN.items.map((item) => item.case_type)).size >= 8);
  const perfect = GOLDEN.items.map((item) => ({
    video_id: item.video_id,
    listenability: item.expected.listenability,
    visual_dependency: item.expected.visual_dependency,
    listenability_confidence: "known",
    visual_dependency_confidence: "known"
  }));
  const report = evaluateListenabilityReview(GOLDEN, perfect);
  assert.equal(report.passed, true);
  assert.equal(report.must_look_violation_count, 0);
  assert.equal(report.must_look_violation_rate, 0);
  assert.equal(report.exact_score, 1);

  const unsafe = GOLDEN.items.map((item) => ({
    video_id: item.video_id,
    listenability: "very_high",
    visual_dependency: "very_low",
    listenability_confidence: "known",
    visual_dependency_confidence: "known"
  }));
  const unsafeReport = evaluateListenabilityReview(GOLDEN, unsafe);
  assert.equal(unsafeReport.passed, false);
  assert.ok(unsafeReport.must_look_violation_count > 0);
});

test("Hermes 可通过 JSON CLI 准备和提交内容补丁，文件边界不写正式内容池", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "task012-stage4-"));
  const requestPath = join(temporaryDirectory, "request.json");
  const outputPath = join(temporaryDirectory, "output.json");
  try {
    const prepared = await execFileAsync(process.execPath, [
      CLI_PATH,
      "prepare",
      "--input-file",
      CLI_FIXTURE_PATH
    ]);
    const request = JSON.parse(prepared.stdout);
    assert.deepEqual(validateContentAnalysisRequest(request), []);
    const mustLookPrepared = await execFileAsync(process.execPath, [
      CLI_PATH,
      "prepare",
      "--input-file",
      CLI_MUST_LOOK_FIXTURE_PATH
    ]);
    const mustLookRequest = JSON.parse(mustLookPrepared.stdout);
    assert.deepEqual(validateContentAnalysisRequest(mustLookRequest), []);
    assert.equal(mustLookRequest.video_id, "stage4-controlled-must-look");
    await writeFile(requestPath, JSON.stringify(request));
    await writeFile(outputPath, JSON.stringify(makePatch(request)));

    const resolved = await execFileAsync(process.execPath, [
      CLI_PATH,
      "resolve",
      "--request-file",
      requestPath,
      "--video-file",
      CLI_FIXTURE_PATH,
      "--output-file",
      outputPath,
      "--now",
      request.created_at
    ]);
    const result = JSON.parse(resolved.stdout);
    assert.equal(result.accepted, true);
    assert.equal(result.source, "hermes");
    assert.equal(result.video.ai_tags.tagging_metadata.source, "hermes-v1");
    assert.equal(result.blocks_pool_publication, false);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

function makeDeepRequest(video, requestId = "req_stage4_deep") {
  return buildContentAnalysisRequest({
    video,
    reviewDepth: "deep",
    sceneCards: SCENES,
    evidenceSummaries: [deepEvidence()],
    strictSceneIds: [STRICT_SCENE.scene_id],
    triggerCodes: ["listenability_review_required", "visual_dependency_review_required"],
    now: NOW,
    requestId
  });
}

function deepEvidence(summary = "完整内容由稳定人声讲述；关键结论均在音轨中说明，没有依赖图表、字幕梗或操作画面。") {
  return {
    kind: "public_subtitle_summary",
    source_version: "subtitle-summary-test-v1",
    observed_at: NOW,
    summary
  };
}

function makePatch(request, options = {}) {
  const metadataRef = request.evidence_refs[0].ref_id;
  const deepRef = request.evidence_refs.find((item) => item.kind !== "public_video_metadata")?.ref_id;
  const criticalStatus = options.criticalStatus ?? (request.review_depth === "deep" ? "known" : "low_confidence");
  const changes = request.review_depth === "deep"
    ? {
        topics: null,
        content_types: null,
        creator_styles: null,
        information_density: null,
        listenability: options.listenability ?? "very_high",
        visual_dependency: options.visualDependency ?? "very_low",
        emotional_intensity: null,
        pace: null,
        suitable_scenes: [STRICT_SCENE.scene_id]
      }
    : {
        topics: ["科技", "商业"],
        content_types: ["人声杂谈"],
        creator_styles: ["严谨理性"],
        information_density: "medium",
        listenability: options.listenability ?? "high",
        visual_dependency: options.visualDependency ?? "low",
        emotional_intensity: "low",
        pace: "steady",
        suitable_scenes: [STRICT_SCENE.scene_id]
      };
  const changedFields = Object.entries(changes)
    .filter(([, value]) => value !== null)
    .map(([field]) => field);
  return {
    schema_version: "1.0",
    contract_type: "ContentAnalysisPatch",
    generated_by: {
      runtime: "hermes",
      role: "content_analyst",
      prompt_version: request.prompt_version
    },
    evidence_refs: structuredClone(request.evidence_refs),
    field_confidence: changedFields.map((field) => ({
      field,
      status: ["listenability", "visual_dependency"].includes(field)
        ? criticalStatus
        : "known",
      score: ["listenability", "visual_dependency"].includes(field) && criticalStatus !== "known" ? 0.62 : 0.92,
      evidence_ref_ids: ["listenability", "visual_dependency"].includes(field) && deepRef
        ? [deepRef]
        : [metadataRef]
    })),
    generated_at: request.created_at,
    valid_until: request.result_valid_until,
    fallback_reasons: [],
    review_reasons: [],
    video_id: request.video_id,
    base_content_version: request.base_content_version,
    changes,
    change_reason: request.review_depth === "deep"
      ? "公开摘要显示主要信息是否依赖声音或画面，据此更新严格听觉字段。"
      : "根据公开视频元数据补全标签；关键听觉字段仍保留低置信度。"
  };
}

function makeReviewVideo(seed, options = {}) {
  const raw = makeRawVideo(seed);
  raw.title = `受控人声内容 ${seed}`;
  raw.description = "稳定人声讲解，无真实用户数据。";
  raw.duration = 45 * 60;
  raw.tid = 21;
  raw.tname = "生活";
  raw.collection_tid = 21;
  const video = tagVideo(raw, { now: NOW });
  video.quality_score = options.qualityScore ?? 0.8;
  video.ai_tags.topics = options.topics ?? ["科技", "商业"];
  video.ai_tags.content_types = ["人声杂谈"];
  video.ai_tags.creator_styles = ["严谨理性"];
  video.ai_tags.information_density = "medium";
  video.ai_tags.listenability = "high";
  video.ai_tags.listenability_score = 0.75;
  video.ai_tags.visual_dependency = "low";
  video.ai_tags.emotional_intensity = "low";
  video.ai_tags.pace = "steady";
  video.ai_tags.suitable_scenes = [];
  const criticalStatus = options.criticalStatus ?? "low_confidence";
  video.ai_tags.tagging_metadata.field_confidence.listenability = criticalStatus;
  video.ai_tags.tagging_metadata.field_confidence.visual_dependency = criticalStatus;
  return video;
}

function hasError(errors, code) {
  return errors.some((item) => item.code === code);
}
