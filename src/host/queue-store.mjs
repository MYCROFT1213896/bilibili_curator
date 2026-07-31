import { VideoAvailabilityChecker, VIDEO_AVAILABILITY_STATUS } from "../data-collection/video-availability.mjs";
import {
  EVIDENCE_REFERENCE_SCHEMA,
  FIELD_CONFIDENCE_SCHEMA,
  assertSafeHermesPayload,
  validateContractStructure
} from "../hermes-contracts/index.mjs";
import {
  ELIGIBILITY_MODES,
  evaluateEligibility
} from "../recommendation-core/eligibility.mjs";
import { checksumValue, stableStringify } from "./state-store.mjs";
import { hostError } from "./errors.mjs";
import { toPublicCandidate } from "./recommend-store.mjs";

export const HOST_QUEUE_SELECTION_SCHEMA_VERSION = "1.0";
export const HOST_QUEUE_PROMPT_VERSION = "task-022d-queue-curator-v1";
export const HOST_QUEUE_PREPARE_SCHEMA_VERSION = "host-queue-prepare.v1";
export const HOST_QUEUE_DRAFT_SCHEMA_VERSION = "host-queue-draft.v1";
export const HOST_QUEUE_GENERATION_SCHEMA_VERSION = "host-queue-generation.v1";
export const HOST_QUEUE_ACTIVE_SCHEMA_VERSION = "host-queue-active.v1";
export const HOST_QUEUE_CLAIM_SCHEMA_VERSION = "host-queue-claim.v1";
export const HOST_QUEUE_CLAIM_JOURNAL_SCHEMA_VERSION = "host-queue-claim-journal.v1";
export const HOST_QUEUE_TOMBSTONE_SCHEMA_VERSION = "host-queue-tombstone.v1";
export const HOST_QUEUE_DEFAULT_DEPTH = 5;
export const HOST_QUEUE_MIN_DEPTH = 3;
export const HOST_QUEUE_MAX_DEPTH = 10;

const QUEUE_TTL_MS = 24 * 60 * 60_000;
const MAX_QUEUE_TTL_MS = 48 * 60 * 60_000;
const MAX_RESOLVE_ATTEMPTS = 2;
const MAX_CLAIM_JOURNAL_ENTRIES = 5_000;

const QUEUE_ITEM_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    source_rank: { type: "integer", minimum: 1, maximum: HOST_QUEUE_MAX_DEPTH },
    video_id: { type: "string", minLength: 1, maxLength: 80 },
    reason: { type: "string", minLength: 1, maxLength: 280 },
    evidence_ref_ids: {
      type: "array",
      minItems: 1,
      maxItems: 20,
      uniqueItems: true,
      items: { type: "string", minLength: 1, maxLength: 160 }
    }
  },
  required: ["source_rank", "video_id", "reason", "evidence_ref_ids"]
});

export const QUEUE_SELECTION_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    schema_version: { type: "string", const: HOST_QUEUE_SELECTION_SCHEMA_VERSION },
    contract_type: { type: "string", const: "QueueSelection" },
    generated_by: {
      type: "object",
      additionalProperties: false,
      properties: {
        runtime: { type: "string", const: "hermes" },
        role: { type: "string", const: "final_curator" },
        prompt_version: { type: "string", const: HOST_QUEUE_PROMPT_VERSION }
      },
      required: ["runtime", "role", "prompt_version"]
    },
    evidence_refs: { type: "array", minItems: 1, maxItems: 50, items: EVIDENCE_REFERENCE_SCHEMA },
    field_confidence: { type: "array", minItems: 1, maxItems: 50, items: FIELD_CONFIDENCE_SCHEMA },
    generated_at: { type: "string", format: "date-time" },
    expires_at: { type: "string", format: "date-time" },
    fallback_reasons: {
      type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 160 }
    },
    review_reasons: {
      type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 160 }
    },
    selection_schema_version: { type: "string", const: HOST_QUEUE_SELECTION_SCHEMA_VERSION },
    request_id: { type: "string", minLength: 1, maxLength: 120 },
    scene_id: { type: "string", pattern: "^scene_[A-Za-z0-9._-]{1,100}$" },
    scene_version: { type: "integer", minimum: 1 },
    snapshot_hash: { type: "string", pattern: "^[a-f0-9]{64}$" },
    profile_version: { type: "integer", minimum: 1 },
    content_version: { type: "integer", minimum: 1 },
    decision: { type: "string", enum: ["ready", "empty"] },
    items: { type: "array", maxItems: HOST_QUEUE_MAX_DEPTH, items: QUEUE_ITEM_SCHEMA },
    decision_reason: { type: "string", minLength: 1, maxLength: 500 }
  },
  required: [
    "schema_version",
    "contract_type",
    "generated_by",
    "evidence_refs",
    "field_confidence",
    "generated_at",
    "expires_at",
    "fallback_reasons",
    "review_reasons",
    "selection_schema_version",
    "request_id",
    "scene_id",
    "scene_version",
    "snapshot_hash",
    "profile_version",
    "content_version",
    "decision",
    "items",
    "decision_reason"
  ]
});

export class HostQueueStore {
  constructor(dependencies, options = {}) {
    this.stateStore = dependencies.stateStore;
    this.profileStore = dependencies.profileStore;
    this.sceneStore = dependencies.sceneStore;
    this.contentStore = dependencies.contentStore;
    this.settingsStore = dependencies.settingsStore;
    this.feedbackLedger = dependencies.feedbackLedger;
    this.recommendStore = dependencies.recommendStore;
    this.clock = options.clock ?? (() => new Date());
    this.availabilityChecker = options.availabilityChecker ?? new VideoAvailabilityChecker(options);
    this.hooks = options.queueHooks ?? {};
  }

  async prepare(input = {}) {
    const normalized = normalizePrepare(input, this.clock);
    return this.stateStore.withLock(`queue_prepare_${normalized.request_id}`, async () => {
      const directory = `selections/${normalized.request_id}`;
      await this.stateStore.ensureDirectory(directory);
      const preparePath = `${directory}/queue-prepare.json`;
      const existing = (await this.stateStore.readRecord(preparePath, {
        allowMissing: true,
        recover: false
      })).value;
      if (existing) {
        const prepared = validatePrepareRecord(existing);
        if (prepared.input_hash !== normalized.input_hash) {
          throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一队列请求 ID 对应了不同准备输入");
        }
        return publicPreparedResult(prepared, true);
      }

      const preset = await this.sceneStore.getActivePresetRecord(normalized.scene_id);
      const recommendation = await this.recommendStore.prepare({
        request_id: normalized.request_id,
        profile_id: normalized.profile_id,
        scene_id: normalized.scene_id,
        idempotency_key: normalized.idempotency_key,
        now: normalized.created_at
      });
      const snapshot = await this.recommendStore.getCandidateSnapshot(normalized.request_id);
      const baseRequest = recommendation.request;
      const queueRequest = {
        schema_version: "host-queue-hermes-request.v1",
        request_id: normalized.request_id,
        role: "final_curator",
        prompt_version: HOST_QUEUE_PROMPT_VERSION,
        created_at: normalized.created_at,
        response_expires_at: snapshot.expires_at,
        queue_valid_until: normalized.queue_valid_until,
        queue_depth: normalized.queue_depth,
        scene_id: normalized.scene_id,
        scene_version: preset.version,
        profile_version: snapshot.bindings.profile_version,
        content_version: snapshot.bindings.content_version,
        snapshot_hash: snapshot.snapshot_hash,
        candidate_snapshot: structuredClone(baseRequest.candidate_snapshot),
        evidence_refs: structuredClone(snapshot.evidence_refs),
        hermes_input: {
          profile: structuredClone(baseRequest.hermes_input.profile),
          scene_card: structuredClone(baseRequest.hermes_input.scene_card),
          candidates: structuredClone(baseRequest.hermes_input.candidates),
          queue_depth: normalized.queue_depth
        },
        output_schema: QUEUE_SELECTION_SCHEMA,
        instructions: [
          `按语义适配生成最多 ${normalized.queue_depth} 条有序队列，不得重复视频。`,
          "只可使用 candidates 中的 ID；无法形成合法队列时返回 empty。",
          "source_rank 必须从 1 连续编号，不得改写请求、版本、快照哈希或证据。"
        ]
      };
      try {
        assertSafeHermesPayload(queueRequest);
      } catch (error) {
        throw hostError("HOST_QUEUE_PAYLOAD_UNSAFE", "队列输入未通过隐私边界", { cause: error });
      }
      const prepared = {
        schema_version: HOST_QUEUE_PREPARE_SCHEMA_VERSION,
        request_id: normalized.request_id,
        profile_id: normalized.profile_id,
        scene_id: normalized.scene_id,
        scene_version: preset.version,
        queue_depth: normalized.queue_depth,
        created_at: normalized.created_at,
        response_expires_at: snapshot.expires_at,
        queue_valid_until: normalized.queue_valid_until,
        idempotency_key: normalized.idempotency_key,
        input_hash: normalized.input_hash,
        snapshot_hash: snapshot.snapshot_hash,
        bindings: structuredClone(snapshot.bindings),
        evidence_refs: structuredClone(snapshot.evidence_refs),
        queue_request: queueRequest,
        deterministic_empty: snapshot.sent_candidate_ids.length === 0
      };
      await this.stateStore.writeRecord(preparePath, prepared, { preservePrevious: false });
      if (prepared.deterministic_empty) {
        const draft = buildDraft(prepared, snapshot, null, "deterministic_empty");
        await this.stateStore.writeRecord(queueDraftPath(normalized.request_id), draft, {
          preservePrevious: false
        });
        await this.stateStore.writeRecord(`${directory}/queue-attempts.json`, {
          schema_version: "host-queue-attempts.v1",
          attempts: [],
          finalized: true,
          result: draftSummary(draft)
        }, { preservePrevious: false });
      }
      return publicPreparedResult(prepared, false);
    });
  }

  async resolve(input = {}) {
    const requestId = safeIdentifier(input.request_id, "HOST_REQUEST_ID_INVALID", "队列请求 ID 格式无效");
    const idempotencyKey = safeIdentifier(
      input.idempotency_key,
      "HOST_IDEMPOTENCY_KEY_INVALID",
      "队列解析幂等键格式无效"
    );
    const proposal = input.queue_selection;
    const inputHash = checksumValue({
      request_id: requestId,
      idempotency_key: idempotencyKey,
      queue_selection: proposal
    });
    return this.stateStore.withLock(`queue_resolve_${requestId}`, async () => {
      const directory = `selections/${requestId}`;
      const prepared = validatePrepareRecord((await this.stateStore.readRecord(
        `${directory}/queue-prepare.json`,
        { recover: false }
      )).value);
      if (prepared.deterministic_empty) {
        throw hostError("HOST_QUEUE_ALREADY_RESOLVED", "空候选队列已经确定性解析，无需 Hermes 输出");
      }
      const attemptsPath = `${directory}/queue-attempts.json`;
      const ledger = (await this.stateStore.readRecord(attemptsPath, {
        allowMissing: true,
        recover: false
      })).value ?? { schema_version: "host-queue-attempts.v1", attempts: [], finalized: false };
      const replay = ledger.attempts.find((item) => item.idempotency_key === idempotencyKey);
      if (replay) {
        if (replay.input_hash !== inputHash) {
          throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一队列解析幂等键对应了不同输出");
        }
        return { ...structuredClone(replay.result), replayed: true };
      }
      if (ledger.finalized || ledger.attempts.length >= MAX_RESOLVE_ATTEMPTS) {
        throw hostError("HOST_QUEUE_RESOLVE_FINALIZED", "队列解析尝试已经结束");
      }
      const snapshot = await this.recommendStore.getCandidateSnapshot(requestId);
      const now = toIso(this.clock());
      if (Date.parse(now) > Date.parse(prepared.response_expires_at)) {
        throw hostError("HOST_REQUEST_EXPIRED", "队列终选响应窗口已经过期");
      }
      const errors = validateQueueSelection(proposal, prepared, snapshot, now);
      const attemptNumber = ledger.attempts.length + 1;
      let result;
      let finalized = false;
      if (errors.length === 0) {
        await this.recommendStore.assertCandidateSnapshotCurrent(snapshot);
        const draft = buildDraft(prepared, snapshot, proposal, "hermes");
        await this.stateStore.writeRecord(queueDraftPath(requestId), draft, {
          preservePrevious: false
        });
        result = {
          status: "resolved",
          request_id: requestId,
          queue_status: draft.status,
          item_count: draft.items.length,
          attempt: attemptNumber,
          attempts_remaining: MAX_RESOLVE_ATTEMPTS - attemptNumber
        };
        finalized = true;
      } else {
        finalized = attemptNumber >= MAX_RESOLVE_ATTEMPTS;
        result = {
          status: finalized ? "failed" : "retry_required",
          request_id: requestId,
          attempt: attemptNumber,
          attempts_remaining: MAX_RESOLVE_ATTEMPTS - attemptNumber,
          validation_errors: errors.slice(0, 20)
        };
      }
      const nextLedger = {
        schema_version: "host-queue-attempts.v1",
        attempts: [...ledger.attempts, {
          idempotency_key: idempotencyKey,
          input_hash: inputHash,
          result
        }],
        finalized,
        ...(finalized ? { result } : {})
      };
      await this.stateStore.writeRecord(attemptsPath, nextLedger);
      return { ...structuredClone(result), replayed: false };
    });
  }

  async publish(input = {}) {
    const normalized = normalizePublish(input, this.clock);
    return this.stateStore.withLock("queue_publish", async () => {
      const currentPointer = await this.#readActivePointer();
      const replay = await this.#findGenerationByIdempotency(normalized.idempotency_key);
      if (replay) {
        if (replay.request_hash !== normalized.request_hash) {
          throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一队列发布幂等键对应了不同输入");
        }
        if (currentPointer?.generation_id !== replay.generation_id
          && (currentPointer?.version ?? 0) === replay.version - 1) {
          await this.stateStore.writeRecord("queues/active.json", activePointerFor(replay));
        }
        return { ...generationSummary(replay), replayed: true };
      }
      const currentVersion = currentPointer?.version ?? 0;
      if (normalized.base_version !== currentVersion) {
        throw hostError("HOST_STATE_VERSION_CONFLICT", "队列 active generation 基础版本已经变化", {
          details: {
            expected_base_version: currentVersion,
            actual_base_version: normalized.base_version
          }
        });
      }
      const activeScenes = (await this.sceneStore.list()).scenes.filter((item) => item.active);
      const expectedSceneIds = activeScenes.map((item) => item.scene_id).sort();
      const drafts = [];
      for (const requestId of normalized.selection_request_ids) {
        drafts.push(validateDraft((await this.stateStore.readRecord(
          queueDraftPath(requestId),
          { recover: false }
        )).value));
      }
      const draftSceneIds = drafts.map((item) => item.scene_id).sort();
      if (stableStringify(expectedSceneIds) !== stableStringify(draftSceneIds)) {
        throw hostError("HOST_QUEUE_SCENE_COVERAGE_MISMATCH", "发布队列没有精确覆盖全部 active preset");
      }
      const profile = await this.profileStore.getActiveRecord(normalized.profile_id);
      const content = await this.contentStore.getActiveRecord();
      for (const draft of drafts) {
        const scene = await this.sceneStore.getActivePresetRecord(draft.scene_id);
        if (draft.profile_id !== normalized.profile_id
          || draft.bindings.profile_version !== profile.version
          || draft.bindings.content_version !== content.version
          || draft.scene_version !== scene.version) {
          throw hostError("HOST_SNAPSHOT_DRIFT", "队列草稿绑定在发布前已经漂移");
        }
      }
      const createdAt = normalized.created_at;
      const validUntil = drafts.length > 0
        ? drafts.map((item) => item.queue_valid_until).sort()[0]
        : normalized.valid_until;
      const publishedAt = toIso(this.clock());
      if (!validUntil
        || Date.parse(validUntil) <= Date.parse(createdAt)
        || Date.parse(validUntil) <= Date.parse(publishedAt)
        || Date.parse(validUntil) - Date.parse(publishedAt) > MAX_QUEUE_TTL_MS) {
        throw hostError("HOST_QUEUE_EXPIRY_INVALID", "队列 generation 缺少合法硬有效期");
      }
      const generation = {
        schema_version: HOST_QUEUE_GENERATION_SCHEMA_VERSION,
        generation_id: normalized.generation_id,
        version: currentVersion + 1,
        profile_id: normalized.profile_id,
        created_at: createdAt,
        valid_until: validUntil,
        published_at: publishedAt,
        status: drafts.some((item) => item.status === "ready") ? "ready" : "empty",
        idempotency_key: normalized.idempotency_key,
        request_hash: normalized.request_hash,
        bindings: {
          profile_version: profile.version,
          content_version: content.version
        },
        scene_queues: drafts.map((draft) => ({
          request_id: draft.request_id,
          scene_id: draft.scene_id,
          scene_version: draft.scene_version,
          status: draft.status,
          source: draft.source,
          snapshot_hash: draft.snapshot_hash,
          scene_card: structuredClone(draft.scene_card),
          items: structuredClone(draft.items)
        }))
      };
      const generationPath = `queues/generations/${normalized.generation_id}.json`;
      try {
        await this.stateStore.writeImmutableRecord(generationPath, generation);
      } catch (error) {
        if (error.code !== "HOST_STATE_VERSION_EXISTS") throw error;
        const existing = validateGeneration((await this.stateStore.readRecord(
          generationPath,
          { recover: false }
        )).value);
        if (existing.request_hash !== generation.request_hash) throw error;
      }
      await this.stateStore.writeRecord("queues/active.json", activePointerFor(generation));
      return { ...generationSummary(generation), replayed: false };
    });
  }

  async claim(input = {}) {
    const normalized = normalizeClaim(input);
    if (normalized.explicit_request) {
      return {
        status: "bypass_required",
        claim_id: normalized.claim_id,
        fallback_action: "realtime_recommend",
        reason_code: "EXPLICIT_REQUEST_BYPASSES_QUEUE",
        replayed: false
      };
    }
    return this.stateStore.withLock("queue_claim", async () => {
      const receiptPath = `queues/claims/${normalized.claim_id}.json`;
      let receipt = (await this.stateStore.readRecord(receiptPath, {
        allowMissing: true,
        recover: false
      })).value;
      if (receipt) {
        receipt = validateClaimReceipt(receipt);
        if (receipt.input_hash !== normalized.input_hash) {
          throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一 claim ID 对应了不同领取输入");
        }
        if (receipt.status === "completed") {
          return { ...structuredClone(receipt.result), replayed: true };
        }
      }
      const now = toIso(this.clock());
      let generation;
      if (receipt?.status === "pending" && receipt.generation_id) {
        generation = await this.#readGeneration(receipt.generation_id);
      } else {
        const pointer = await this.#readActivePointer();
        if (!pointer) {
          return this.#completeClaim(receiptPath, normalized, noQueueResult(
            normalized.claim_id,
            "NO_ACTIVE_QUEUE",
            true
          ), receipt, now);
        }
        generation = await this.#readGeneration(pointer.generation_id);
        if (generation.version !== pointer.version) {
          throw hostError("HOST_QUEUE_BINDING_MISMATCH", "active pointer 与 generation 绑定不一致");
        }
      }
      if (generation.profile_id !== normalized.profile_id) {
        throw hostError("HOST_QUEUE_BINDING_MISMATCH", "active pointer 与 generation 或画像绑定不一致");
      }
      if (Date.parse(now) > Date.parse(generation.valid_until)) {
        return this.#completeClaim(receiptPath, normalized, noQueueResult(
          normalized.claim_id,
          "QUEUE_EXPIRED",
          true
        ), receipt, now);
      }
      const currentProfile = await this.profileStore.getActiveRecord(normalized.profile_id);
      if (currentProfile.version !== generation.bindings.profile_version) {
        return this.#completeClaim(receiptPath, normalized, noQueueResult(
          normalized.claim_id,
          "PROFILE_VERSION_DRIFT",
          true,
          generation.generation_id,
          normalized.scene_id
        ), receipt, now);
      }
      const currentContent = await this.contentStore.getActiveRecord();
      const currentVideos = new Map(currentContent.items.map((item) => [item.video_id, item]));
      const sceneQueue = generation.scene_queues.find((item) => item.scene_id === normalized.scene_id);
      if (!sceneQueue) {
        return this.#completeClaim(receiptPath, normalized, noQueueResult(
          normalized.claim_id,
          "SCENE_QUEUE_UNAVAILABLE",
          true
        ), receipt, now);
      }
      let currentScene;
      try {
        currentScene = await this.sceneStore.getActivePresetRecord(normalized.scene_id);
      } catch (error) {
        if (error.code !== "HOST_SCENE_UNAVAILABLE") throw error;
        return this.#completeClaim(receiptPath, normalized, noQueueResult(
          normalized.claim_id,
          "SCENE_NO_LONGER_ACTIVE",
          true
        ), receipt, now);
      }
      if (currentScene.version !== sceneQueue.scene_version) {
        return this.#completeClaim(receiptPath, normalized, noQueueResult(
          normalized.claim_id,
          "SCENE_VERSION_DRIFT",
          true,
          generation.generation_id,
          normalized.scene_id
        ), receipt, now);
      }
      if (sceneQueue.status === "empty") {
        if (currentContent.version !== generation.bindings.content_version) {
          return this.#completeClaim(receiptPath, normalized, noQueueResult(
            normalized.claim_id,
            "CONTENT_VERSION_DRIFT",
            true,
            generation.generation_id,
            normalized.scene_id
          ), receipt, now);
        }
        return this.#completeClaim(receiptPath, normalized, {
          schema_version: "host-queue-claim-result.v1",
          status: "no_selection",
          claim_id: normalized.claim_id,
          generation_id: generation.generation_id,
          scene_id: normalized.scene_id,
          recommendation: null,
          reason_code: "QUEUE_GENERATED_EMPTY",
          retryable: false,
          fallback_action: null
        }, receipt, now);
      }
      const journal = await this.#readClaimJournal();
      const claimedIds = new Set(journal.entries
        .filter((item) => item.generation_id === generation.generation_id
          && item.scene_id === normalized.scene_id)
        .map((item) => item.video_id));
      receipt ??= pendingClaimReceipt(normalized, generation, now);
      let transientFailure = false;
      while (true) {
        let item = receipt.pending_item;
        if (!item) {
          item = await this.#nextQueueItem(
            generation,
            sceneQueue,
            claimedIds,
            new Set(receipt.attempted_video_ids)
          );
          if (!item) {
            const result = noQueueResult(
              normalized.claim_id,
              transientFailure ? "QUEUE_AVAILABILITY_UNVERIFIED" : "QUEUE_EXHAUSTED",
              true,
              generation.generation_id,
              normalized.scene_id,
              transientFailure
            );
            return this.#completeClaim(receiptPath, normalized, result, receipt, now);
          }
        }
        const shownEventId = queueShownEventId(
          normalized.claim_id,
          generation.generation_id,
          item.video.video_id
        );
        const feedbackState = await this.feedbackLedger.readState(normalized.profile_id);
        if (receipt.pending_item
          && feedbackState.applied_harness_event_ids.includes(shownEventId)) {
          return this.#finalizeSelectedClaim({
            receiptPath,
            normalized,
            generation,
            journal,
            receipt,
            item,
            availability: item.availability ?? {
              status: VIDEO_AVAILABILITY_STATUS.AVAILABLE,
              code: "VERIFIED_BEFORE_INTERRUPTION"
            },
            shownEventId,
            now
          });
        }
        const currentVideo = currentVideos.get(item.video.video_id);
        if (!currentVideo) {
          await this.#writeTombstone(
            generation,
            normalized.scene_id,
            item.video.video_id,
            "CONTENT_ITEM_REMOVED",
            now
          );
          receipt = await this.#advancePendingReceipt(receiptPath, receipt, item.video.video_id, null);
          continue;
        }
        let deliveryItem = { ...item, video: structuredClone(currentVideo) };
        const stateForEligibility = structuredClone(feedbackState);
        const hardEligibilityContext = await this.settingsStore.buildHardEligibilityContext(normalized.profile_id);
        const eligibility = evaluateEligibility(
          deliveryItem.video,
          currentScene.scene_card,
          { profile_id: normalized.profile_id, avoidance: { blocked_creators: [] } },
          stateForEligibility,
          {
            eligibilityMode: ELIGIBILITY_MODES.REALTIME_HARD,
            hardEligibilityContext
          }
        );
        if (!eligibility.eligible) {
          await this.#writeTombstone(
            generation,
            normalized.scene_id,
            deliveryItem.video.video_id,
            eligibility.code,
            now
          );
          receipt = await this.#advancePendingReceipt(receiptPath, receipt, deliveryItem.video.video_id, null);
          continue;
        }
        let availability;
        try {
          availability = await this.availabilityChecker.check(deliveryItem.video.video_id);
        } catch {
          availability = { status: VIDEO_AVAILABILITY_STATUS.UNKNOWN, code: "AVAILABILITY_CHECK_FAILED" };
        }
        if (availability?.status === VIDEO_AVAILABILITY_STATUS.UNAVAILABLE) {
          await this.#writeTombstone(
            generation,
            normalized.scene_id,
            deliveryItem.video.video_id,
            availability.code ?? "BILIBILI_UNAVAILABLE",
            now
          );
          receipt = await this.#advancePendingReceipt(receiptPath, receipt, deliveryItem.video.video_id, null);
          continue;
        }
        if (availability?.status !== VIDEO_AVAILABILITY_STATUS.AVAILABLE) {
          transientFailure = true;
          receipt = await this.#advancePendingReceipt(receiptPath, receipt, deliveryItem.video.video_id, null);
          continue;
        }
        if (!receipt.pending_item) {
          deliveryItem = { ...deliveryItem, availability: structuredClone(availability) };
          receipt = await this.#advancePendingReceipt(receiptPath, receipt, null, deliveryItem);
        }
        const feedback = await this.feedbackLedger.inspect();
        await this.feedbackLedger.record({
          event_id: shownEventId,
          profile_id: normalized.profile_id,
          video_id: deliveryItem.video.video_id,
          action: "shown",
          scene_id: normalized.scene_id,
          base_version: feedback.version,
          occurred_at: now
        });
        await this.hooks.afterFeedback?.({
          claim_id: normalized.claim_id,
          generation_id: generation.generation_id,
          video_id: deliveryItem.video.video_id
        });
        return this.#finalizeSelectedClaim({
          receiptPath,
          normalized,
          generation,
          journal,
          receipt,
          item: deliveryItem,
          availability,
          shownEventId,
          now
        });
      }
    });
  }

  async inspect() {
    const pointer = await this.#readActivePointer();
    if (!pointer) {
      return {
        configured: false,
        version: 0,
        generation_id: null,
        status: "empty",
        scene_count: 0,
        claimed_count: 0,
        tombstone_count: 0
      };
    }
    const generation = await this.#readGeneration(pointer.generation_id);
    const journal = await this.#readClaimJournal();
    let tombstoneCount = 0;
    for (const name of await this.stateStore.listRecordNames("queues/tombstones")) {
      const record = (await this.stateStore.readRecord(`queues/tombstones/${name}`, {
        recover: false
      })).value;
      if (record?.generation_id === generation.generation_id) tombstoneCount += 1;
    }
    const entries = journal.entries.filter((item) => item.generation_id === generation.generation_id);
    return {
      configured: true,
      version: generation.version,
      generation_id: generation.generation_id,
      status: generation.status,
      created_at: generation.created_at,
      valid_until: generation.valid_until,
      expired: Date.parse(toIso(this.clock())) > Date.parse(generation.valid_until),
      scene_count: generation.scene_queues.length,
      scenes: generation.scene_queues.map((item) => ({
        scene_id: item.scene_id,
        scene_version: item.scene_version,
        status: item.status,
        item_count: item.items.length,
        claimed_count: entries.filter((entry) => entry.scene_id === item.scene_id).length
      })),
      claimed_count: entries.length,
      tombstone_count: tombstoneCount
    };
  }

  async #finalizeSelectedClaim({
    receiptPath,
    normalized,
    generation,
    journal,
    receipt,
    item,
    availability,
    shownEventId,
    now
  }) {
    if (!journal.entries.some((entry) => entry.claim_id === normalized.claim_id)) {
      const nextJournal = {
        schema_version: HOST_QUEUE_CLAIM_JOURNAL_SCHEMA_VERSION,
        version: journal.version + 1,
        entries: [...journal.entries, {
          claim_id: normalized.claim_id,
          generation_id: generation.generation_id,
          scene_id: normalized.scene_id,
          video_id: item.video.video_id,
          source_rank: item.source_rank,
          shown_event_id: shownEventId,
          claimed_at: now
        }].slice(-MAX_CLAIM_JOURNAL_ENTRIES)
      };
      await this.stateStore.writeRecord("queues/claims/journal.json", nextJournal);
    }
    const result = {
      schema_version: "host-queue-claim-result.v1",
      status: "selected",
      claim_id: normalized.claim_id,
      generation_id: generation.generation_id,
      scene_id: normalized.scene_id,
      recommendation: {
        source_rank: item.source_rank,
        video_id: item.video.video_id,
        reason: item.reason,
        evidence_ref_ids: [...item.evidence_ref_ids],
        candidate: toPublicCandidate(item.video),
        availability: structuredClone(availability)
      },
      reason_code: "QUEUE_CLAIMED",
      retryable: false,
      fallback_action: null
    };
    return this.#completeClaim(receiptPath, normalized, result, receipt, now);
  }

  async #completeClaim(path, normalized, result, receipt, completedAt) {
    const next = {
      ...(receipt ?? pendingClaimReceipt(normalized, null, completedAt)),
      schema_version: HOST_QUEUE_CLAIM_SCHEMA_VERSION,
      claim_id: normalized.claim_id,
      input_hash: normalized.input_hash,
      status: "completed",
      completed_at: completedAt,
      pending_item: null,
      result
    };
    await this.stateStore.writeRecord(path, next);
    return { ...structuredClone(result), replayed: false };
  }

  async #advancePendingReceipt(path, receipt, attemptedVideoId, pendingItem) {
    const next = {
      ...receipt,
      status: "pending",
      attempted_video_ids: attemptedVideoId
        ? [...new Set([...receipt.attempted_video_ids, attemptedVideoId])]
        : receipt.attempted_video_ids,
      pending_item: pendingItem ? structuredClone(pendingItem) : null
    };
    await this.stateStore.writeRecord(path, next);
    return next;
  }

  async #nextQueueItem(generation, sceneQueue, claimedIds, attemptedIds) {
    for (const item of sceneQueue.items) {
      if (claimedIds.has(item.video.video_id) || attemptedIds.has(item.video.video_id)) continue;
      const tombstone = (await this.stateStore.readRecord(
        tombstonePath(generation.generation_id, sceneQueue.scene_id, item.video.video_id),
        { allowMissing: true, recover: false }
      )).value;
      if (!tombstone) return structuredClone(item);
    }
    return null;
  }

  async #writeTombstone(generation, sceneId, videoId, reasonCode, createdAt) {
    const path = tombstonePath(generation.generation_id, sceneId, videoId);
    const record = {
      schema_version: HOST_QUEUE_TOMBSTONE_SCHEMA_VERSION,
      generation_id: generation.generation_id,
      scene_id: sceneId,
      video_id: videoId,
      reason_code: String(reasonCode ?? "QUEUE_ITEM_INVALID").slice(0, 120),
      created_at: createdAt
    };
    try {
      await this.stateStore.writeImmutableRecord(path, record);
    } catch (error) {
      if (error.code !== "HOST_STATE_VERSION_EXISTS") throw error;
    }
  }

  async #readActivePointer() {
    const value = (await this.stateStore.readRecord("queues/active.json", {
      allowMissing: true
    })).value;
    return value ? validateActivePointer(value) : null;
  }

  async #readGeneration(generationId) {
    return validateGeneration((await this.stateStore.readRecord(
      `queues/generations/${generationId}.json`,
      { recover: false }
    )).value);
  }

  async #findGenerationByIdempotency(idempotencyKey) {
    for (const name of await this.stateStore.listRecordNames("queues/generations")) {
      const generation = validateGeneration((await this.stateStore.readRecord(
        `queues/generations/${name}`,
        { recover: false }
      )).value);
      if (generation.idempotency_key === idempotencyKey) return generation;
    }
    return null;
  }

  async #readClaimJournal() {
    const value = (await this.stateStore.readRecord("queues/claims/journal.json", {
      allowMissing: true
    })).value;
    if (!value) {
      return {
        schema_version: HOST_QUEUE_CLAIM_JOURNAL_SCHEMA_VERSION,
        version: 0,
        entries: []
      };
    }
    if (value.schema_version !== HOST_QUEUE_CLAIM_JOURNAL_SCHEMA_VERSION
      || !Number.isInteger(value.version)
      || !Array.isArray(value.entries)) {
      throw hostError("HOST_STATE_SCHEMA_MISMATCH", "队列 claim journal Schema 不兼容");
    }
    return value;
  }
}

function normalizePrepare(input, clock) {
  const requestId = safeIdentifier(input.request_id, "HOST_REQUEST_ID_INVALID", "队列请求 ID 格式无效");
  const profileId = safeIdentifier(input.profile_id, "HOST_PROFILE_ID_INVALID", "画像 ID 格式无效");
  const sceneId = safeSceneId(input.scene_id);
  const idempotencyKey = safeIdentifier(
    input.idempotency_key,
    "HOST_IDEMPOTENCY_KEY_INVALID",
    "队列准备幂等键格式无效"
  );
  const queueDepth = input.queue_depth === undefined
    ? HOST_QUEUE_DEFAULT_DEPTH
    : Number(input.queue_depth);
  if (!Number.isInteger(queueDepth)
    || queueDepth < HOST_QUEUE_MIN_DEPTH
    || queueDepth > HOST_QUEUE_MAX_DEPTH) {
    throw hostError("HOST_QUEUE_DEPTH_INVALID", "queue_depth 必须是 3～10 的整数");
  }
  const createdAt = toIso(input.now ?? clock());
  const queueValidUntil = toIso(input.queue_valid_until ?? new Date(Date.parse(createdAt) + QUEUE_TTL_MS));
  const ttl = Date.parse(queueValidUntil) - Date.parse(createdAt);
  if (ttl <= 0 || ttl > MAX_QUEUE_TTL_MS) {
    throw hostError("HOST_QUEUE_EXPIRY_INVALID", "队列硬有效期必须晚于创建时间且不超过 48 小时");
  }
  const canonical = {
    request_id: requestId,
    profile_id: profileId,
    scene_id: sceneId,
    idempotency_key: idempotencyKey,
    queue_depth: queueDepth,
    created_at: createdAt,
    queue_valid_until: queueValidUntil
  };
  return { ...canonical, input_hash: checksumValue(canonical) };
}

function normalizePublish(input, clock) {
  const generationId = String(input.generation_id ?? "").trim();
  if (!/^gen_[0-9A-Za-z._-]{1,100}$/.test(generationId)) {
    throw hostError("HOST_QUEUE_GENERATION_ID_INVALID", "generation_id 格式无效");
  }
  const profileId = safeIdentifier(input.profile_id, "HOST_PROFILE_ID_INVALID", "画像 ID 格式无效");
  const idempotencyKey = safeIdentifier(
    input.idempotency_key,
    "HOST_IDEMPOTENCY_KEY_INVALID",
    "队列发布幂等键格式无效"
  );
  const baseVersion = Number(input.base_version);
  if (!Number.isInteger(baseVersion) || baseVersion < 0) {
    throw hostError("HOST_BASE_VERSION_INVALID", "base_version 必须是非负整数");
  }
  if (!Array.isArray(input.selection_request_ids)) {
    throw hostError("HOST_QUEUE_PUBLISH_INVALID", "selection_request_ids 必须是数组");
  }
  const selectionRequestIds = input.selection_request_ids.map((item) =>
    safeIdentifier(item, "HOST_REQUEST_ID_INVALID", "队列请求 ID 格式无效"));
  if (new Set(selectionRequestIds).size !== selectionRequestIds.length) {
    throw hostError("HOST_QUEUE_PUBLISH_INVALID", "selection_request_ids 不能重复");
  }
  const createdAt = toIso(input.now ?? clock());
  const validUntil = input.valid_until === undefined ? null : toIso(input.valid_until);
  if (validUntil && (Date.parse(validUntil) <= Date.parse(createdAt)
    || Date.parse(validUntil) - Date.parse(createdAt) > MAX_QUEUE_TTL_MS)) {
    throw hostError("HOST_QUEUE_EXPIRY_INVALID", "队列 generation 有效期必须晚于创建时间且不超过 48 小时");
  }
  const canonical = {
    generation_id: generationId,
    profile_id: profileId,
    base_version: baseVersion,
    idempotency_key: idempotencyKey,
    selection_request_ids: selectionRequestIds,
    ...(validUntil ? { valid_until: validUntil } : {})
  };
  return {
    ...canonical,
    created_at: createdAt,
    request_hash: checksumValue(canonical)
  };
}

function normalizeClaim(input) {
  const claimId = safeIdentifier(input.claim_id, "HOST_CLAIM_ID_INVALID", "claim ID 格式无效");
  const profileId = safeIdentifier(input.profile_id, "HOST_PROFILE_ID_INVALID", "画像 ID 格式无效");
  const sceneId = safeSceneId(input.scene_id);
  const explicitRequest = input.explicit_request === undefined || input.explicit_request === null
    ? null
    : cleanText(input.explicit_request, 280, "明确临时要求最长 280 字");
  const canonical = {
    claim_id: claimId,
    profile_id: profileId,
    scene_id: sceneId,
    explicit_request: explicitRequest
  };
  return { ...canonical, input_hash: checksumValue(canonical) };
}

function validateQueueSelection(value, prepared, snapshot, now) {
  const errors = validateContractStructure(value, QUEUE_SELECTION_SCHEMA);
  try {
    assertSafeHermesPayload(value);
  } catch {
    errors.push(error("$", "unsafe_payload"));
  }
  for (const [field, expected] of Object.entries({
    request_id: prepared.request_id,
    scene_id: prepared.scene_id,
    scene_version: prepared.scene_version,
    snapshot_hash: prepared.snapshot_hash,
    profile_version: prepared.bindings.profile_version,
    content_version: prepared.bindings.content_version,
    selection_schema_version: HOST_QUEUE_SELECTION_SCHEMA_VERSION
  })) {
    if (value?.[field] !== expected) errors.push(error(field, `${field}_mismatch`));
  }
  const allowedIds = new Set(snapshot.sent_candidate_ids);
  const ids = new Set();
  const evidence = new Map(prepared.evidence_refs.map((item) => [item.ref_id, item]));
  const actualEvidenceIds = new Set((value?.evidence_refs ?? []).map((item) => item.ref_id));
  if (actualEvidenceIds.size !== (value?.evidence_refs?.length ?? 0)) {
    errors.push(error("evidence_refs", "duplicate_evidence_ref"));
  }
  for (const ref of value?.evidence_refs ?? []) {
    if (!evidence.has(ref.ref_id)) errors.push(error("evidence_refs", "untrusted_evidence_ref"));
    else if (stableStringify(evidence.get(ref.ref_id)) !== stableStringify(ref)) {
      errors.push(error("evidence_refs", "evidence_ref_mismatch"));
    }
  }
  for (const refId of evidence.keys()) {
    if (!actualEvidenceIds.has(refId)) errors.push(error("evidence_refs", "missing_required_evidence_ref"));
  }
  for (let index = 0; index < (value?.items?.length ?? 0); index += 1) {
    const item = value.items[index];
    if (item.source_rank !== index + 1) errors.push(error(`items.${index}.source_rank`, "non_sequential_rank"));
    if (ids.has(item.video_id)) errors.push(error(`items.${index}.video_id`, "duplicate"));
    ids.add(item.video_id);
    if (!allowedIds.has(item.video_id)) errors.push(error(`items.${index}.video_id`, "candidate_outside_snapshot"));
    validateEvidenceUsers(item.evidence_ref_ids, evidence, `items.${index}.evidence_ref_ids`, errors);
  }
  if ((value?.items?.length ?? 0) > prepared.queue_depth) {
    errors.push(error("items", "exceeds_requested_depth"));
  }
  if (value?.decision === "ready" && (value?.items?.length ?? 0) < 1) {
    errors.push(error("items", "ready_requires_items"));
  }
  if (value?.decision === "empty" && (value?.items?.length ?? 0) !== 0) {
    errors.push(error("items", "empty_requires_no_items"));
  }
  const requiredConfidence = value?.decision === "ready"
    ? (value.items ?? []).map((item) => `queue_item:${item.video_id}`)
    : ["queue"];
  const confidenceFields = new Set((value?.field_confidence ?? []).map((item) => item.field));
  if (confidenceFields.size !== (value?.field_confidence?.length ?? 0)) {
    errors.push(error("field_confidence", "duplicate_field_confidence"));
  }
  for (const field of requiredConfidence) {
    if (!confidenceFields.has(field)) errors.push(error("field_confidence", "missing_field_confidence"));
  }
  for (const entry of value?.field_confidence ?? []) {
    validateEvidenceUsers(entry.evidence_ref_ids, evidence, "field_confidence.evidence_ref_ids", errors);
  }
  const generatedAt = Date.parse(value?.generated_at);
  if (!Number.isFinite(generatedAt)
    || generatedAt < Date.parse(prepared.created_at)
    || generatedAt > Date.parse(now)
    || Date.parse(now) > Date.parse(prepared.response_expires_at)) {
    errors.push(error("generated_at", "outside_response_window"));
  }
  if (value?.expires_at !== prepared.queue_valid_until) {
    errors.push(error("expires_at", "queue_expiry_mismatch"));
  }
  return uniqueErrors(errors);
}

function buildDraft(prepared, snapshot, proposal, source) {
  const byId = new Map(snapshot.eligible_items.map((item) => [item.video_id, item]));
  const selectionItems = proposal?.items ?? [];
  return {
    schema_version: HOST_QUEUE_DRAFT_SCHEMA_VERSION,
    request_id: prepared.request_id,
    profile_id: prepared.profile_id,
    scene_id: prepared.scene_id,
    scene_version: prepared.scene_version,
    status: selectionItems.length > 0 ? "ready" : "empty",
    source,
    created_at: proposal?.generated_at ?? prepared.created_at,
    queue_valid_until: prepared.queue_valid_until,
    snapshot_hash: prepared.snapshot_hash,
    bindings: structuredClone(prepared.bindings),
    scene_card: structuredClone(snapshot.scene_card),
    evidence_refs: structuredClone(prepared.evidence_refs),
    items: selectionItems.map((item) => ({
      source_rank: item.source_rank,
      reason: item.reason,
      evidence_ref_ids: [...item.evidence_ref_ids],
      video: structuredClone(byId.get(item.video_id))
    }))
  };
}

function validatePrepareRecord(value) {
  if (value?.schema_version !== HOST_QUEUE_PREPARE_SCHEMA_VERSION
    || typeof value.request_id !== "string"
    || !value.bindings
    || !Array.isArray(value.evidence_refs)
    || !value.queue_request) {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "队列 prepare 记录 Schema 不兼容");
  }
  return value;
}

function validateDraft(value) {
  if (value?.schema_version !== HOST_QUEUE_DRAFT_SCHEMA_VERSION
    || !["ready", "empty"].includes(value.status)
    || !Array.isArray(value.items)
    || !value.bindings
    || !value.scene_card) {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "队列草稿 Schema 不兼容");
  }
  if (value.status === "empty" && value.items.length !== 0) {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "empty 队列草稿不得包含条目");
  }
  return value;
}

function validateGeneration(value) {
  if (value?.schema_version !== HOST_QUEUE_GENERATION_SCHEMA_VERSION
    || !Number.isInteger(value.version)
    || value.version < 1
    || !Array.isArray(value.scene_queues)
    || !["ready", "empty"].includes(value.status)) {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "队列 generation Schema 不兼容");
  }
  value.scene_queues.forEach((item) => {
    if (!Array.isArray(item.items) || !["ready", "empty"].includes(item.status)) {
      throw hostError("HOST_STATE_SCHEMA_MISMATCH", "generation 场景队列 Schema 不兼容");
    }
  });
  return value;
}

function validateActivePointer(value) {
  if (value?.schema_version !== HOST_QUEUE_ACTIVE_SCHEMA_VERSION
    || !Number.isInteger(value.version)
    || typeof value.generation_id !== "string") {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "队列 active pointer Schema 不兼容");
  }
  return value;
}

function validateClaimReceipt(value) {
  if (value?.schema_version !== HOST_QUEUE_CLAIM_SCHEMA_VERSION
    || !["pending", "completed"].includes(value.status)
    || !Array.isArray(value.attempted_video_ids)) {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "队列 claim receipt Schema 不兼容");
  }
  return value;
}

function publicPreparedResult(prepared, replayed) {
  if (prepared.deterministic_empty) {
    return {
      status: "empty",
      request_id: prepared.request_id,
      scene_id: prepared.scene_id,
      candidate_count: 0,
      request: null,
      replayed
    };
  }
  return {
    status: "prepared",
    request_id: prepared.request_id,
    scene_id: prepared.scene_id,
    candidate_count: prepared.queue_request.candidate_snapshot.sent_count,
    request: structuredClone(prepared.queue_request),
    replayed
  };
}

function draftSummary(draft) {
  return {
    status: "resolved",
    request_id: draft.request_id,
    queue_status: draft.status,
    item_count: draft.items.length,
    attempt: 0,
    attempts_remaining: MAX_RESOLVE_ATTEMPTS
  };
}

function generationSummary(generation) {
  return {
    status: "published",
    generation_id: generation.generation_id,
    version: generation.version,
    queue_status: generation.status,
    scene_count: generation.scene_queues.length,
    ready_scene_count: generation.scene_queues.filter((item) => item.status === "ready").length,
    empty_scene_count: generation.scene_queues.filter((item) => item.status === "empty").length,
    item_count: generation.scene_queues.reduce((sum, item) => sum + item.items.length, 0),
    valid_until: generation.valid_until
  };
}

function activePointerFor(generation) {
  return {
    schema_version: HOST_QUEUE_ACTIVE_SCHEMA_VERSION,
    generation_id: generation.generation_id,
    version: generation.version,
    status: generation.status,
    published_at: generation.published_at,
    valid_until: generation.valid_until
  };
}

function pendingClaimReceipt(normalized, generation, createdAt) {
  return {
    schema_version: HOST_QUEUE_CLAIM_SCHEMA_VERSION,
    claim_id: normalized.claim_id,
    input_hash: normalized.input_hash,
    profile_id: normalized.profile_id,
    scene_id: normalized.scene_id,
    generation_id: generation?.generation_id ?? null,
    status: "pending",
    created_at: createdAt,
    attempted_video_ids: [],
    pending_item: null
  };
}

function noQueueResult(claimId, reasonCode, fallback, generationId = null, sceneId = null, retryable = false) {
  return {
    schema_version: "host-queue-claim-result.v1",
    status: fallback ? "realtime_required" : "no_selection",
    claim_id: claimId,
    generation_id: generationId,
    scene_id: sceneId,
    recommendation: null,
    reason_code: reasonCode,
    retryable,
    fallback_action: fallback ? "realtime_recommend" : null
  };
}

function queueDraftPath(requestId) {
  return `queues/staging/${requestId}.json`;
}

function tombstonePath(generationId, sceneId, videoId) {
  return `queues/tombstones/${checksumValue({ generation_id: generationId, scene_id: sceneId, video_id: videoId })}.json`;
}

function queueShownEventId(claimId, generationId, videoId) {
  return `queue_shown_${checksumValue({ claim_id: claimId, generation_id: generationId, video_id: videoId }).slice(0, 32)}`;
}

function validateEvidenceUsers(ids, evidence, path, errors) {
  for (let index = 0; index < (ids?.length ?? 0); index += 1) {
    if (!evidence.has(ids[index])) errors.push(error(`${path}.${index}`, "unknown_evidence_ref"));
  }
}

function error(path, code) {
  return { path, code };
}

function uniqueErrors(errors) {
  const seen = new Set();
  return errors.filter((item) => {
    const key = `${item.path}:${item.code}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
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
  if (!text || text.length > maximum) throw hostError("HOST_QUEUE_INPUT_INVALID", message);
  return text;
}

function toIso(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw hostError("HOST_TIME_INVALID", "时间格式无效");
  return date.toISOString();
}
