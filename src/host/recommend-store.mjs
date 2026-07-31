import { VideoAvailabilityChecker, VIDEO_AVAILABILITY_STATUS } from "../data-collection/video-availability.mjs";
import {
  FINAL_SELECTION_SCHEMA,
  assertSafeHermesPayload,
  validateFinalSelection
} from "../hermes-contracts/index.mjs";
import {
  ELIGIBILITY_MODES,
  evaluateEligibility
} from "../recommendation-core/eligibility.mjs";
import { validateVideoItem } from "../recommendation-core/schema.mjs";
import { checksumValue, stableStringify } from "./state-store.mjs";
import { hostError } from "./errors.mjs";

export const HOST_CANDIDATE_SNAPSHOT_SCHEMA_VERSION = "host-candidate-snapshot.v1";
export const HOST_RECOMMEND_RESOLUTION_SCHEMA_VERSION = "host-recommend-resolution.v1";
export const HOST_RECOMMEND_ATTEMPTS_SCHEMA_VERSION = "host-recommend-attempts.v1";
export const HOST_RECOMMEND_PENDING_SCHEMA_VERSION = "host-recommend-pending.v1";
export const HOST_FINAL_SELECTION_PROMPT_VERSION = "task-022c-final-curator-v1";
export const HOST_CANDIDATE_LIMIT = 100;
export const HOST_RECOMMEND_MAX_ATTEMPTS = 2;

const REQUEST_TTL_MS = 30 * 60_000;

export class HostRecommendStore {
  constructor(dependencies, options = {}) {
    this.stateStore = dependencies.stateStore;
    this.profileStore = dependencies.profileStore;
    this.sceneStore = dependencies.sceneStore;
    this.contentStore = dependencies.contentStore;
    this.settingsStore = dependencies.settingsStore;
    this.feedbackLedger = dependencies.feedbackLedger;
    this.clock = options.clock ?? (() => new Date());
    this.availabilityChecker = options.availabilityChecker ?? new VideoAvailabilityChecker(options);
    this.hooks = options.recommendHooks ?? {};
  }

  async prepare(input = {}) {
    const normalized = normalizePrepare(input, this.clock);
    return this.stateStore.withLock(`recommend_prepare_${normalized.request_id}`, async () => {
      const directory = `selections/${normalized.request_id}`;
      await this.stateStore.ensureDirectory(directory);
      const snapshotPath = `${directory}/candidate-snapshot.json`;
      const existing = (await this.stateStore.readRecord(snapshotPath, {
        allowMissing: true,
        recover: false
      })).value;
      if (existing) {
        const snapshot = validateSnapshot(existing);
        if (snapshot.input_hash !== normalized.input_hash) {
          throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一推荐请求 ID 对应了不同准备输入");
        }
        return { request: structuredClone(snapshot.hermes_request), replayed: true };
      }

      const profile = await this.profileStore.getActiveRecord(normalized.profile_id);
      const scene = await this.#readScene(normalized.scene_source, normalized.profile_id);
      const content = await this.contentStore.getActiveRecord();
      const hardEligibilityContext = await this.settingsStore.buildHardEligibilityContext(
        normalized.profile_id
      );
      const feedbackState = await this.feedbackLedger.readState(normalized.profile_id);
      const eligibleItems = [];
      for (const video of content.items) {
        const errors = validateVideoItem(video);
        if (errors.length > 0) {
          throw hostError("HOST_CONTENT_VALIDATION_FAILED", "active 内容池包含不合法视频");
        }
        const eligibility = evaluateEligibility(
          video,
          scene.scene_card,
          { profile_id: normalized.profile_id, avoidance: { blocked_creators: [] } },
          feedbackState,
          {
            eligibilityMode: ELIGIBILITY_MODES.REALTIME_HARD,
            hardEligibilityContext
          }
        );
        if (eligibility.eligible) eligibleItems.push(structuredClone(video));
      }

      const publicCandidates = eligibleItems.map(toPublicCandidate);
      const sentCandidates = publicCandidates.slice(0, HOST_CANDIDATE_LIMIT);
      const snapshotHash = checksumValue(sentCandidates);
      const createdAt = normalized.created_at;
      const expiresAt = new Date(Math.min(
        Date.parse(createdAt) + REQUEST_TTL_MS,
        scene.expires_at ? Date.parse(scene.expires_at) : Number.POSITIVE_INFINITY
      )).toISOString();
      if (Date.parse(expiresAt) <= Date.parse(createdAt)) {
        throw hostError("HOST_REQUEST_EXPIRED", "场景在推荐准备时已经过期");
      }
      const evidenceRefs = buildEvidenceRefs({
        requestId: normalized.request_id,
        profile,
        scene,
        content,
        observedAt: createdAt
      });
      const hermesRequest = {
        schema_version: "host-recommend-prepare.v1",
        request_id: normalized.request_id,
        role: "final_curator",
        prompt_version: HOST_FINAL_SELECTION_PROMPT_VERSION,
        created_at: createdAt,
        expires_at: expiresAt,
        candidate_snapshot_hash: snapshotHash,
        candidate_snapshot: {
          eligible_total: publicCandidates.length,
          sent_count: sentCandidates.length,
          truncated: publicCandidates.length > sentCandidates.length,
          view_hash: snapshotHash
        },
        evidence_refs: evidenceRefs,
        hermes_input: {
          profile: naturalProfile(profile.profile),
          scene_card: structuredClone(scene.scene_card),
          current_request: normalized.current_request,
          candidates: sentCandidates
        },
        output_schema: FINAL_SELECTION_SCHEMA,
        instructions: [
          "只可从 candidates 中选择 1 至 3 条，默认选择 1 条；没有合适内容时返回 no_selection。",
          "结合自然语言画像、Scene Card、本轮要求和公开视频证据做语义终选。",
          "不得改写 request_id、candidate_snapshot_hash 或 evidence_refs。"
        ]
      };
      try {
        assertSafeHermesPayload(hermesRequest);
      } catch (error) {
        throw hostError("HOST_RECOMMEND_PAYLOAD_UNSAFE", "推荐输入未通过隐私边界", { cause: error });
      }
      const snapshot = {
        schema_version: HOST_CANDIDATE_SNAPSHOT_SCHEMA_VERSION,
        request_id: normalized.request_id,
        profile_id: normalized.profile_id,
        idempotency_key: normalized.idempotency_key,
        input_hash: normalized.input_hash,
        created_at: createdAt,
        expires_at: expiresAt,
        bindings: {
          profile_version: profile.version,
          content_version: content.version,
          scene_kind: scene.kind,
          scene_source_id: scene.source_id,
          scene_version: scene.version
        },
        scene_card: structuredClone(scene.scene_card),
        eligible_items: eligibleItems,
        sent_candidate_ids: sentCandidates.map((item) => item.video_id),
        snapshot_hash: snapshotHash,
        evidence_refs: evidenceRefs,
        hermes_request: hermesRequest
      };
      await this.stateStore.writeRecord(snapshotPath, snapshot, { preservePrevious: false });
      return { request: structuredClone(hermesRequest), replayed: false };
    });
  }

  async resolve(input = {}) {
    const requestId = safeIdentifier(input.request_id, "HOST_REQUEST_ID_INVALID", "推荐请求 ID 格式无效");
    const idempotencyKey = safeIdentifier(
      input.idempotency_key,
      "HOST_IDEMPOTENCY_KEY_INVALID",
      "推荐解析幂等键格式无效"
    );
    const finalSelection = input.final_selection;
    const inputHash = checksumValue({
      request_id: requestId,
      idempotency_key: idempotencyKey,
      final_selection: finalSelection ?? null
    });
    return this.stateStore.withLock(`recommend_resolve_${requestId}`, async () => {
      const directory = `selections/${requestId}`;
      const resolutionPath = `${directory}/recommend-resolution.json`;
      const existing = (await this.stateStore.readRecord(resolutionPath, {
        allowMissing: true,
        recover: false
      })).value;
      if (existing) {
        if (existing.idempotency_key !== idempotencyKey || existing.input_hash !== inputHash) {
          throw hostError("HOST_REQUEST_ALREADY_RESOLVED", "该推荐请求已经解析，不能更换终选输出");
        }
        return { ...structuredClone(existing.result), replayed: true };
      }
      const snapshot = validateSnapshot((await this.stateStore.readRecord(
        `${directory}/candidate-snapshot.json`,
        { recover: false }
      )).value);
      const attemptsPath = `${directory}/recommend-attempts.json`;
      const attempts = validateAttempts((await this.stateStore.readRecord(attemptsPath, {
        allowMissing: true,
        recover: false
      })).value, requestId);
      const replayedAttempt = attempts.attempts.find((item) => item.idempotency_key === idempotencyKey);
      if (replayedAttempt) {
        if (replayedAttempt.input_hash !== inputHash) {
          throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一推荐解析幂等键对应了不同输出");
        }
        return { ...structuredClone(replayedAttempt.response), replayed: true };
      }
      if (attempts.attempts.length >= HOST_RECOMMEND_MAX_ATTEMPTS) {
        return { ...structuredClone(attempts.attempts.at(-1).response), replayed: true };
      }
      const now = toIso(this.clock());
      const evidenceIds = snapshot.evidence_refs.map((item) => item.ref_id);
      const errors = !finalSelection || typeof finalSelection !== "object" || Array.isArray(finalSelection)
        ? [{ path: "final_selection", code: "invalid_type" }]
        : validateFinalSelection(finalSelection, {
            expectedRuntime: "hermes",
            expectedPromptVersion: HOST_FINAL_SELECTION_PROMPT_VERSION,
            expectedRequestId: requestId,
            allowedCandidateIds: snapshot.sent_candidate_ids,
            candidateSnapshotHash: snapshot.snapshot_hash,
            allowedEvidenceRefIds: evidenceIds,
            requiredEvidenceRefIds: evidenceIds
          });
      if (finalSelection && typeof finalSelection === "object" && !Array.isArray(finalSelection)) {
        errors.push(...evidenceReferenceMismatches(finalSelection.evidence_refs, snapshot.evidence_refs));
        if (errors.length === 0 && (Date.parse(finalSelection.generated_at) < Date.parse(snapshot.created_at)
          || Date.parse(finalSelection.generated_at) > Date.parse(now)
          || Date.parse(finalSelection.valid_until) > Date.parse(snapshot.expires_at)
          || Date.parse(now) > Date.parse(finalSelection.valid_until)
          || Date.parse(now) > Date.parse(snapshot.expires_at))) {
          errors.push({ path: "valid_until", code: "selection_expired" });
        }
      }
      if (errors.length > 0) {
        const attempt = attempts.attempts.length + 1;
        const response = attempt < HOST_RECOMMEND_MAX_ATTEMPTS
          ? {
              schema_version: "host-recommend-retry.v1",
              status: "retry_required",
              request_id: requestId,
              attempt,
              attempts_remaining: HOST_RECOMMEND_MAX_ATTEMPTS - attempt,
              validation_errors: errors.map(publicValidationError)
            }
          : {
              ...noSelectionResult(
                requestId,
                snapshot.snapshot_hash,
                "Hermes 终选连续两次未通过本地契约校验。",
                0
              ),
              attempt,
              attempts_remaining: 0
            };
        await this.stateStore.writeRecord(attemptsPath, {
          ...attempts,
          attempts: [...attempts.attempts, {
            attempt,
            idempotency_key: idempotencyKey,
            input_hash: inputHash,
            response
          }]
        }, { preservePrevious: attempts.attempts.length > 0 });
        return { ...structuredClone(response), replayed: false };
      }
      await this.assertCandidateSnapshotCurrent(snapshot);

      const pendingPath = `${directory}/recommend-pending.json`;
      let pending = (await this.stateStore.readRecord(pendingPath, {
        allowMissing: true,
        recover: false
      })).value;
      if (pending) {
        pending = validatePending(pending, requestId);
        if (pending.idempotency_key !== idempotencyKey || pending.input_hash !== inputHash) {
          throw hostError("HOST_REQUEST_ALREADY_RESOLVING", "该推荐请求已有不同的合法终选正在收口");
        }
      } else {
        pending = {
          schema_version: HOST_RECOMMEND_PENDING_SCHEMA_VERSION,
          request_id: requestId,
          idempotency_key: idempotencyKey,
          input_hash: inputHash,
          resolved_at: now
        };
        await this.stateStore.writeRecord(pendingPath, pending, { preservePrevious: false });
      }
      const resolvedAt = pending.resolved_at;

      let result;
      if (finalSelection.decision === "no_selection" || snapshot.sent_candidate_ids.length === 0) {
        result = noSelectionResult(requestId, snapshot.snapshot_hash, finalSelection.decision_reason, 0);
      } else {
        result = await this.#resolveSelected(
          snapshot,
          finalSelection,
          resolvedAt,
          pending,
          pendingPath
        );
      }
      const resolution = {
        schema_version: HOST_RECOMMEND_RESOLUTION_SCHEMA_VERSION,
        request_id: requestId,
        resolved_at: resolvedAt,
        idempotency_key: idempotencyKey,
        input_hash: inputHash,
        result
      };
      await this.stateStore.writeRecord(resolutionPath, resolution, { preservePrevious: false });
      return { ...structuredClone(result), replayed: false };
    });
  }

  async getCandidateSnapshot(requestId) {
    const normalizedRequestId = safeIdentifier(
      requestId,
      "HOST_REQUEST_ID_INVALID",
      "推荐请求 ID 格式无效"
    );
    return structuredClone(validateSnapshot((await this.stateStore.readRecord(
      `selections/${normalizedRequestId}/candidate-snapshot.json`,
      { recover: false }
    )).value));
  }

  async assertCandidateSnapshotCurrent(snapshot) {
    const validated = validateSnapshot(snapshot);
    const profile = await this.profileStore.getActiveRecord(validated.profile_id);
    const content = await this.contentStore.getActiveRecord();
    const scene = await this.#readScene({
      kind: validated.bindings.scene_kind,
      source_id: validated.bindings.scene_source_id
    }, validated.profile_id);
    if (profile.version !== validated.bindings.profile_version
      || content.version !== validated.bindings.content_version
      || scene.version !== validated.bindings.scene_version) {
      throw hostError("HOST_SNAPSHOT_DRIFT", "画像、场景或内容池在终选前已经变化");
    }
    return true;
  }

  async #resolveSelected(snapshot, finalSelection, now, pending, pendingPath) {
    if (pending.result) {
      await this.#recordShown(snapshot, pending.result.selections, now);
      return structuredClone(pending.result);
    }
    const feedbackState = await this.feedbackLedger.readState(snapshot.profile_id);
    const hardEligibilityContext = await this.settingsStore.buildHardEligibilityContext(snapshot.profile_id);
    const byId = new Map(snapshot.eligible_items.map((item) => [item.video_id, item]));
    const deliverable = [];
    for (const selection of finalSelection.selections) {
      const video = byId.get(selection.video_id);
      if (!video) continue;
      const eligibility = evaluateEligibility(
        video,
        snapshot.scene_card,
        { profile_id: snapshot.profile_id, avoidance: { blocked_creators: [] } },
        feedbackState,
        {
          eligibilityMode: ELIGIBILITY_MODES.REALTIME_HARD,
          hardEligibilityContext
        }
      );
      if (!eligibility.eligible) continue;
      let availability;
      try {
        availability = await this.availabilityChecker.check(video.video_id);
      } catch {
        continue;
      }
      if (availability?.status !== VIDEO_AVAILABILITY_STATUS.AVAILABLE) continue;
      deliverable.push({ selection, video, availability });
    }

    if (deliverable.length === 0) {
      return noSelectionResult(
        snapshot.request_id,
        snapshot.snapshot_hash,
        "Hermes 已选内容在展示前复核中全部失效。",
        finalSelection.selections.length
      );
    }
    const result = {
      schema_version: "host-recommend-result.v1",
      status: "selected",
      request_id: snapshot.request_id,
      candidate_snapshot_hash: snapshot.snapshot_hash,
      selections: deliverable.map((item, index) => ({
        rank: index + 1,
        source_rank: item.selection.rank,
        video_id: item.video.video_id,
        reason: item.selection.reason,
        evidence_ref_ids: [...item.selection.evidence_ref_ids],
        candidate: toPublicCandidate(item.video),
        availability: structuredClone(item.availability)
      })),
      invalidated_selection_count: finalSelection.selections.length - deliverable.length,
      decision_reason: finalSelection.decision_reason
    };
    await this.stateStore.writeRecord(pendingPath, { ...pending, result });
    await this.#recordShown(snapshot, result.selections, now);
    return result;
  }

  async #recordShown(snapshot, selections, now) {
    for (const item of selections) {
      const feedback = await this.feedbackLedger.inspect();
      await this.feedbackLedger.record({
        event_id: `shown_${checksumValue({ request_id: snapshot.request_id, video_id: item.video_id }).slice(0, 32)}`,
        profile_id: snapshot.profile_id,
        video_id: item.video_id,
        action: "shown",
        scene_id: snapshot.scene_card.scene_id,
        base_version: feedback.version,
        occurred_at: now
      });
      await this.hooks.afterFeedback?.({
        request_id: snapshot.request_id,
        video_id: item.video_id
      });
    }
  }

  async #readScene(source, profileId) {
    if (source.kind === "temporary") {
      return this.sceneStore.getSelectionForRequest(source.source_id, profileId);
    }
    return this.sceneStore.getActivePresetRecord(source.source_id);
  }

}

function normalizePrepare(input, clock) {
  const requestId = safeIdentifier(input.request_id, "HOST_REQUEST_ID_INVALID", "推荐请求 ID 格式无效");
  const profileId = safeIdentifier(input.profile_id, "HOST_PROFILE_ID_INVALID", "画像 ID 格式无效");
  const idempotencyKey = safeIdentifier(
    input.idempotency_key,
    "HOST_IDEMPOTENCY_KEY_INVALID",
    "推荐准备幂等键格式无效"
  );
  const hasTemporary = input.scene_request_id !== undefined && input.scene_request_id !== null;
  const hasPreset = input.scene_id !== undefined && input.scene_id !== null;
  if (hasTemporary === hasPreset) {
    throw hostError("HOST_SCENE_SOURCE_INVALID", "推荐准备必须且只能提供 scene_request_id 或 scene_id");
  }
  const sceneSource = hasTemporary
    ? {
        kind: "temporary",
        source_id: safeIdentifier(input.scene_request_id, "HOST_REQUEST_ID_INVALID", "场景请求 ID 格式无效")
      }
    : {
        kind: "preset",
        source_id: safeSceneId(input.scene_id)
      };
  const currentRequest = input.current_request === undefined || input.current_request === null
    ? null
    : cleanText(input.current_request, 280, "本轮明确要求最长 280 字");
  const createdAt = toIso(input.now ?? clock());
  const canonical = {
    request_id: requestId,
    profile_id: profileId,
    idempotency_key: idempotencyKey,
    scene_source: sceneSource,
    current_request: currentRequest,
    created_at: createdAt
  };
  return { ...canonical, input_hash: checksumValue(canonical) };
}

function validateSnapshot(value) {
  if (value?.schema_version !== HOST_CANDIDATE_SNAPSHOT_SCHEMA_VERSION
    || !Array.isArray(value.eligible_items)
    || !Array.isArray(value.sent_candidate_ids)
    || value.sent_candidate_ids.length > HOST_CANDIDATE_LIMIT
    || typeof value.snapshot_hash !== "string"
    || !value.hermes_request
    || !value.bindings) {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "候选快照 Schema 不兼容");
  }
  const expectedIds = value.eligible_items
    .slice(0, HOST_CANDIDATE_LIMIT)
    .map((item) => item.video_id);
  if (stableStringify(expectedIds) !== stableStringify(value.sent_candidate_ids)
    || checksumValue(value.eligible_items.slice(0, HOST_CANDIDATE_LIMIT).map(toPublicCandidate)) !== value.snapshot_hash) {
    throw hostError("HOST_STATE_CHECKSUM_MISMATCH", "候选快照成员或视图哈希不一致");
  }
  return value;
}

function validateAttempts(value, requestId) {
  if (value === null) {
    return {
      schema_version: HOST_RECOMMEND_ATTEMPTS_SCHEMA_VERSION,
      request_id: requestId,
      attempts: []
    };
  }
  if (value?.schema_version !== HOST_RECOMMEND_ATTEMPTS_SCHEMA_VERSION
    || value.request_id !== requestId
    || !Array.isArray(value.attempts)
    || value.attempts.length > HOST_RECOMMEND_MAX_ATTEMPTS) {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "推荐尝试状态 Schema 不兼容");
  }
  return value;
}

function validatePending(value, requestId) {
  if (value?.schema_version !== HOST_RECOMMEND_PENDING_SCHEMA_VERSION
    || value.request_id !== requestId
    || typeof value.idempotency_key !== "string"
    || typeof value.input_hash !== "string"
    || typeof value.resolved_at !== "string"
    || (value.result !== undefined && value.result?.request_id !== requestId)) {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "推荐收口状态 Schema 不兼容");
  }
  return value;
}

function publicValidationError(value) {
  return {
    path: typeof value?.path === "string" ? value.path : "final_selection",
    code: /^[a-z0-9_]{1,80}$/i.test(String(value?.code ?? ""))
      ? String(value.code)
      : "invalid_output"
  };
}

export function toPublicCandidate(video) {
  const candidate = {
    video_id: video.video_id,
    title: video.title,
    up_name: video.up_name,
    url: video.url,
    ...(video.cover_url ? { cover_url: video.cover_url } : {}),
    duration_seconds: video.duration_seconds,
    ...(video.published_at ? { published_at: video.published_at } : {}),
    ...(video.summary ? { summary: video.summary } : {}),
    ...(video.description ? { description: video.description } : {}),
    quality_score: video.quality_score,
    ...(video.basic_stats ? { basic_stats: structuredClone(video.basic_stats) } : {}),
    public_tags: {
      topics: [...(video.ai_tags?.topics ?? [])],
      content_types: [...(video.ai_tags?.content_types ?? [])],
      creator_styles: [...(video.ai_tags?.creator_styles ?? [])],
      information_density: video.ai_tags?.information_density,
      listenability: video.ai_tags?.listenability,
      visual_dependency: video.ai_tags?.visual_dependency,
      emotional_intensity: video.ai_tags?.emotional_intensity,
      pace: video.ai_tags?.pace ?? null
    }
  };
  return JSON.parse(JSON.stringify(candidate));
}

function naturalProfile(profile) {
  return {
    schema_version: profile.schema_version,
    summary: profile.summary,
    stable_interests: structuredClone(profile.stable_interests ?? []),
    recent_interests: structuredClone(profile.recent_interests ?? []),
    content_preferences: structuredClone(profile.content_preferences ?? {}),
    creator_and_series_affinity: structuredClone(profile.creator_and_series_affinity ?? []),
    exploration: structuredClone(profile.exploration ?? []),
    avoidance: structuredClone(profile.avoidance ?? []),
    uncertainties: structuredClone(profile.uncertainties ?? []),
    manual_corrections: structuredClone(profile.manual_corrections ?? [])
  };
}

function buildEvidenceRefs({ requestId, profile, scene, content, observedAt }) {
  return [
    {
      ref_id: `candidate_snapshot:${requestId}`,
      kind: "candidate_snapshot",
      source_version: `${HOST_CANDIDATE_SNAPSHOT_SCHEMA_VERSION}@${content.version}`,
      observed_at: observedAt
    },
    {
      ref_id: `profile_summary:${profile.profile_id}`,
      kind: "profile_summary",
      source_version: `minimal-profile.v1@${profile.version}`,
      observed_at: observedAt
    },
    {
      ref_id: scene.kind === "temporary"
        ? `scene_request:${scene.source_id}`
        : `scene:${scene.source_id}`,
      kind: scene.kind === "temporary" ? "user_request" : "scene_template",
      source_version: String(scene.version),
      observed_at: observedAt
    }
  ];
}

function evidenceReferenceMismatches(actual = [], expected = []) {
  const byId = new Map(expected.map((item) => [item.ref_id, item]));
  const errors = [];
  for (const item of actual) {
    const reference = byId.get(item?.ref_id);
    if (reference && stableStringify(reference) !== stableStringify(item)) {
      errors.push({ path: "evidence_refs", code: "evidence_ref_mismatch" });
    }
  }
  return errors;
}

function noSelectionResult(requestId, snapshotHash, reason, invalidatedCount) {
  return {
    schema_version: "host-recommend-result.v1",
    status: "no_selection",
    request_id: requestId,
    candidate_snapshot_hash: snapshotHash,
    selections: [],
    invalidated_selection_count: invalidatedCount,
    decision_reason: reason
  };
}

function safeIdentifier(value, code, message) {
  const text = String(value ?? "").trim();
  if (!/^[0-9A-Za-z._-]{1,120}$/.test(text)) throw hostError(code, message);
  return text;
}

function safeSceneId(value) {
  const text = String(value ?? "").trim();
  if (!/^scene_[0-9A-Za-z._-]{1,100}$/.test(text)) {
    throw hostError("HOST_SCENE_ID_INVALID", "场景 ID 格式无效");
  }
  return text;
}

function cleanText(value, maximum, message) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > maximum) throw hostError("HOST_RECOMMEND_INPUT_INVALID", message);
  return text;
}

function toIso(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw hostError("HOST_TIME_INVALID", "时间格式无效");
  return date.toISOString();
}
