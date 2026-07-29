import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  applyContentAnalysisPatch,
} from "../content-review/index.mjs";
import {
  buildDeliveryEvent,
  buildFeedbackEvent,
  recordSelectionEvent
} from "../harness/event-service.mjs";
import { RequestLedger } from "../harness/request-ledger.mjs";
import {
  applyHarnessStateEventOnce,
  loadFeedbackState,
  saveFeedbackState,
  syncFeedbackToProfile
} from "../harness/state-store.mjs";
import { validateHermesPayloadSafety } from "../hermes-contracts/index.mjs";
import {
  applyProfileCuratorPatch,
  createBootstrapProfile,
  deriveProfileVersion,
  revertProfileCuratorPatch
} from "../profile-curator/index.mjs";
import {
  applyFeedback,
  normalizeContentPool,
  recordRecommendation
} from "../recommendation-core/recommender.mjs";
import {
  readProfiles,
  snapshotProfiles,
  writePrivateJson,
  writeProfiles
} from "../user-memory/profile-store.mjs";
import { createProductionAdapters, PRODUCTION_ADAPTER_VERSION } from "./adapters.mjs";
import {
  assertFormalWriteAllowed,
  configureDeploymentGate,
  FORMAL_WRITE_CONFIRMATION,
  loadDeploymentGate
} from "./deployment-gate.mjs";
import { checksumValue, ProductionStateStore } from "./state-store.mjs";
import { assertRuntimeCompatibility } from "./versioning.mjs";
import {
  applyReadyInsightOverlay,
  ProfilePreviewStore,
  ProfileSettingsStore,
  validateBehaviorEvidenceBatch
} from "../data-readiness/index.mjs";

export const PRODUCTION_RUNTIME_SCHEMA_VERSION = "1.0";
export const PRODUCTION_RUNTIME_VERSION = "task-014-production-runtime-v2";
export const PRODUCTION_NODE_ORDER = Object.freeze([
  "scene_compiler",
  "profile_curator",
  "hard_filter",
  "content_analyst",
  "recall",
  "final_curator"
]);

export class ProductionRuntime {
  constructor(options = {}) {
    this.rootDirectory = resolve(options.rootDirectory ?? process.cwd());
    this.dataDirectory = resolve(options.dataDirectory ?? join(this.rootDirectory, "data"));
    this.stateDirectory = resolve(options.stateDirectory ?? join(this.rootDirectory, ".runtime/production"));
    this.profilePath = resolve(options.profilePath ?? join(this.dataDirectory, "user-profiles.json"));
    this.scenePath = resolve(options.scenePath ?? join(this.dataDirectory, "scene-cards.json"));
    this.poolPath = resolve(options.poolPath ?? join(this.dataDirectory, "content-pool.json"));
    this.gatePath = resolve(options.gatePath ?? join(this.stateDirectory, "deployment-gate.json"));
    this.profilePreviewStore = options.profilePreviewStore
      ?? new ProfilePreviewStore(join(this.stateDirectory, "profile-previews"));
    this.profileSettingsStore = options.profileSettingsStore
      ?? new ProfileSettingsStore(join(this.stateDirectory, "profile-settings"));
    this.store = options.store ?? new ProductionStateStore(this.stateDirectory);
    this.ledger = options.ledger ?? new RequestLedger(join(this.stateDirectory, "ledger"));
    this.adapters = options.adapters ?? createProductionAdapters();
    this.clock = options.clock ?? (() => new Date());
  }

  async start(input = {}) {
    validateStartInput(input);
    assertPayloadSafe(input);
    await assertRuntimeCompatibility(this.rootDirectory, PRODUCTION_RUNTIME_VERSION);
    const now = toIso(this.clock());
    const context = await this.loadSourceContext(input.profile_id);
    const runId = input.run_id ?? `run_${randomUUID()}`;
    const requestId = input.request_id ?? `req_${randomUUID()}`;
    const mode = input.mode ?? "shadow";
    const state = {
      schema_version: PRODUCTION_RUNTIME_SCHEMA_VERSION,
      runtime_version: PRODUCTION_RUNTIME_VERSION,
      adapter_version: PRODUCTION_ADAPTER_VERSION,
      run_id: runId,
      request_id: requestId,
      status: "running",
      stage: "scene_compiler",
      mode,
      profile_id: context.profile.profile_id,
      created_at: now,
      updated_at: now,
      expires_at: toIso(new Date(Date.parse(now) + 7 * 86_400_000)),
      source_versions: {
        profile: checksumValue(context.profile),
        content_pool: checksumValue(context.contentPool),
        scene_cards: checksumValue(context.sceneCards),
        feedback_state: checksumValue(context.feedbackState)
      },
      input: {
        user_description: cleanText(input.user_description),
        scene_id: cleanText(input.scene_id),
        fallback_scene_id: cleanText(input.fallback_scene_id),
        explicit_request: normalizeExplicitRequest(input.explicit_request),
        profile_evidence_summaries: structuredClone(input.profile_evidence_summaries ?? []),
        profile_evidence_batch: input.profile_evidence_batch
          ? structuredClone(input.profile_evidence_batch)
          : null,
        content_evidence_by_video: structuredClone(input.content_evidence_by_video ?? {}),
        exclude_video_ids: normalizeExcludedVideoIds(input.exclude_video_ids),
        target_size: normalizeTargetSize(input.target_size),
        max_content_reviews: normalizeReviewLimit(input.max_content_reviews),
        reference_time: input.reference_time
          ? toIso(input.reference_time)
          : toIso(context.contentPool.generated_at ?? now)
      },
      nodes: Object.fromEntries(PRODUCTION_NODE_ORDER.map((node) => [node, {
        status: "pending",
        attempts: 0,
        started_at: null,
        completed_at: null,
        latency_ms: null,
        error_codes: [],
        fallback_used: false
      }])),
      scene: null,
      profile_preview: null,
      hard_filter: null,
      content_review: {
        queue: [],
        previews: [],
        cache_entries: []
      },
      recall: null,
      final: null,
      pending_action: null,
      completed_actions: {},
      formal_writes: {
        profile: { status: "not_committed", committed_at: null, reverted_at: null },
        content: { status: "not_committed", committed_at: null, patch_ids: [] }
      },
      errors: [],
      warnings: context.feedbackWarning ? [context.feedbackWarning] : []
    };

    await this.store.createRun(state);
    return this.store.withRunLock(runId, async () => {
      let current = await this.store.readRun(runId);
      if (current.input.scene_id) {
        const sceneCard = context.sceneCards.find((item) => item.scene_id === current.input.scene_id);
        if (!sceneCard) throw runtimeError("SCENE_NOT_FOUND", `找不到 Scene Card：${current.input.scene_id}`);
        current.scene = {
          source: sceneCard.type === "preset" ? "preset" : "configured_scene",
          scene_card: structuredClone(sceneCard),
          scene_spec: null,
          persist_to_profile: false
        };
        completeNode(current, "scene_compiler", now, {
          fallbackUsed: false,
          latencyMs: 0
        });
        current.stage = "profile_curator";
        current.updated_at = now;
        await this.store.saveRun(current);
      } else {
        const request = this.adapters.scene_compiler.createRequest({
          userDescription: current.input.user_description,
          profile: context.profile,
          profileVersion: deriveProfileVersion(context.profile),
          sceneCards: context.sceneCards,
          fallbackSceneId: current.input.fallback_scene_id,
          requestId: `${requestId}_scene`,
          temporarySceneId: `scene_${runId.slice(4, 20)}`,
          now
        });
        current.pending_action = createAction(current, "scene_compiler", request);
        markWaiting(current, "scene_compiler");
        current.updated_at = now;
        await this.store.saveRun(current);
        return publicRun(current);
      }
      current = await this.advanceAutomatic(current);
      return publicRun(current);
    });
  }

  async continue(input = {}) {
    requireFields(input, ["run_id", "action_id", "role"]);
    if (!Object.hasOwn(input, "output")) throw new TypeError("recommend continue 缺少 output");
    assertPayloadSafe(input.output);
    return this.store.withRunLock(input.run_id, async () => {
      let state = await this.store.readRun(input.run_id);
      const outputHash = checksumValue(input.output);
      const completed = state.completed_actions?.[input.action_id];
      if (completed) {
        if (completed.output_hash !== outputHash || completed.role !== input.role) {
          throw runtimeError("ACTION_REPLAY_CONFLICT", `action_id 已完成但重试内容不同：${input.action_id}`);
        }
        return { ...publicRun(state), duplicate: true };
      }
      if (!state.pending_action) throw runtimeError("NO_PENDING_ACTION", "当前运行没有等待 Hermes 的动作");
      if (state.pending_action.action_id !== input.action_id
        || state.pending_action.role !== input.role) {
        throw runtimeError("STALE_ACTION", "提交的 action_id 或 role 不是当前等待动作");
      }
      const now = toIso(this.clock());
      const started = Date.now();
      state.nodes[input.role].attempts += 1;
      state.nodes[input.role].status = "running";
      state.nodes[input.role].started_at ??= now;

      if (input.role === "scene_compiler") {
        state = await this.resolveSceneAction(state, input, now);
      } else if (input.role === "profile_curator") {
        state = await this.resolveProfileAction(state, input, now);
      } else if (input.role === "content_analyst") {
        state = await this.resolveContentAction(state, input, now);
      } else if (input.role === "final_curator") {
        state = await this.resolveFinalAction(state, input, now);
      } else {
        throw runtimeError("ROLE_NOT_EXTERNAL", `节点不接收 Hermes 输出：${input.role}`);
      }
      state.completed_actions[input.action_id] = {
        role: input.role,
        output_hash: outputHash,
        completed_at: now
      };
      state.nodes[input.role].latency_ms = finiteNonNegative(input.latency_ms)
        ?? Math.max(0, Date.now() - started);
      state.pending_action = null;
      state.updated_at = now;
      await this.store.saveRun(state);
      if (!["completed", "degraded", "failed"].includes(state.status)) {
        state = await this.advanceAutomatic(state);
      }
      return publicRun(state);
    });
  }

  async inspect(runId) {
    return publicRun(await this.store.readRun(runId));
  }

  async status() {
    const [runs, gateLoad] = await Promise.all([
      this.store.listRuns(),
      loadDeploymentGate(this.gatePath)
    ]);
    return {
      schema_version: PRODUCTION_RUNTIME_SCHEMA_VERSION,
      runtime_version: PRODUCTION_RUNTIME_VERSION,
      state_directory: this.stateDirectory,
      gate: {
        mode: gateLoad.gate.mode,
        profile_formal_write_allowed: gateLoad.gate.profile_formal_write_allowed,
        content_formal_write_allowed: gateLoad.gate.content_formal_write_allowed,
        expires_at: gateLoad.gate.expires_at,
        configured: gateLoad.exists
      },
      runs: {
        total: runs.length,
        by_status: countBy(runs, "status"),
        awaiting_hermes: runs.filter((item) => item.status === "awaiting_hermes").length,
        corrupt: runs.filter((item) => item.status === "corrupt").length,
        recent: runs.slice(-10).reverse().map((item) => ({
          run_id: item.run_id,
          status: item.status,
          stage: item.stage,
          updated_at: item.updated_at
        }))
      }
    };
  }

  async recordFeedback(input = {}) {
    requireFields(input, ["run_id", "event_id", "action"]);
    if (Object.hasOwn(input, "occurred_at")) {
      throw runtimeError("EXTERNAL_TIMESTAMP_REJECTED", "反馈时间由生产门面生成，不接受外部 occurred_at");
    }
    return this.store.withRunLock(input.run_id, async () => {
      const state = await this.store.readRun(input.run_id);
      if (!state.final?.selected_candidate?.video_id) {
        throw runtimeError("NO_DELIVERABLE_SELECTION", "本次运行没有可展示的终选内容");
      }
      const action = normalizeFeedbackAction(input.action);
      const statePath = this.feedbackStatePath(state.profile_id);
      const stateLoad = await loadFeedbackState(statePath, state.profile_id);
      let nextFeedbackState = stateLoad.state;
      if (action === "shown") {
        const result = await buildDeliveryEvent(this.ledger, {
          request_id: state.request_id,
          event_id: input.event_id,
          video_id: input.video_id ?? state.final.selected_candidate.video_id
        }, {
          now: this.clock(),
          beforeAppend: async (video, event) => {
            const applied = applyHarnessStateEventOnce(
              nextFeedbackState,
              `${state.request_id}:${event.event_id}`,
              (feedbackState) => recordRecommendation(feedbackState, {
                profileId: state.profile_id,
                sceneId: state.scene.scene_card.scene_id,
                video
              })
            );
            nextFeedbackState = applied.state;
            if (applied.applied) await saveFeedbackState(statePath, nextFeedbackState);
          }
        });
        return {
          ok: true,
          status: result.status,
          action: "shown",
          video_id: result.event.video_id,
          accepted: false
        };
      }

      const result = await buildFeedbackEvent(this.ledger, {
        request_id: state.request_id,
        event_id: input.event_id,
        action,
        video_id: input.video_id
      }, {
        now: this.clock(),
        beforeAppend: async (video, event) => {
          const stateAction = ["opened", "confirmed", "unknown"].includes(event.action)
            ? null
            : event.action;
          if (!stateAction) return;
          const applied = applyHarnessStateEventOnce(
            nextFeedbackState,
            `${state.request_id}:${event.event_id}`,
            (feedbackState) => applyFeedback(feedbackState, {
              profileId: state.profile_id,
              sceneId: state.scene.scene_card.scene_id,
              video,
              action: stateAction
            })
          );
          nextFeedbackState = applied.state;
          if (applied.applied) await saveFeedbackState(statePath, nextFeedbackState);
          if ([
            "like", "dislike", "not_fit_scene", "dislike_topic",
            "too_long", "too_short", "visual_dependent"
          ].includes(stateAction)) {
            await syncFeedbackToProfile(this.profilePath, state.profile_id, nextFeedbackState, {
              now: event.occurred_at
            });
          }
        }
      });
      return {
        ok: true,
        status: result.status,
        action: result.event.action,
        video_id: result.event.video_id,
        accepted: result.event.accepted,
        preference_signal: result.event.preference_signal
      };
    });
  }

  async commitProfile(runId) {
    return this.store.withRunLock(runId, async () => {
      const state = await this.store.readRun(runId);
      if (state.mode !== "formal") throw runtimeError("RUN_NOT_FORMAL", "只有 formal 运行可以提交正式画像");
      const gateLoad = await loadDeploymentGate(this.gatePath);
      assertFormalWriteAllowed(gateLoad.gate, "profile", { now: this.clock() });
      const preview = state.profile_preview;
      if (!preview?.accepted || !preview.patch || !preview.audit_entry) {
        throw runtimeError("PROFILE_PREVIEW_UNAVAILABLE", "当前运行没有已校验的画像补丁预览");
      }
      const profiles = await readProfiles(this.profilePath);
      const index = profiles.findIndex((item) => item.profile_id === state.profile_id);
      if (index < 0) throw runtimeError("PROFILE_NOT_FOUND", `找不到用户画像：${state.profile_id}`);
      const currentVersion = deriveProfileVersion(profiles[index]);
      if (currentVersion === preview.audit_entry.after_profile_version) {
        state.formal_writes.profile.status = "committed";
        state.formal_writes.profile.committed_at ??= toIso(this.clock());
        await this.store.saveRun(state);
        return { ok: true, status: "duplicate", profile_version: currentVersion };
      }
      if (currentVersion !== preview.audit_entry.before_profile_version) {
        throw runtimeError("PROFILE_VERSION_DRIFT", "正式画像已变化，拒绝覆盖");
      }
      await snapshotProfiles(profiles, {
        historyDir: join(this.stateDirectory, "formal-history/profiles"),
        now: this.clock()
      });
      const next = structuredClone(profiles);
      next[index] = structuredClone(preview.profile);
      await writeProfiles(this.profilePath, next);
      state.formal_writes.profile = {
        status: "committed",
        committed_at: toIso(this.clock()),
        reverted_at: null
      };
      state.updated_at = toIso(this.clock());
      await this.store.saveRun(state);
      return {
        ok: true,
        status: "committed",
        profile_version: preview.audit_entry.after_profile_version
      };
    });
  }

  async revertProfile(runId) {
    return this.store.withRunLock(runId, async () => {
      const state = await this.store.readRun(runId);
      if (state.formal_writes.profile.status === "reverted") {
        return { ok: true, status: "duplicate", reverted: true };
      }
      if (state.formal_writes.profile.status !== "committed") {
        throw runtimeError("PROFILE_NOT_COMMITTED", "当前运行没有已提交画像补丁");
      }
      const profiles = await readProfiles(this.profilePath);
      const index = profiles.findIndex((item) => item.profile_id === state.profile_id);
      if (index < 0) throw runtimeError("PROFILE_NOT_FOUND", `找不到用户画像：${state.profile_id}`);
      if (deriveProfileVersion(profiles[index]) === state.profile_preview.audit_entry.before_profile_version) {
        state.formal_writes.profile.status = "reverted";
        state.formal_writes.profile.reverted_at ??= toIso(this.clock());
        await this.store.saveRun(state);
        return { ok: true, status: "duplicate", reverted: true };
      }
      const reverted = revertProfileCuratorPatch(
        profiles[index],
        state.profile_preview.audit_entry,
        { now: this.clock() }
      );
      if (!reverted.reverted) throw runtimeError("PROFILE_REVERT_FAILED", `画像撤销失败：${reverted.reason}`);
      const next = structuredClone(profiles);
      next[index] = reverted.profile;
      await writeProfiles(this.profilePath, next);
      state.formal_writes.profile.status = "reverted";
      state.formal_writes.profile.reverted_at = toIso(this.clock());
      state.updated_at = toIso(this.clock());
      await this.store.saveRun(state);
      return { ok: true, status: "reverted", ...reverted };
    });
  }

  async commitContent(runId) {
    return this.store.withRunLock(runId, async () => {
      const state = await this.store.readRun(runId);
      if (state.mode !== "formal") throw runtimeError("RUN_NOT_FORMAL", "只有 formal 运行可以提交正式内容补丁");
      const gateLoad = await loadDeploymentGate(this.gatePath);
      assertFormalWriteAllowed(gateLoad.gate, "content", { now: this.clock() });
      const previews = state.content_review.previews.filter((item) => item.accepted);
      if (previews.length === 0) throw runtimeError("CONTENT_PREVIEW_UNAVAILABLE", "当前运行没有已校验的内容补丁");
      const pool = await readJson(this.poolPath, "内容池");
      const committedIds = new Set(pool.collection_summary?.formal_content_patch_ids ?? []);
      const pending = previews.filter((item) => !committedIds.has(item.patch_id));
      if (pending.length === 0) {
        state.formal_writes.content = {
          status: "committed",
          committed_at: state.formal_writes.content.committed_at ?? toIso(this.clock()),
          patch_ids: previews.map((item) => item.patch_id)
        };
        state.updated_at = toIso(this.clock());
        await this.store.saveRun(state);
        return { ok: true, status: "duplicate", committed_patch_ids: [...committedIds] };
      }
      if (checksumValue(pool) !== state.source_versions.content_pool) {
        throw runtimeError("CONTENT_POOL_VERSION_DRIFT", "正式内容池已变化，拒绝覆盖");
      }
      const next = structuredClone(pool);
      for (const preview of pending) {
        const index = next.items.findIndex((item) => item.video_id === preview.video_id);
        if (index < 0) throw runtimeError("CONTENT_NOT_FOUND", `找不到内容：${preview.video_id}`);
        next.items[index] = applyContentAnalysisPatch(
          next.items[index],
          preview.patch,
          preview.request
        );
        committedIds.add(preview.patch_id);
      }
      next.generated_at = toIso(this.clock());
      next.item_count = next.items.length;
      next.collection_summary = {
        ...(next.collection_summary ?? {}),
        formal_content_patch_ids: [...committedIds].slice(-500)
      };
      await mkdir(join(this.stateDirectory, "formal-history/content"), { recursive: true, mode: 0o700 });
      await writePrivateJson(
        join(this.stateDirectory, `formal-history/content/${state.run_id}.before.json`),
        pool
      );
      await writePrivateJson(this.poolPath, next);
      state.formal_writes.content = {
        status: "committed",
        committed_at: toIso(this.clock()),
        patch_ids: pending.map((item) => item.patch_id)
      };
      state.updated_at = toIso(this.clock());
      await this.store.saveRun(state);
      return {
        ok: true,
        status: "committed",
        committed_patch_ids: pending.map((item) => item.patch_id)
      };
    });
  }

  async gateStatus() {
    const loaded = await loadDeploymentGate(this.gatePath);
    return { ok: true, configured: loaded.exists, path: loaded.path, gate: loaded.gate };
  }

  async configureGate(value, confirm) {
    return configureDeploymentGate(this.gatePath, value, {
      confirm,
      now: this.clock()
    });
  }

  async cleanup(options) {
    return this.store.cleanup(options);
  }

  async advanceAutomatic(state) {
    let current = state;
    while (current.status === "running" && !current.pending_action) {
      const now = toIso(this.clock());
      if (current.stage === "profile_curator") {
        if (current.input.profile_evidence_summaries.length === 0
          && !current.input.profile_evidence_batch) {
          skipNode(current, "profile_curator", now, "evidence_unavailable");
          current.stage = "hard_filter";
          current.updated_at = now;
          await this.store.saveRun(current);
          continue;
        }
        const context = await this.loadEffectiveContext(current);
        const request = this.adapters.profile_curator.createRequest({
          profile: context.profile,
          evidenceSummaries: current.input.profile_evidence_summaries,
          behaviorEvidenceBatch: current.input.profile_evidence_batch,
          allowedCreatorKeys: Object.keys(context.profile.creator_affinity ?? {}),
          sceneCards: mergeSceneCards(context.sceneCards, current.scene.scene_card),
          requestId: `${current.request_id}_profile`,
          now
        });
        current.pending_action = createAction(current, "profile_curator", request);
        markWaiting(current, "profile_curator");
        current.updated_at = now;
        await this.store.saveRun(current);
        break;
      }

      if (current.stage === "hard_filter") {
        const started = Date.now();
        markRunning(current, "hard_filter", now);
        const context = await this.loadEffectiveContext(current);
        rebaseRuntimeSources(current, context);
        const result = this.adapters.hard_filter.run({
          ...context,
          sceneCard: current.scene.scene_card,
          evidenceByVideo: current.input.content_evidence_by_video,
          maxReviews: current.input.max_content_reviews,
          cacheEntries: current.content_review.cache_entries,
          referenceTime: current.input.reference_time,
          now
        });
        current.hard_filter = result;
        current.content_review.queue = result.review_plan.requests;
        completeNode(current, "hard_filter", now, {
          latencyMs: Date.now() - started,
          fallbackUsed: false
        });
        current.stage = "content_analyst";
        current.updated_at = now;
        await this.store.saveRun(current);
        continue;
      }

      if (current.stage === "content_analyst") {
        const nextReview = current.content_review.queue[0];
        if (!nextReview) {
          if (current.nodes.content_analyst.status === "pending") {
            skipNode(current, "content_analyst", now, "no_legal_review_request");
          } else if (current.nodes.content_analyst.status !== "succeeded") {
            completeNode(current, "content_analyst", now, {
              fallbackUsed: current.content_review.previews.some((item) => !item.accepted)
            });
          }
          current.stage = "recall";
          current.updated_at = now;
          await this.store.saveRun(current);
          continue;
        }
        current.pending_action = createAction(current, "content_analyst", nextReview.request, {
          video_id: nextReview.video_id,
          remaining_reviews: current.content_review.queue.length
        });
        markWaiting(current, "content_analyst");
        current.updated_at = now;
        await this.store.saveRun(current);
        break;
      }

      if (current.stage === "recall") {
        const started = Date.now();
        markRunning(current, "recall", now);
        const context = await this.loadEffectiveContext(current);
        rebaseRuntimeSources(current, context);
        const result = this.adapters.recall.run({
          ...context,
          sceneCard: current.scene.scene_card,
          explicitRequest: current.input.explicit_request,
          targetSize: current.input.target_size,
          requestId: `${current.request_id}_final`,
          referenceTime: current.input.reference_time,
          now
        });
        current.recall = result;
        completeNode(current, "recall", now, {
          latencyMs: Date.now() - started,
          fallbackUsed: false
        });
        if (result.snapshot.hard_constraint_violation_count !== 0) {
          throw runtimeError("HARD_CONSTRAINT_VIOLATION", "联合召回候选包含硬约束违规");
        }
        current.stage = "final_curator";
        current.pending_action = createAction(current, "final_curator", result.request, {
          candidate_snapshot_hash: result.snapshot.candidate_snapshot_hash,
          candidate_count: result.snapshot.candidate_count
        });
        markWaiting(current, "final_curator");
        current.updated_at = now;
        await this.store.saveRun(current);
        break;
      }
      break;
    }
    return current;
  }

  async resolveSceneAction(state, input, now) {
    const sceneCards = await readJson(this.scenePath, "Scene Card");
    const resolution = this.adapters.scene_compiler.resolve({
      request: state.pending_action.request,
      hermesOutput: input.output,
      sceneCards
    });
    state.scene = resolution;
    completeNode(state, "scene_compiler", now, {
      fallbackUsed: !resolution.accepted,
      errorCodes: resolution.validation_errors.map((item) => item.code)
    });
    if (!resolution.scene_card) {
      state.status = "degraded";
      state.stage = "needs_user_clarification";
      state.warnings.push(resolution.clarification_prompt);
    } else {
      state.stage = "profile_curator";
    }
    return state;
  }

  async resolveProfileAction(state, input, now) {
    const context = await this.loadEffectiveContext(state);
    const resolution = this.adapters.profile_curator.resolve({
      profile: context.profile,
      request: state.pending_action.request,
      hermesOutput: input.output,
      qualityGate: {
        deploymentReadinessReady: false,
        sameEvaluationSet: false,
        productApproved: false
      },
      now
    });
    state.profile_preview = resolution;
    completeNode(state, "profile_curator", now, {
      fallbackUsed: !resolution.accepted,
      errorCodes: resolution.validation_errors.map((item) => item.code)
    });
    state.stage = "hard_filter";
    return state;
  }

  async resolveContentAction(state, input, now) {
    const pending = state.content_review.queue[0];
    if (!pending || pending.request.request_id !== state.pending_action.request.request_id) {
      throw runtimeError("CONTENT_QUEUE_DRIFT", "内容复审队列与等待动作不一致");
    }
    const pool = await readJson(this.poolPath, "内容池");
    const video = normalizeContentPool(pool).items.find((item) => item.video_id === pending.video_id);
    if (!video) throw runtimeError("CONTENT_NOT_FOUND", `找不到内容：${pending.video_id}`);
    const resolution = this.adapters.content_analyst.resolve({
      request: pending.request,
      video,
      hermesOutput: input.output,
      cacheEntries: state.content_review.cache_entries,
      now
    });
    const patchId = resolution.patch
      ? `content-patch-${checksumValue({
          request_id: pending.request.request_id,
          patch: resolution.patch
        }).slice(0, 32)}`
      : null;
    state.content_review.previews.push({
      video_id: pending.video_id,
      request: pending.request,
      accepted: resolution.accepted,
      source: resolution.source,
      patch: resolution.patch,
      patch_id: patchId,
      validation_errors: resolution.validation_errors
    });
    if (resolution.cache_entry) state.content_review.cache_entries.push(resolution.cache_entry);
    state.content_review.queue.shift();
    state.nodes.content_analyst.status = "running";
    state.nodes.content_analyst.fallback_used ||= !resolution.accepted;
    state.nodes.content_analyst.error_codes = uniqueStrings([
      ...state.nodes.content_analyst.error_codes,
      ...resolution.validation_errors.map((item) => item.code)
    ]);
    state.stage = "content_analyst";
    return state;
  }

  async resolveFinalAction(state, input, now) {
    const current = await this.loadCurrentContextForFinal(state);
    const currentSnapshot = this.adapters.recall.run({
      ...current,
      sceneCard: current.sceneCard,
      explicitRequest: state.input.explicit_request,
      targetSize: state.input.target_size,
      requestId: `${state.request_id}_drift_check`,
      referenceTime: state.input.reference_time,
      now
    }).snapshot;
    const resolution = this.adapters.final_curator.resolve({
      request: state.pending_action.request,
      currentSnapshot,
      hermesOutput: input.output,
      now,
      latencyMs: input.latency_ms,
      costUsd: input.cost_usd
    });
    const selectedCandidate = resolution.selected_candidates[0] ?? null;
    state.final = {
      ...resolution,
      selected_candidate: selectedCandidate
    };
    completeNode(state, "final_curator", now, {
      fallbackUsed: !resolution.accepted,
      errorCodes: resolution.validation_errors.map((item) => item.code)
    });
    state.status = resolution.accepted ? "completed" : "degraded";
    state.stage = "completed";
    if (selectedCandidate) await this.ensureFeedbackLedger(state, currentSnapshot, now);
    return state;
  }

  async loadSourceContext(profileId) {
    const [profiles, sceneCards, contentPool, readyPreview, profileSettings] = await Promise.all([
      readProfiles(this.profilePath),
      readJson(this.scenePath, "Scene Card"),
      readJson(this.poolPath, "内容池"),
      this.profilePreviewStore.readLatestUsable(profileId),
      this.profileSettingsStore.read(profileId)
    ]);
    const storedProfile = profiles.find((item) => item.profile_id === profileId) ?? null;
    if (!storedProfile && !readyPreview) {
      throw runtimeError("PROFILE_NOT_FOUND", `找不到用户画像或可用 Hermes 画像：${profileId}`);
    }
    const formalProfile = storedProfile ?? createBootstrapProfile(profileId, { now: this.clock() });
    const profile = applyReadyInsightOverlay(
      formalProfile,
      readyPreview,
      profileSettings,
      { now: this.clock() }
    );
    const feedbackLoad = await loadFeedbackState(this.feedbackStatePath(profile.profile_id), profile.profile_id);
    return {
      profiles,
      profile,
      sourceProfile: profile,
      formalProfile,
      readyPreview,
      profileSettings,
      sceneCards,
      contentPool,
      formalContentPool: contentPool,
      feedbackState: feedbackLoad.state,
      feedbackWarning: feedbackLoad.warning
    };
  }

  async loadEffectiveContext(state) {
    const source = await this.loadSourceContext(state.profile_id);
    const profileSourceMatches = checksumValue(source.profile) === state.source_versions.profile;
    const poolSourceMatches = checksumValue(source.formalContentPool) === state.source_versions.content_pool;
    const profile = profileSourceMatches && state.profile_preview?.accepted
      ? state.profile_preview.profile
      : source.profile;
    const contentPool = applyRuntimeExclusions(poolSourceMatches
      ? applyContentPreviews(source.contentPool, state.content_review.previews)
      : source.contentPool, state.input.exclude_video_ids);
    return {
      ...source,
      profile,
      contentPool,
      sourceDrift: {
        profile: !profileSourceMatches,
        content_pool: !poolSourceMatches,
        scene_cards: checksumValue(source.sceneCards) !== state.source_versions.scene_cards,
        feedback_state: checksumValue(source.feedbackState) !== state.source_versions.feedback_state
      }
    };
  }

  async loadCurrentContextForFinal(state) {
    const source = await this.loadSourceContext(state.profile_id);
    const profileSourceMatches = checksumValue(source.profile) === state.source_versions.profile;
    const poolSourceMatches = checksumValue(source.contentPool) === state.source_versions.content_pool;
    const sceneSourceMatches = checksumValue(source.sceneCards) === state.source_versions.scene_cards;
    const currentConfiguredScene = source.sceneCards.find((item) =>
      item.scene_id === state.scene.scene_card.scene_id
    );
    return {
      ...source,
      sceneCard: sceneSourceMatches || state.scene.scene_card.type === "temporary"
        ? state.scene.scene_card
        : (currentConfiguredScene ?? {
            ...state.scene.scene_card,
            runtime_metadata: {
              ...(state.scene.scene_card.runtime_metadata ?? {}),
              source_scene_removed: true
            }
          }),
      profile: profileSourceMatches && state.profile_preview?.accepted
        ? state.profile_preview.profile
        : source.profile,
      contentPool: applyRuntimeExclusions(poolSourceMatches
        ? applyContentPreviews(source.contentPool, state.content_review.previews)
        : source.contentPool, state.input.exclude_video_ids)
    };
  }

  async ensureFeedbackLedger(state, snapshot, now) {
    const candidates = snapshot.candidates.map((item) => publicLedgerCandidate(item.video));
    const candidateVideoIndex = Object.fromEntries(snapshot.candidates.map((item) => [
      item.video.video_id,
      feedbackVideo(item.video)
    ]));
    const fallbackId = snapshot.deterministic_fallback_candidate_ids[0] ?? null;
    const fallback = fallbackId
      ? candidates.find((item) => item.video_id === fallbackId) ?? null
      : null;
    const ledgerSnapshot = {
      schema_version: "1.1",
      request_id: state.request_id,
      created_at: now,
      expires_at: toIso(new Date(Date.parse(now) + 30 * 60_000)),
      experiment_mode: "production",
      scene: {
        scene_id: state.scene.scene_card.scene_id,
        name: state.scene.scene_card.name,
        short_description: state.scene.scene_card.short_description ?? ""
      },
      profile_id: state.profile_id,
      shared_eligible: {
        count: snapshot.eligible_count,
        hash: snapshot.eligible_snapshot_hash,
        policy_version: snapshot.eligibility_policy
      },
      path_b: { algorithm_version: PRODUCTION_RUNTIME_VERSION, top_10: candidates },
      path_a: { baseline_top_1: fallback, baseline_top_5: candidates.slice(0, 5) },
      candidate_video_index: candidateVideoIndex,
      versions: {
        content_pool: snapshot.input_versions.content_pool,
        profile: snapshot.input_versions.profile,
        feedback_state: snapshot.input_versions.feedback_state,
        scene_card: snapshot.input_versions.scene_card,
        algorithm: PRODUCTION_RUNTIME_VERSION,
        eligibility_policy: snapshot.eligibility_policy,
        reference_time: snapshot.reference_time
      },
      warnings: state.warnings,
      degraded: {
        profile: false,
        feedback_state: false,
        content_pool: false,
        path_a: false,
        path_b: !state.final.accepted
      }
    };
    try {
      await this.ledger.createRequest(ledgerSnapshot);
    } catch (error) {
      if (error.code !== "LEDGER_CONFLICT") throw error;
      await this.ledger.readRequest(state.request_id);
    }
    const selection = state.final.final_selection.selections[0];
    await recordSelectionEvent(this.ledger, {
      request_id: state.request_id,
      event_id: selectionEventId(state.run_id),
      video_id: selection.video_id,
      reason: cleanText(selection.reason ?? selection.rationale ?? state.final.final_selection.rationale)
        || "根据当前候选快照完成受控终选。",
      latency_ms: state.final.telemetry.selection_latency_ms ?? 0
    }, { now });
  }

  feedbackStatePath(profileId) {
    if (!/^[0-9A-Za-z_-]+$/.test(profileId)) throw new TypeError("profile_id 格式无效");
    return join(this.dataDirectory, `.feedback-state.${profileId}.json`);
  }
}

export function publicRun(state) {
  return {
    schema_version: state.schema_version,
    runtime_version: state.runtime_version,
    run_id: state.run_id,
    request_id: state.request_id,
    profile_id: state.profile_id,
    status: state.pending_action ? "awaiting_hermes" : state.status,
    stage: state.stage,
    mode: state.mode,
    created_at: state.created_at,
    updated_at: state.updated_at,
    nodes: structuredClone(state.nodes),
    next_action: state.pending_action ? structuredClone(state.pending_action) : null,
    result: state.final ? {
      accepted: state.final.accepted,
      source: state.final.source,
      fallback_action: state.final.fallback_action,
      selection: state.final.final_selection,
      selected_candidate: state.final.selected_candidate,
      candidate_snapshot: state.final.candidate_snapshot,
      validation_errors: state.final.validation_errors
    } : null,
    profile_preview: state.profile_preview ? {
      accepted: state.profile_preview.accepted,
      source: state.profile_preview.source,
      formal_refresh_allowed: state.profile_preview.formal_refresh_allowed,
      patch_id: state.profile_preview.audit_entry?.patch_id ?? null,
      validation_errors: state.profile_preview.validation_errors
    } : null,
    content_review: {
      queued: state.content_review.queue.length,
      accepted_previews: state.content_review.previews.filter((item) => item.accepted).length,
      rejected_previews: state.content_review.previews.filter((item) => !item.accepted).length
    },
    formal_writes: structuredClone(state.formal_writes),
    warnings: [...state.warnings],
    recovery: state.recovery ?? null
  };
}

function createAction(state, role, request, context = {}) {
  const sequence = Object.keys(state.completed_actions).length + 1;
  return {
    action_id: `act_${state.run_id.slice(4, 20)}_${String(sequence).padStart(2, "0")}`,
    role,
    contract_type: request.output_schema?.properties?.contract_type?.const
      ?? request.output_schema?.title
      ?? role,
    request,
    expires_at: request.response_due_at ?? request.expires_at ?? null,
    context
  };
}

function applyContentPreviews(poolValue, previews = []) {
  const pool = structuredClone(poolValue);
  for (const preview of previews.filter((item) => item.accepted)) {
    const index = pool.items.findIndex((item) => item.video_id === preview.video_id);
    if (index < 0) continue;
    pool.items[index] = applyContentAnalysisPatch(pool.items[index], preview.patch, preview.request);
  }
  return pool;
}

function applyRuntimeExclusions(poolValue, excludedVideoIds = []) {
  if (!Array.isArray(excludedVideoIds) || excludedVideoIds.length === 0) {
    return poolValue;
  }
  const excluded = new Set(excludedVideoIds);
  const pool = structuredClone(poolValue);
  pool.items = (pool.items ?? []).map((item) => excluded.has(item.video_id)
    ? { ...item, availability: "invalid" }
    : item);
  return pool;
}

function mergeSceneCards(sceneCards, sceneCard) {
  return [
    ...sceneCards.filter((item) => item.scene_id !== sceneCard.scene_id),
    sceneCard
  ];
}

function rebaseRuntimeSources(state, context) {
  if (context.sourceDrift.profile && state.profile_preview?.accepted) {
    state.warnings = uniqueStrings([
      ...state.warnings,
      "正式画像在节点间发生变化，本轮不再使用旧画像补丁预览。"
    ]);
  }
  if (context.sourceDrift.content_pool && state.content_review.previews.some((item) => item.accepted)) {
    state.warnings = uniqueStrings([
      ...state.warnings,
      "正式内容池在节点间发生变化，本轮不再使用旧内容补丁预览。"
    ]);
  }
  if (context.sourceDrift.scene_cards && state.scene?.source === "preset") {
    const currentScene = context.sceneCards.find((item) =>
      item.scene_id === state.scene.scene_card.scene_id
    );
    if (!currentScene) {
      throw runtimeError("SCENE_REMOVED_DURING_RUN", "固定场景在运行期间被移除，请新建推荐运行");
    }
    state.scene.scene_card = structuredClone(currentScene);
    state.warnings = uniqueStrings([
      ...state.warnings,
      "固定场景在节点间发生变化，本轮已重新绑定当前 Scene Card。"
    ]);
  }
  state.source_versions = {
    // sourceProfile 是正式画像叠加最新 ready 卷宗/用户标签后的运行时来源；
    // context.profile 还可能包含本轮尚未提交的 ProfilePatch，不能拿来重置来源版本。
    profile: checksumValue(context.sourceProfile),
    content_pool: checksumValue(context.formalContentPool),
    scene_cards: checksumValue(context.sceneCards),
    feedback_state: checksumValue(context.feedbackState)
  };
}

function completeNode(state, node, now, details = {}) {
  state.nodes[node] = {
    ...state.nodes[node],
    status: details.status ?? "succeeded",
    completed_at: now,
    latency_ms: details.latencyMs ?? state.nodes[node].latency_ms ?? 0,
    fallback_used: details.fallbackUsed === true,
    error_codes: uniqueStrings(details.errorCodes ?? state.nodes[node].error_codes)
  };
}

function skipNode(state, node, now, reason) {
  state.nodes[node] = {
    ...state.nodes[node],
    status: "skipped",
    completed_at: now,
    latency_ms: 0,
    fallback_used: false,
    error_codes: [reason]
  };
}

function markRunning(state, node, now) {
  state.nodes[node].status = "running";
  state.nodes[node].started_at ??= now;
  state.nodes[node].attempts += 1;
}

function markWaiting(state, node) {
  state.status = "running";
  state.nodes[node].status = "awaiting_hermes";
}

function publicLedgerCandidate(video) {
  return {
    video_id: video.video_id,
    title: video.title,
    up_name: video.up_name,
    url: video.url,
    duration_seconds: video.duration_seconds,
    reason: "符合当前场景的实时硬约束与联合召回。"
  };
}

function feedbackVideo(video) {
  const fieldConfidence = video.ai_tags?.tagging_metadata?.field_confidence ?? {};
  return {
    video_id: video.video_id,
    up_name: video.up_name,
    ai_tags: {
      topics: [...(video.ai_tags?.topics ?? [])],
      content_types: [...(video.ai_tags?.content_types ?? [])],
      creator_styles: [...(video.ai_tags?.creator_styles ?? [])],
      tagging_metadata: {
        field_confidence: {
          topics: fieldConfidence.topics ?? null,
          content_types: fieldConfidence.content_types ?? null,
          creator_styles: fieldConfidence.creator_styles ?? null
        }
      }
    }
  };
}

function validateStartInput(input) {
  requireFields(input, ["profile_id"]);
  if (!cleanText(input.scene_id) && !cleanText(input.user_description)) {
    throw new TypeError("recommend start 必须提供 scene_id 或 user_description");
  }
  if (cleanText(input.scene_id) && cleanText(input.user_description)) {
    throw new TypeError("scene_id 与 user_description 只能提供一个");
  }
  if (input.mode !== undefined && !["shadow", "formal"].includes(input.mode)) {
    throw new TypeError("mode 只能是 shadow 或 formal");
  }
  if (!Array.isArray(input.profile_evidence_summaries ?? [])) {
    throw new TypeError("profile_evidence_summaries 必须是数组");
  }
  if (input.profile_evidence_batch !== undefined && input.profile_evidence_batch !== null) {
    const errors = validateBehaviorEvidenceBatch(input.profile_evidence_batch);
    if (errors.length > 0) {
      throw new TypeError(`profile_evidence_batch 无效：${errors[0].path}/${errors[0].code}`);
    }
    if (input.profile_evidence_batch.profile_id !== input.profile_id) {
      throw new TypeError("profile_evidence_batch.profile_id 与 profile_id 不一致");
    }
  }
  if (!isPlainObject(input.content_evidence_by_video ?? {})) {
    throw new TypeError("content_evidence_by_video 必须是对象");
  }
}

function normalizeExplicitRequest(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return { summary: value.trim() };
  if (!isPlainObject(value)) throw new TypeError("explicit_request 必须是字符串或对象");
  return structuredClone(value);
}

function normalizeTargetSize(value) {
  if (value === undefined) return 24;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 20 || number > 30) {
    throw new TypeError("target_size 必须是 20 到 30 的整数");
  }
  return number;
}

function normalizeReviewLimit(value) {
  if (value === undefined) return 20;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > 20) {
    throw new TypeError("max_content_reviews 必须是 0 到 20 的整数");
  }
  return number;
}

function normalizeExcludedVideoIds(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 10) {
    throw new TypeError("exclude_video_ids 必须是不超过 10 项的数组");
  }
  const ids = value.map((item) => String(item ?? "").trim());
  if (ids.some((item) => !/^BV[0-9A-Za-z]{10}$/.test(item))) {
    throw new TypeError("exclude_video_ids 包含非法 BVID");
  }
  return [...new Set(ids)];
}

function normalizeFeedbackAction(value) {
  const action = String(value ?? "").trim();
  const aliases = new Map([
    ["show", "shown"],
    ["display", "shown"],
    ["展示", "shown"],
    ["open", "opened"],
    ["打开", "opened"],
    ["play", "played"],
    ["播放", "played"],
    ["喜欢", "like"],
    ["next", "skip"],
    ["换一个", "skip"],
    ["不喜欢", "dislike"],
    ["场景不适配", "not_fit_scene"]
  ]);
  return aliases.get(action) ?? action;
}

function assertPayloadSafe(value) {
  const findings = validateHermesPayloadSafety(value);
  if (findings.length > 0) {
    const first = findings[0];
    throw runtimeError("SENSITIVE_PAYLOAD_REJECTED", `输入包含禁止字段：${first.path}/${first.code}`);
  }
}

async function readJson(path, label) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw runtimeError("DATA_FILE_UNAVAILABLE", `无法读取${label}（${path}）：${error.message}`);
  }
}

function selectionEventId(runId) {
  return `evt_${runId.slice(4)}_selection`.slice(0, 120);
}

function requireFields(value, fields) {
  for (const field of fields) {
    if (!cleanText(value?.[field])) throw new TypeError(`缺少字段：${field}`);
  }
}

function finiteNonNegative(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function countBy(items, field) {
  const output = {};
  for (const item of items) output[item[field] ?? "unknown"] = (output[item[field] ?? "unknown"] ?? 0) + 1;
  return output;
}

function cleanText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function uniqueStrings(values) {
  return [...new Set((values ?? []).filter((item) => typeof item === "string" && item.length > 0))];
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function toIso(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间无效");
  return date.toISOString();
}

function runtimeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export { FORMAL_WRITE_CONFIRMATION };
