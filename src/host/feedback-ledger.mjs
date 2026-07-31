import {
  createEmptyFeedbackState,
  createVideoState,
  normalizeFeedbackState
} from "../recommendation-core/eligibility.mjs";
import { checksumValue } from "./state-store.mjs";
import { hostError } from "./errors.mjs";

export const HOST_FEEDBACK_SCHEMA_VERSION = "host-feedback.v1";
export const HOST_FEEDBACK_ACTIONS = Object.freeze([
  "shown",
  "played",
  "skip",
  "later",
  "dislike",
  "not_fit_scene"
]);

const MAX_EVENTS = 5000;
const SKIP_ROUNDS = 3;

export class HostFeedbackLedger {
  constructor(stateStore, options = {}) {
    this.stateStore = stateStore;
    this.clock = options.clock ?? (() => new Date());
  }

  async inspect() {
    const active = await this.#readActive();
    return {
      configured: Boolean(active),
      version: active?.version ?? 0,
      event_count: active?.events.length ?? 0,
      tracked_video_count: active ? Object.keys(active.feedback_state.videos).length : 0
    };
  }

  async readState(profileId) {
    const normalizedProfileId = safeIdentifier(profileId, "HOST_PROFILE_ID_INVALID", "画像 ID 格式无效");
    const active = await this.#readActive();
    if (!active) return createEmptyFeedbackState(normalizedProfileId);
    if (active.profile_id !== normalizedProfileId) {
      throw hostError("HOST_FEEDBACK_SCOPE_MISMATCH", "反馈账本与请求画像不一致");
    }
    return normalizeFeedbackState(active.feedback_state, normalizedProfileId);
  }

  async record(input = {}) {
    const event = normalizeEvent(input, this.clock);
    return this.stateStore.withLock("feedback", async () => {
      const current = await this.#readActive();
      const existing = current?.events.find((item) => item.event_id === event.event_id);
      if (existing) {
        if (existing.request_hash !== event.request_hash) {
          throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一反馈事件 ID 对应了不同内容");
        }
        return { version: current.version, event_count: current.events.length, replayed: true };
      }
      const currentVersion = current?.version ?? 0;
      if (event.base_version !== currentVersion) {
        throw hostError("HOST_STATE_VERSION_CONFLICT", "反馈账本基础版本已经变化", {
          details: { expected_base_version: currentVersion, actual_base_version: event.base_version }
        });
      }
      if (current && current.profile_id !== event.profile_id) {
        throw hostError("HOST_FEEDBACK_SCOPE_MISMATCH", "反馈账本不能无声切换画像范围");
      }
      const state = current
        ? normalizeFeedbackState(current.feedback_state, event.profile_id)
        : createEmptyFeedbackState(event.profile_id);
      applyEvent(state, event);
      const next = {
        schema_version: HOST_FEEDBACK_SCHEMA_VERSION,
        version: currentVersion + 1,
        profile_id: event.profile_id,
        updated_at: event.occurred_at,
        events: [...(current?.events ?? []), stripBaseVersion(event)].slice(-MAX_EVENTS),
        feedback_state: state
      };
      await this.stateStore.writeRecord("feedback/active.json", next);
      return { version: next.version, event_count: next.events.length, replayed: false };
    });
  }

  async #readActive() {
    const result = await this.stateStore.readRecord("feedback/active.json", { allowMissing: true });
    return result.value ? validateActive(result.value) : null;
  }
}

function applyEvent(state, event) {
  if (event.action === "shown") {
    state.recommendation_round += 1;
    for (const record of Object.values(state.videos)) {
      if (record.delivery_status === "skipped" && record.skip_remaining > 0) {
        record.skip_remaining -= 1;
        if (record.skip_remaining === 0) record.delivery_status = "available";
      }
    }
  }

  const record = state.videos[event.video_id] ?? createVideoState();
  if (event.action === "shown") {
    record.delivery_status = "recommended";
    record.skip_remaining = 0;
    record.recommendation_count = (record.recommendation_count ?? 0) + 1;
    record.last_recommended_round = state.recommendation_round;
    if (event.scene_id) {
      record.last_recommended_scene = event.scene_id;
      state.last_recommended_by_scene[event.scene_id] = event.video_id;
    }
  } else if (event.action === "played") {
    record.delivery_status = "played";
    record.skip_remaining = 0;
    record.playback_count = (record.playback_count ?? 0) + 1;
  } else if (event.action === "skip") {
    record.delivery_status = "skipped";
    record.skip_remaining = SKIP_ROUNDS;
  } else if (event.action === "later") {
    record.delivery_status = "saved";
    record.skip_remaining = 0;
  } else if (event.action === "dislike") {
    record.content_feedback = "dislike";
  } else if (event.action === "not_fit_scene") {
    record.scene_feedback[event.scene_id] = "not_fit_scene";
  }
  state.videos[event.video_id] = record;
  state.applied_harness_event_ids = [...new Set([
    ...state.applied_harness_event_ids,
    event.event_id
  ])].slice(-MAX_EVENTS);
}

function normalizeEvent(input, clock) {
  const eventId = safeIdentifier(input.event_id, "HOST_EVENT_ID_INVALID", "反馈事件 ID 格式无效");
  const profileId = safeIdentifier(input.profile_id, "HOST_PROFILE_ID_INVALID", "画像 ID 格式无效");
  const videoId = safeIdentifier(input.video_id, "HOST_VIDEO_ID_INVALID", "视频 ID 格式无效");
  if (!HOST_FEEDBACK_ACTIONS.includes(input.action)) {
    throw hostError("HOST_FEEDBACK_ACTION_INVALID", "反馈动作不在 022-A 白名单中");
  }
  const sceneId = input.scene_id === undefined
    ? null
    : safeIdentifier(input.scene_id, "HOST_SCENE_ID_INVALID", "场景 ID 格式无效");
  if (input.action === "not_fit_scene" && !sceneId) {
    throw hostError("HOST_SCENE_ID_REQUIRED", "not_fit_scene 必须提供 scene_id");
  }
  const baseVersion = Number(input.base_version);
  if (!Number.isInteger(baseVersion) || baseVersion < 0) {
    throw hostError("HOST_BASE_VERSION_INVALID", "base_version 必须是非负整数");
  }
  const occurredAt = toIso(input.occurred_at ?? clock());
  const canonical = {
    event_id: eventId,
    profile_id: profileId,
    video_id: videoId,
    action: input.action,
    ...(sceneId ? { scene_id: sceneId } : {}),
    occurred_at: occurredAt
  };
  return {
    ...canonical,
    base_version: baseVersion,
    request_hash: checksumValue(canonical)
  };
}

function stripBaseVersion(event) {
  const { base_version: ignored, ...output } = event;
  void ignored;
  return output;
}

function validateActive(value) {
  if (value?.schema_version !== HOST_FEEDBACK_SCHEMA_VERSION
    || !Number.isInteger(value.version)
    || value.version < 1
    || !Array.isArray(value.events)
    || !value.feedback_state) {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "反馈账本 Schema 不兼容");
  }
  return value;
}

function safeIdentifier(value, code, message) {
  const text = String(value ?? "").trim();
  if (!/^[0-9A-Za-z._-]{1,120}$/.test(text)) throw hostError(code, message);
  return text;
}

function toIso(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw hostError("HOST_TIME_INVALID", "时间格式无效");
  return date.toISOString();
}
