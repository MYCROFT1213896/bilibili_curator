import { createHash, randomUUID } from "node:crypto";
import {
  createFinalSelectionFallback,
  EVIDENCE_REFERENCE_SCHEMA,
  FINAL_SELECTION_SCHEMA,
  hashCandidateIds,
  validateContractStructure,
  validateFinalSelection,
  validateHermesPayloadSafety
} from "../hermes-contracts/index.mjs";
import { generateProfileSummary } from "../harness/profile-summary.mjs";
import {
  calculateFreshnessScore,
  calculateQualityScore,
  calculateSceneFitScore,
  createEmptyFeedbackState,
  ELIGIBILITY_MODES,
  normalizeFeedbackState,
  normalizeUserProfile,
  recommendForScene
} from "../recommendation-core/recommender.mjs";
import { isTaxonomyValue } from "../recommendation-core/taxonomy.mjs";

export const JOINT_CURATION_SCHEMA_VERSION = "1.0";
export const JOINT_CURATION_PROMPT_VERSION = "task-012-joint-curation-v1";
export const JOINT_CURATION_REQUEST_TTL_MINUTES = 30;
export const JOINT_CURATION_RESULT_TTL_MINUTES = 30;
export const JOINT_CURATION_DEFAULT_TARGET_SIZE = 24;
export const JOINT_CURATION_MIN_TARGET_SIZE = 20;
export const JOINT_CURATION_MAX_TARGET_SIZE = 30;
export const JOINT_RECALL_CHANNELS = Object.freeze([
  "scene_match",
  "long_term_interest",
  "recent_change",
  "creator_affinity",
  "exploration",
  "explicit_request"
]);

const DETERMINISTIC_WEIGHTS = Object.freeze({
  scene_match: 0.26,
  long_term_interest: 0.22,
  recent_change: 0.14,
  creator_affinity: 0.10,
  exploration: 0.08,
  explicit_request: 0.12,
  quality: 0.06,
  freshness: 0.02
});

export function buildJointRecallSnapshot(input = {}) {
  const scene = resolveScene(input.sceneCards, input.sceneId);
  const profile = normalizeUserProfile(input.profile);
  const feedbackState = input.feedbackState
    ? normalizeFeedbackState(input.feedbackState, profile.profile_id)
    : createEmptyFeedbackState(profile.profile_id);
  const targetSize = normalizeTargetSize(input.targetSize);
  const explicitRequest = normalizeExplicitRequest(input.explicitRequest);
  const referenceTime = toIso(input.referenceTime
    ?? input.contentPool?.generated_at
    ?? input.now
    ?? new Date());
  const recommendation = recommendForScene(
    input.sceneCards,
    input.contentPool,
    scene.scene_id,
    profile,
    feedbackState,
    {
      now: referenceTime,
      includeEligibleSnapshot: true,
      candidateLimit: JOINT_CURATION_MAX_TARGET_SIZE,
      eligibilityMode: ELIGIBILITY_MODES.REALTIME_HARD
    }
  );
  const scored = (recommendation.eligibleSnapshot ?? []).map((item) =>
    buildRecallCandidate(item, scene, profile, explicitRequest, referenceTime)
  );
  const selected = selectJointCandidates(scored, targetSize);
  const candidateIds = selected.map((item) => item.video.video_id);
  const snapshotHash = hashCandidateIds(candidateIds);
  const channelCoverage = Object.fromEntries(JOINT_RECALL_CHANNELS.map((channel) => {
    const eligibleForChannel = scored.filter((item) => item.channel_scores[channel] > 0);
    const selectedForChannel = selected.filter((item) => item.channel_scores[channel] > 0);
    return [channel, {
      eligible_count: eligibleForChannel.length,
      selected_count: selectedForChannel.length,
      protected_count: selected.filter((item) => item.selected_by.includes(channel)).length
    }];
  }));
  return {
    schema_version: JOINT_CURATION_SCHEMA_VERSION,
    eligibility_policy: ELIGIBILITY_MODES.REALTIME_HARD,
    scene,
    profile,
    feedback_state: feedbackState,
    explicit_request: explicitRequest,
    reference_time: referenceTime,
    target_size: targetSize,
    eligible_count: scored.length,
    eligible_snapshot_hash: hashCandidateIds(
      scored.map((item) => item.video.video_id)
    ),
    candidate_count: selected.length,
    candidate_coverage_rate: ratio(selected.length, scored.length),
    candidate_snapshot_hash: snapshotHash,
    candidate_ids: candidateIds,
    deterministic_fallback_candidate_ids: candidateIds.slice(0, 3),
    candidates: selected,
    channel_coverage: channelCoverage,
    hard_constraint_violation_count: 0,
    input_versions: deriveInputVersions({
      contentPool: input.contentPool,
      profile,
      feedbackState,
      scene,
      explicitRequest
    })
  };
}

export function buildJointCurationRequest(input = {}) {
  const now = toIso(input.now ?? new Date());
  const responseDueAt = toIso(input.responseDueAt
    ?? new Date(Date.parse(now) + JOINT_CURATION_REQUEST_TTL_MINUTES * 60_000));
  const resultValidUntil = toIso(input.resultValidUntil
    ?? new Date(Date.parse(now) + JOINT_CURATION_RESULT_TTL_MINUTES * 60_000));
  assertTimeWindow(now, responseDueAt, resultValidUntil);
  const snapshot = buildJointRecallSnapshot({ ...input, now });
  const evidenceRefs = buildEvidenceReferences(snapshot, now);
  const request = {
    schema_version: JOINT_CURATION_SCHEMA_VERSION,
    request_id: safeIdentifier(input.requestId ?? `req_joint_${randomUUID()}`, "requestId"),
    created_at: now,
    response_due_at: responseDueAt,
    result_valid_until: resultValidUntil,
    role: "final_curator",
    prompt_version: JOINT_CURATION_PROMPT_VERSION,
    eligibility_policy: ELIGIBILITY_MODES.REALTIME_HARD,
    input_versions: snapshot.input_versions,
    candidate_snapshot: {
      target_size: snapshot.target_size,
      eligible_count: snapshot.eligible_count,
      count: snapshot.candidate_count,
      coverage_rate: snapshot.candidate_coverage_rate,
      hash: snapshot.candidate_snapshot_hash,
      hard_constraint_violation_count: snapshot.hard_constraint_violation_count,
      channel_coverage: snapshot.channel_coverage
    },
    deterministic_fallback_candidate_ids: snapshot.deterministic_fallback_candidate_ids,
    evidence_refs: evidenceRefs,
    hermes_input: {
      scene: minimalScene(snapshot.scene),
      profile_summary: generateProfileSummary(snapshot.profile),
      explicit_request: structuredClone(snapshot.explicit_request),
      candidates: snapshot.candidates.map((item) => publicCandidate(item))
    },
    output_schema: FINAL_SELECTION_SCHEMA,
    instructions: ""
  };
  request.instructions = buildInstructions({
    requestId: request.request_id,
    snapshotHash: snapshot.candidate_snapshot_hash,
    responseDueAt,
    resultValidUntil
  });
  const errors = validateJointCurationRequest(request);
  if (errors.length > 0) {
    const first = errors[0];
    throw new TypeError(`无法构建联合终选请求：${first.path}/${first.code}`);
  }
  return structuredClone(request);
}

export function validateJointCurationRequest(value) {
  const errors = [];
  if (value?.schema_version !== JOINT_CURATION_SCHEMA_VERSION) errors.push(error("schema_version", "invalid_schema"));
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(value?.request_id ?? "")) errors.push(error("request_id", "invalid_identifier"));
  if (value?.role !== "final_curator") errors.push(error("role", "invalid_role"));
  if (value?.prompt_version !== JOINT_CURATION_PROMPT_VERSION) errors.push(error("prompt_version", "invalid_prompt_version"));
  if (value?.eligibility_policy !== ELIGIBILITY_MODES.REALTIME_HARD) {
    errors.push(error("eligibility_policy", "hard_policy_required"));
  }
  for (const field of ["created_at", "response_due_at", "result_valid_until"]) {
    if (!isCanonicalIso(value?.[field])) errors.push(error(field, "invalid_datetime"));
  }
  validateRequestTimeWindow(value, errors);
  const targetSize = value?.candidate_snapshot?.target_size;
  if (!Number.isInteger(targetSize)
    || targetSize < JOINT_CURATION_MIN_TARGET_SIZE
    || targetSize > JOINT_CURATION_MAX_TARGET_SIZE) {
    errors.push(error("candidate_snapshot.target_size", "invalid_target_size"));
  }
  const candidates = value?.hermes_input?.candidates;
  if (!Array.isArray(candidates)
    || candidates.length !== value?.candidate_snapshot?.count
    || candidates.length > JOINT_CURATION_MAX_TARGET_SIZE) {
    errors.push(error("hermes_input.candidates", "candidate_count_mismatch"));
  }
  const candidateIds = (candidates ?? []).map((item) => item?.video_id);
  if (candidateIds.some((item) => !cleanText(item)) || new Set(candidateIds).size !== candidateIds.length) {
    errors.push(error("hermes_input.candidates", "invalid_candidate_ids"));
  }
  if (value?.candidate_snapshot?.hash !== hashCandidateIds(candidateIds)) {
    errors.push(error("candidate_snapshot.hash", "snapshot_mismatch"));
  }
  if (value?.candidate_snapshot?.count > value?.candidate_snapshot?.eligible_count) {
    errors.push(error("candidate_snapshot.count", "exceeds_eligible_count"));
  }
  if (value?.candidate_snapshot?.hard_constraint_violation_count !== 0) {
    errors.push(error("candidate_snapshot.hard_constraint_violation_count", "hard_constraint_violation"));
  }
  const expectedCoverage = ratio(value?.candidate_snapshot?.count, value?.candidate_snapshot?.eligible_count);
  if (value?.candidate_snapshot?.coverage_rate !== expectedCoverage) {
    errors.push(error("candidate_snapshot.coverage_rate", "coverage_mismatch"));
  }
  if (!JOINT_RECALL_CHANNELS.every((channel) => {
    const coverage = value?.candidate_snapshot?.channel_coverage?.[channel];
    return coverage
      && Number.isInteger(coverage.eligible_count)
      && Number.isInteger(coverage.selected_count)
      && Number.isInteger(coverage.protected_count)
      && coverage.eligible_count >= 0
      && coverage.selected_count >= 0
      && coverage.protected_count >= 0
      && coverage.selected_count <= value.candidate_snapshot.count
      && coverage.protected_count <= coverage.selected_count
      && coverage.selected_count <= coverage.eligible_count;
  })) {
    errors.push(error("candidate_snapshot.channel_coverage", "incomplete_channel_coverage"));
  }
  const fallbackIds = value?.deterministic_fallback_candidate_ids;
  if (!Array.isArray(fallbackIds)
    || fallbackIds.length > 3
    || fallbackIds.some((item) => !candidateIds.includes(item))
    || new Set(fallbackIds).size !== fallbackIds.length) {
    errors.push(error("deterministic_fallback_candidate_ids", "invalid_fallback_candidates"));
  }
  if (value?.output_schema !== FINAL_SELECTION_SCHEMA
    && JSON.stringify(value?.output_schema) !== JSON.stringify(FINAL_SELECTION_SCHEMA)) {
    errors.push(error("output_schema", "schema_mismatch"));
  }
  const referenceIds = new Set();
  const referencesById = new Map();
  for (let index = 0; index < (value?.evidence_refs?.length ?? 0); index += 1) {
    const reference = value.evidence_refs[index];
    for (const finding of validateContractStructure(reference, EVIDENCE_REFERENCE_SCHEMA)) {
      errors.push(prefixSchemaError(finding, `evidence_refs.${index}`));
    }
    if (referenceIds.has(reference?.ref_id)) errors.push(error(`evidence_refs.${index}.ref_id`, "duplicate"));
    referenceIds.add(reference?.ref_id);
    referencesById.set(reference?.ref_id, reference);
    if (reference?.observed_at !== value?.created_at) {
      errors.push(error(`evidence_refs.${index}.observed_at`, "must_match_request_time"));
    }
  }
  const requiredKinds = ["scene_template", "profile_summary", "candidate_snapshot"];
  for (const kind of requiredKinds) {
    if ((value?.evidence_refs ?? []).filter((item) => item?.kind === kind).length !== 1) {
      errors.push(error("evidence_refs", "required_evidence_kind", kind));
    }
  }
  const explicitRequestPresent = hasExplicitRequestSafe(value?.hermes_input?.explicit_request);
  const expectedEvidenceCount = (candidates?.length ?? 0) + 3 + (explicitRequestPresent ? 1 : 0);
  if ((value?.evidence_refs?.length ?? 0) !== expectedEvidenceCount
    || (value?.evidence_refs ?? []).filter((item) => item?.kind === "user_request").length
      !== (explicitRequestPresent ? 1 : 0)) {
    errors.push(error("evidence_refs", "unexpected_evidence_set"));
  }
  const profileReference = (value?.evidence_refs ?? []).find((item) => item?.kind === "profile_summary");
  if (profileReference?.source_version !== value?.input_versions?.profile) {
    errors.push(error("evidence_refs", "profile_version_mismatch"));
  }
  const snapshotReference = (value?.evidence_refs ?? []).find((item) => item?.kind === "candidate_snapshot");
  if (snapshotReference?.source_version !== `joint-v1-${value?.candidate_snapshot?.hash}`) {
    errors.push(error("evidence_refs", "snapshot_version_mismatch"));
  }
  for (let index = 0; index < (candidates?.length ?? 0); index += 1) {
    const candidate = candidates[index];
    const candidateReference = referencesById.get(candidate?.evidence_ref_id);
    if (!candidateReference) {
      errors.push(error(`hermes_input.candidates.${index}.evidence_ref_id`, "unknown_evidence_ref"));
    } else if (candidateReference.kind !== "public_video_metadata") {
      errors.push(error(`hermes_input.candidates.${index}.evidence_ref_id`, "invalid_evidence_kind"));
    }
    if (!Array.isArray(candidate?.recall_channels)
      || candidate.recall_channels.some((channel) => !JOINT_RECALL_CHANNELS.includes(channel))) {
      errors.push(error(`hermes_input.candidates.${index}.recall_channels`, "invalid_recall_channels"));
    }
  }
  const sceneReference = referencesById.get(value?.hermes_input?.scene?.evidence_ref_id);
  if (!sceneReference) {
    errors.push(error("hermes_input.scene.evidence_ref_id", "unknown_evidence_ref"));
  } else if (sceneReference.kind !== "scene_template") {
    errors.push(error("hermes_input.scene.evidence_ref_id", "invalid_evidence_kind"));
  }
  for (const finding of validateHermesPayloadSafety(value?.hermes_input)) errors.push(finding);
  return uniqueErrors(errors);
}

export function validateJointCurationOutput(value, request) {
  const requestErrors = validateJointCurationRequest(request);
  if (requestErrors.length > 0) {
    return requestErrors.map((item) => ({ ...item, path: `$request.${item.path}` }));
  }
  const candidateIds = request.hermes_input.candidates.map((item) => item.video_id);
  const evidenceIds = request.evidence_refs.map((item) => item.ref_id);
  const requiredEvidenceIds = requiredSelectionEvidenceIds(request);
  const errors = validateFinalSelection(value, {
    expectedRuntime: "hermes",
    expectedPromptVersion: request.prompt_version,
    expectedRequestId: request.request_id,
    allowedCandidateIds: candidateIds,
    candidateSnapshotHash: request.candidate_snapshot.hash,
    allowedEvidenceRefIds: evidenceIds,
    requiredEvidenceRefIds: requiredEvidenceIds
  });
  const expectedReferences = new Map(request.evidence_refs.map((item) => [item.ref_id, item]));
  for (let index = 0; index < (value?.evidence_refs?.length ?? 0); index += 1) {
    const actual = value.evidence_refs[index];
    const expected = expectedReferences.get(actual?.ref_id);
    if (expected && !sameEvidenceReference(actual, expected)) {
      errors.push(error(`evidence_refs.${index}`, "evidence_ref_mismatch"));
    }
  }
  const candidateRefs = new Map(request.hermes_input.candidates.map((item) => [
    item.video_id,
    item.evidence_ref_id
  ]));
  const outputEvidenceIds = new Set((value?.evidence_refs ?? []).map((item) => item?.ref_id));
  const snapshotRefId = request.evidence_refs.find((item) => item.kind === "candidate_snapshot")?.ref_id;
  for (let index = 0; index < (value?.selections?.length ?? 0); index += 1) {
    const selection = value.selections[index];
    const candidateRefId = candidateRefs.get(selection.video_id);
    if (!selection?.evidence_ref_ids?.includes(candidateRefId) || !outputEvidenceIds.has(candidateRefId)) {
      errors.push(error(`selections.${index}.evidence_ref_ids`, "candidate_evidence_required"));
    }
    if (!selection?.evidence_ref_ids?.includes(snapshotRefId) || !outputEvidenceIds.has(snapshotRefId)) {
      errors.push(error(`selections.${index}.evidence_ref_ids`, "snapshot_evidence_required"));
    }
  }
  if (isCanonicalIso(value?.generated_at)) {
    if (Date.parse(value.generated_at) < Date.parse(request.created_at)) {
      errors.push(error("generated_at", "before_request"));
    }
    if (Date.parse(value.generated_at) > Date.parse(request.response_due_at)) {
      errors.push(error("generated_at", "after_response_deadline"));
    }
  }
  if (isCanonicalIso(value?.valid_until)
    && Date.parse(value.valid_until) > Date.parse(request.result_valid_until)) {
    errors.push(error("valid_until", "exceeds_result_validity"));
  }
  return uniqueErrors(errors);
}

export function resolveJointCuration(input = {}) {
  const now = toIso(input.now ?? new Date());
  const request = input.request;
  const requestErrors = validateJointCurationRequest(request);
  const currentSnapshotProvided = isUsableCurrentSnapshot(input.currentSnapshot);
  const currentSnapshot = currentSnapshotProvided
    ? input.currentSnapshot
    : createEmptyCurrentSnapshot();
  const driftErrors = requestErrors.length > 0
    ? []
    : [
        ...(!currentSnapshotProvided ? [error("$current", "current_snapshot_required")] : []),
        ...validateCurrentSnapshot(request, currentSnapshot)
      ];
  const timeErrors = requestErrors.length > 0 ? [] : [
    ...(Date.parse(now) > Date.parse(request.response_due_at)
      ? [error("response_due_at", "request_expired")]
      : []),
    ...(isCanonicalIso(input.hermesOutput?.generated_at)
      && Date.parse(input.hermesOutput.generated_at) > Date.parse(now)
      ? [error("generated_at", "after_resolution_time")]
      : []),
    ...(isCanonicalIso(input.hermesOutput?.valid_until)
      && Date.parse(input.hermesOutput.valid_until) < Date.parse(now)
      ? [error("valid_until", "result_expired")]
      : [])
  ];
  const boundaryErrors = [...requestErrors, ...driftErrors, ...timeErrors];
  const outputErrors = boundaryErrors.length > 0
    ? boundaryErrors
    : validateJointCurationOutput(input.hermesOutput, request);
  const fallbackContext = fallbackContextFromSnapshot(request, currentSnapshot, now);
  let finalSelection;
  let source;
  let accepted;
  let fallbackAction;
  if (outputErrors.length === 0) {
    finalSelection = structuredClone(input.hermesOutput);
    source = "hermes";
    accepted = true;
    fallbackAction = null;
  } else {
    finalSelection = createFinalSelectionFallback(fallbackContext, outputErrors);
    source = "deterministic_fallback";
    accepted = false;
    fallbackAction = finalSelection.decision === "selected"
      ? "use_current_eligible_candidate"
      : "no_recommendation";
  }
  const currentCandidates = new Map(currentSnapshot.candidates.map((item) => [
    item.video.video_id,
    publicCandidate(item)
  ]));
  const selectedCandidates = finalSelection.selections
    .map((selection) => currentCandidates.get(selection.video_id))
    .filter(Boolean);
  const latencyMs = finiteNonNegative(input.latencyMs);
  const costUsd = finiteNonNegative(input.costUsd);
  return {
    schema_version: JOINT_CURATION_SCHEMA_VERSION,
    request_id: request?.request_id ?? null,
    accepted,
    source,
    final_selection: finalSelection,
    selected_candidates: selectedCandidates,
    validation_errors: structuredClone(outputErrors),
    fallback_action: fallbackAction,
    candidate_snapshot: {
      count: currentSnapshot.candidate_count,
      eligible_count: currentSnapshot.eligible_count,
      coverage_rate: currentSnapshot.candidate_coverage_rate,
      hash: currentSnapshot.candidate_snapshot_hash,
      hard_constraint_violation_count: currentSnapshot.hard_constraint_violation_count
    },
    telemetry: {
      candidate_coverage_rate: currentSnapshot.candidate_coverage_rate,
      selection_latency_ms: latencyMs,
      model_cost_usd: costUsd,
      selected_count: finalSelection.selections.length,
      fallback_used: !accepted,
      fallback_succeeded: !accepted
        ? Boolean(finalSelection && (
          finalSelection.decision === "selected"
          || (finalSelection.decision === "no_selection" && currentSnapshot.candidate_count === 0)
        ))
        : null,
      hard_constraint_violation_count: selectedCandidates.length === finalSelection.selections.length ? 0 : 1
    },
    writes_feedback_state: false,
    writes_harness_ledger: false
  };
}

function buildRecallCandidate(item, scene, profile, explicitRequest, referenceTime) {
  const video = item.video;
  const tags = video.ai_tags ?? {};
  const sceneScore = calculateSceneFitScore(video, scene).score;
  const longTermScore = tagGroupScore(tags, profile.long_term_weights ?? profile.interest_weights);
  const recentScore = recentChangeScore(tags, profile);
  const creatorScore = clamp01(profile.creator_affinity?.[video.up_name] ?? 0);
  const explorationScore = explorationScoreFor(video, profile);
  const explicitScore = explicitRequestScore(video, tags, explicitRequest);
  const quality = calculateQualityScore(video);
  const freshness = calculateFreshnessScore(video, referenceTime);
  const channelScores = {
    scene_match: round(sceneScore),
    long_term_interest: round(longTermScore),
    recent_change: round(recentScore),
    creator_affinity: round(creatorScore),
    exploration: round(explorationScore),
    explicit_request: round(explicitScore)
  };
  const deterministicScore = round(
    channelScores.scene_match * DETERMINISTIC_WEIGHTS.scene_match
    + channelScores.long_term_interest * DETERMINISTIC_WEIGHTS.long_term_interest
    + channelScores.recent_change * DETERMINISTIC_WEIGHTS.recent_change
    + channelScores.creator_affinity * DETERMINISTIC_WEIGHTS.creator_affinity
    + channelScores.exploration * DETERMINISTIC_WEIGHTS.exploration
    + channelScores.explicit_request * DETERMINISTIC_WEIGHTS.explicit_request
    + quality * DETERMINISTIC_WEIGHTS.quality
    + freshness * DETERMINISTIC_WEIGHTS.freshness
  );
  return {
    video,
    deterministic_score: deterministicScore,
    quality_score: round(quality),
    freshness_score: round(freshness),
    channel_scores: channelScores,
    selected_by: []
  };
}

function selectJointCandidates(scored, targetSize) {
  const selectedById = new Map();
  const quota = Math.max(1, Math.floor(targetSize / JOINT_RECALL_CHANNELS.length));
  for (const channel of JOINT_RECALL_CHANNELS) {
    const ranked = [...scored]
      .filter((item) => item.channel_scores[channel] > 0)
      .sort((left, right) =>
        right.channel_scores[channel] - left.channel_scores[channel]
        || compareRecallCandidate(left, right));
    let protectedCount = 0;
    for (const candidate of ranked) {
      if (protectedCount >= quota) break;
      const videoId = candidate.video.video_id;
      const existing = selectedById.get(videoId);
      if (existing) {
        if (!existing.selected_by.includes(channel)) existing.selected_by.push(channel);
        protectedCount += 1;
        continue;
      }
      if (selectedById.size >= targetSize) break;
      const selected = structuredClone(candidate);
      selected.selected_by.push(channel);
      selectedById.set(videoId, selected);
      protectedCount += 1;
    }
  }
  for (const candidate of [...scored].sort(compareRecallCandidate)) {
    if (selectedById.size >= targetSize) break;
    if (!selectedById.has(candidate.video.video_id)) {
      selectedById.set(candidate.video.video_id, structuredClone(candidate));
    }
  }
  return [...selectedById.values()].sort(compareRecallCandidate);
}

function compareRecallCandidate(left, right) {
  if (right.deterministic_score !== left.deterministic_score) {
    return right.deterministic_score - left.deterministic_score;
  }
  if (right.quality_score !== left.quality_score) return right.quality_score - left.quality_score;
  return String(left.video.video_id).localeCompare(String(right.video.video_id));
}

function publicCandidate(item) {
  const video = item.video;
  const tags = video.ai_tags ?? {};
  const evidenceRefId = candidateEvidenceRefId(video.video_id);
  return {
    video_id: video.video_id,
    title: video.title,
    up_name: video.up_name,
    url: video.url,
    duration_seconds: video.duration_seconds,
    summary: cleanText(video.summary).slice(0, 500),
    topics: [...(tags.topics ?? [])],
    content_types: [...(tags.content_types ?? [])],
    creator_styles: [...(tags.creator_styles ?? [])],
    information_density: tags.information_density,
    listenability: tags.listenability,
    visual_dependency: tags.visual_dependency,
    emotional_intensity: tags.emotional_intensity,
    pace: tags.pace ?? null,
    quality_score: Number.isFinite(video.quality_score) ? video.quality_score : null,
    recall_channels: JOINT_RECALL_CHANNELS.filter((channel) => item.channel_scores[channel] > 0),
    recall_reasons: recallReasons(item),
    evidence_ref_id: evidenceRefId
  };
}

function recallReasons(item) {
  const reasons = [];
  if (item.channel_scores.scene_match > 0) reasons.push("符合当前场景的结构化软偏好");
  if (item.channel_scores.long_term_interest > 0) reasons.push("命中长期画像兴趣");
  if (item.channel_scores.recent_change > 0) reasons.push("命中近期正向变化");
  if (item.channel_scores.creator_affinity > 0) reasons.push("命中已有创作者亲和");
  if (item.channel_scores.exploration > 0) reasons.push("属于受控探索候选");
  if (item.channel_scores.explicit_request > 0) reasons.push("命中用户本轮明确要求");
  return reasons.slice(0, 6);
}

function buildEvidenceReferences(snapshot, observedAt) {
  const sceneSummary = minimalScene(snapshot.scene);
  const base = [
    {
      ref_id: sceneSummary.evidence_ref_id,
      kind: "scene_template",
      source_version: `scene-v1-${sha256(stableStringify(snapshot.scene)).slice(0, 40)}`,
      observed_at: observedAt
    },
    {
      ref_id: `profile:${sha256(generateProfileSummary(snapshot.profile)).slice(0, 40)}`,
      kind: "profile_summary",
      source_version: snapshot.input_versions.profile,
      observed_at: observedAt
    },
    {
      ref_id: `snapshot:${snapshot.candidate_snapshot_hash}`,
      kind: "candidate_snapshot",
      source_version: `joint-v1-${snapshot.candidate_snapshot_hash}`,
      observed_at: observedAt
    }
  ];
  if (hasExplicitRequest(snapshot.explicit_request)) {
    base.push({
      ref_id: `request:${sha256(stableStringify(snapshot.explicit_request)).slice(0, 40)}`,
      kind: "user_request",
      source_version: `request-v1-${sha256(stableStringify(snapshot.explicit_request)).slice(0, 40)}`,
      observed_at: observedAt
    });
  }
  return [
    ...base,
    ...snapshot.candidates.map((item) => ({
      ref_id: candidateEvidenceRefId(item.video.video_id),
      kind: "public_video_metadata",
      source_version: deriveVideoVersion(item.video),
      observed_at: observedAt
    }))
  ];
}

function requiredSelectionEvidenceIds(request) {
  return request.evidence_refs
    .filter((item) => ["scene_template", "profile_summary", "candidate_snapshot"].includes(item.kind))
    .map((item) => item.ref_id);
}

function fallbackContextFromSnapshot(request, snapshot, now) {
  const snapshotRef = {
    ref_id: `snapshot:${snapshot.candidate_snapshot_hash}`,
    kind: "candidate_snapshot",
    source_version: `joint-v1-${snapshot.candidate_snapshot_hash}`,
    observed_at: now
  };
  return {
    requestId: request?.request_id ?? "req_joint_fallback",
    allowedCandidateIds: snapshot.candidate_ids,
    fallbackCandidateIds: snapshot.deterministic_fallback_candidate_ids,
    candidateSnapshotHash: snapshot.candidate_snapshot_hash,
    evidenceRefs: [snapshotRef],
    now,
    validUntil: new Date(Date.parse(now) + JOINT_CURATION_RESULT_TTL_MINUTES * 60_000).toISOString()
  };
}

function validateCurrentSnapshot(request, snapshot) {
  const errors = [];
  if (snapshot?.eligibility_policy !== ELIGIBILITY_MODES.REALTIME_HARD) {
    errors.push(error("$current.eligibility_policy", "hard_policy_required"));
  }
  if (snapshot?.candidate_snapshot_hash !== request?.candidate_snapshot?.hash) {
    errors.push(error("$current.candidate_snapshot_hash", "candidate_snapshot_changed"));
  }
  if (stableStringify(snapshot?.input_versions) !== stableStringify(request?.input_versions)) {
    errors.push(error("$current.input_versions", "input_version_changed"));
  }
  if ((snapshot?.hard_constraint_violation_count ?? 1) !== 0) {
    errors.push(error("$current.hard_constraint_violation_count", "hard_constraint_violation"));
  }
  if (stableStringify(snapshot?.candidates?.map(publicCandidate))
    !== stableStringify(request?.hermes_input?.candidates)) {
    errors.push(error("$current.candidates", "candidate_payload_changed"));
  }
  if (snapshot?.scene
    && stableStringify(minimalScene(snapshot.scene)) !== stableStringify(request?.hermes_input?.scene)) {
    errors.push(error("$current.scene", "scene_payload_changed"));
  }
  if (snapshot?.profile
    && generateProfileSummary(snapshot.profile) !== request?.hermes_input?.profile_summary) {
    errors.push(error("$current.profile", "profile_summary_changed"));
  }
  if (stableStringify(snapshot?.explicit_request)
    !== stableStringify(request?.hermes_input?.explicit_request)) {
    errors.push(error("$current.explicit_request", "explicit_request_changed"));
  }
  return errors;
}

function createEmptyCurrentSnapshot() {
  return {
    eligibility_policy: ELIGIBILITY_MODES.REALTIME_HARD,
    scene: null,
    profile: null,
    explicit_request: normalizeExplicitRequest(),
    candidate_count: 0,
    eligible_count: 0,
    candidate_coverage_rate: null,
    candidate_snapshot_hash: hashCandidateIds([]),
    candidate_ids: [],
    deterministic_fallback_candidate_ids: [],
    hard_constraint_violation_count: 0,
    input_versions: {},
    candidates: []
  };
}

function normalizeExplicitRequest(value = {}) {
  const request = {
    summary: cleanText(value?.summary).slice(0, 400),
    topics: uniqueStrings(value?.topics),
    content_types: uniqueStrings(value?.content_types),
    creator_styles: uniqueStrings(value?.creator_styles),
    creators: uniqueStrings(value?.creators).slice(0, 20)
  };
  for (const group of ["topics", "content_types", "creator_styles"]) {
    for (const item of request[group]) {
      if (!isTaxonomyValue(group, item)) throw new TypeError(`explicitRequest.${group} 包含词表外值：${item}`);
    }
  }
  const safetyErrors = validateHermesPayloadSafety(request);
  if (safetyErrors.length > 0) {
    const first = safetyErrors[0];
    throw new TypeError(`用户明确要求包含禁止字段：${first.path}/${first.code}`);
  }
  return request;
}

function explicitRequestScore(video, tags, request) {
  const matches = [
    overlapScore(tags.topics ?? [], request.topics),
    overlapScore(tags.content_types ?? [], request.content_types),
    overlapScore(tags.creator_styles ?? [], request.creator_styles),
    request.creators.includes(video.up_name) ? 1 : 0
  ];
  return Math.max(...matches, 0);
}

function tagGroupScore(tags, groups = {}) {
  return Math.max(
    weightedArrayScore(tags.topics, groups.topics),
    weightedArrayScore(tags.content_types, groups.content_types),
    weightedArrayScore(tags.creator_styles, groups.creator_styles)
  );
}

function recentChangeScore(tags, profile) {
  const positiveFeedback = Object.fromEntries(["topics", "content_types", "creator_styles"].map((group) => [
    group,
    Object.fromEntries(Object.entries(profile.feedback_adjustments?.[group] ?? {})
      .filter(([, weight]) => Number(weight) > 0))
  ]));
  return Math.max(
    tagGroupScore(tags, profile.short_term_weights ?? {}),
    tagGroupScore(tags, positiveFeedback)
  );
}

function explorationScoreFor(video, profile) {
  const strength = clamp01(profile.exploration?.novelty_strength ?? 0.3);
  const knownAffinity = clamp01(profile.creator_affinity?.[video.up_name] ?? 0);
  const unfamiliarBonus = clamp01(profile.exploration?.unfamiliar_creator_bonus ?? 0);
  return clamp01(strength * (1 - knownAffinity) + unfamiliarBonus);
}

function weightedArrayScore(values = [], weights = {}) {
  return Math.max(0, ...values.map((value) => clamp01(weights?.[value] ?? 0)));
}

function overlapScore(left = [], right = []) {
  if (right.length === 0) return 0;
  const allowed = new Set(right);
  return left.some((item) => allowed.has(item)) ? 1 : 0;
}

function minimalScene(scene) {
  return {
    evidence_ref_id: `scene:${sha256(stableStringify({
      scene_id: scene.scene_id,
      context: scene.context,
      preferences: scene.preferences,
      hard_constraints: scene.hard_constraints
    })).slice(0, 40)}`,
    scene_id: scene.scene_id,
    name: scene.name,
    short_description: scene.short_description ?? "",
    intent: scene.intent ?? "",
    context: structuredClone(scene.context),
    preferences: structuredClone(scene.preferences),
    hard_constraints: structuredClone(scene.hard_constraints ?? {})
  };
}

function deriveInputVersions({ contentPool, profile, feedbackState, scene, explicitRequest }) {
  return {
    content_pool: `pool-v1-${sha256(stableStringify(contentPool))}`,
    profile: `profile-v1-${sha256(stableStringify(profile))}`,
    feedback_state: `feedback-v1-${sha256(stableStringify(feedbackState))}`,
    scene: `scene-v1-${sha256(stableStringify(scene))}`,
    explicit_request: `request-v1-${sha256(stableStringify(explicitRequest))}`
  };
}

function deriveVideoVersion(video) {
  return `video-v1-${sha256(stableStringify({
    video_id: video.video_id,
    title: video.title,
    up_name: video.up_name,
    duration_seconds: video.duration_seconds,
    summary: video.summary ?? "",
    quality_score: video.quality_score ?? null,
    availability: video.availability,
    ai_tags: video.ai_tags
  }))}`;
}

function candidateEvidenceRefId(videoId) {
  return `video:${sha256(videoId).slice(0, 40)}`;
}

function resolveScene(sceneCards, sceneId) {
  const scene = sceneCards?.find((item) => item.scene_id === sceneId);
  if (!scene) throw new TypeError(`找不到 Scene Card：${String(sceneId)}`);
  return structuredClone(scene);
}

function normalizeTargetSize(value) {
  const target = value ?? JOINT_CURATION_DEFAULT_TARGET_SIZE;
  if (!Number.isInteger(target)
    || target < JOINT_CURATION_MIN_TARGET_SIZE
    || target > JOINT_CURATION_MAX_TARGET_SIZE) {
    throw new TypeError(`targetSize 必须是 ${JOINT_CURATION_MIN_TARGET_SIZE}～${JOINT_CURATION_MAX_TARGET_SIZE} 的整数`);
  }
  return target;
}

function hasExplicitRequest(value) {
  return Boolean(value.summary
    || value.topics.length
    || value.content_types.length
    || value.creator_styles.length
    || value.creators.length);
}

function hasExplicitRequestSafe(value) {
  return Boolean(cleanText(value?.summary)
    || (Array.isArray(value?.topics) && value.topics.length)
    || (Array.isArray(value?.content_types) && value.content_types.length)
    || (Array.isArray(value?.creator_styles) && value.creator_styles.length)
    || (Array.isArray(value?.creators) && value.creators.length));
}

function isUsableCurrentSnapshot(value) {
  return Boolean(value
    && Array.isArray(value.candidates)
    && value.candidates.every((item) => cleanText(item?.video?.video_id))
    && Array.isArray(value.candidate_ids)
    && Array.isArray(value.deterministic_fallback_candidate_ids));
}

function buildInstructions(context) {
  return [
    "你是 B站个人内容策展系统的终选策展员，只输出 FinalSelection JSON。",
    `request_id 必须为 ${context.requestId}，candidate_snapshot_hash 必须为 ${context.snapshotHash}。`,
    "只能从 hermes_input.candidates 选择，默认选一个，确有并列价值时最多三个；不得补选总池、旧会话或候选集外视频。",
    "结合当前场景、最小画像摘要、用户本轮明确要求、公开视频信息和召回理由重排；硬约束已经确定，不得建议放宽。",
    "每个选择必须引用对应 candidate 的 evidence_ref_id 和 candidate_snapshot 证据；所有证据引用必须原样复制。",
    "若没有任何候选值得推荐，可返回 decision=no_selection 和空 selections，不得伪造候选。",
    `generated_by.runtime=hermes、generated_by.role=final_curator、generated_by.prompt_version=${JOINT_CURATION_PROMPT_VERSION}。`,
    `generated_at 不得晚于 ${context.responseDueAt}，valid_until 不得晚于 ${context.resultValidUntil}。`,
    "reason 和 decision_reason 只写可核查短理由，不输出内部路径名、分数、Markdown 或隐藏思维过程。"
  ].join("\n");
}

function validateRequestTimeWindow(value, errors) {
  if (isCanonicalIso(value?.created_at) && isCanonicalIso(value?.response_due_at)) {
    const ttl = Date.parse(value.response_due_at) - Date.parse(value.created_at);
    if (ttl <= 0) errors.push(error("response_due_at", "invalid_time_order"));
    if (ttl > JOINT_CURATION_REQUEST_TTL_MINUTES * 60_000) {
      errors.push(error("response_due_at", "ttl_exceeds_limit"));
    }
  }
  if (isCanonicalIso(value?.created_at) && isCanonicalIso(value?.result_valid_until)) {
    const ttl = Date.parse(value.result_valid_until) - Date.parse(value.created_at);
    if (ttl <= 0) errors.push(error("result_valid_until", "invalid_time_order"));
    if (ttl > JOINT_CURATION_RESULT_TTL_MINUTES * 60_000) {
      errors.push(error("result_valid_until", "ttl_exceeds_limit"));
    }
  }
}

function assertTimeWindow(now, responseDueAt, resultValidUntil) {
  const requestTtl = Date.parse(responseDueAt) - Date.parse(now);
  const resultTtl = Date.parse(resultValidUntil) - Date.parse(now);
  if (requestTtl <= 0 || requestTtl > JOINT_CURATION_REQUEST_TTL_MINUTES * 60_000) {
    throw new TypeError(`responseDueAt 必须在请求后 ${JOINT_CURATION_REQUEST_TTL_MINUTES} 分钟内`);
  }
  if (resultTtl <= 0 || resultTtl > JOINT_CURATION_RESULT_TTL_MINUTES * 60_000) {
    throw new TypeError(`resultValidUntil 必须在请求后 ${JOINT_CURATION_RESULT_TTL_MINUTES} 分钟内`);
  }
}

function sameEvidenceReference(left, right) {
  return left?.ref_id === right?.ref_id
    && left?.kind === right?.kind
    && left?.source_version === right?.source_version
    && left?.observed_at === right?.observed_at
    && Object.keys(left ?? {}).length === Object.keys(right ?? {}).length;
}

function safeIdentifier(value, field) {
  const text = cleanText(value);
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(text)) {
    throw new TypeError(`${field} 只能包含字母、数字、点、下划线和连字符`);
  }
  return text;
}

function prefixSchemaError(finding, prefix) {
  const suffix = finding.path === "$" ? "" : finding.path.slice(1);
  return { ...finding, path: `${prefix}${suffix}` };
}

function uniqueStrings(value) {
  return [...new Set((Array.isArray(value) ? value : []).map(cleanText).filter(Boolean))];
}

function finiteNonNegative(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new TypeError("延迟和成本必须是非负数字");
  return round(number);
}

function cleanText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function isCanonicalIso(value) {
  if (typeof value !== "string") return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间必须是有效日期");
  return date.toISOString();
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function clamp01(value) {
  return Math.min(1, Math.max(0, Number(value) || 0));
}

function ratio(value, total) {
  return total > 0 ? round(value / total) : null;
}

function round(value) {
  return Math.round((Number(value) || 0) * 10_000) / 10_000;
}

function error(path, code, detail = null) {
  return { path, code, ...(detail === null ? {} : { detail }) };
}

function uniqueErrors(errors) {
  const seen = new Set();
  return errors.filter((item) => {
    const signature = `${item.path}|${item.code}|${String(item.detail ?? "")}`;
    if (seen.has(signature)) return false;
    seen.add(signature);
    return true;
  });
}
