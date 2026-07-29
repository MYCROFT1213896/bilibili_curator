import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { VideoAvailabilityChecker, VIDEO_AVAILABILITY_STATUS } from "../data-collection/video-availability.mjs";
import { ProductionRuntime, checksumValue } from "../production-runtime/index.mjs";
import { ApiRequestStore } from "./request-store.mjs";

const FEEDBACK_TYPES = new Set([
  "like", "dislike_topic", "already_heard", "too_long",
  "too_short", "visual_dependent", "skip"
]);

export class RecommendationService {
  constructor(options = {}) {
    this.rootDirectory = resolve(options.rootDirectory ?? process.cwd());
    this.stateDirectory = resolve(
      options.stateDirectory ?? join(this.rootDirectory, ".runtime/production")
    );
    this.runtime = options.runtime ?? new ProductionRuntime({
      rootDirectory: this.rootDirectory,
      dataDirectory: options.dataDirectory,
      stateDirectory: this.stateDirectory,
      profilePath: options.profilePath,
      scenePath: options.scenePath,
      poolPath: options.poolPath,
      gatePath: options.gatePath,
      clock: options.clock
    });
    this.availabilityChecker = options.availabilityChecker
      ?? new VideoAvailabilityChecker({ clock: options.clock });
    this.requestStore = options.requestStore
      ?? new ApiRequestStore(join(this.stateDirectory, "api-requests"));
    this.clock = options.clock ?? (() => new Date());
    this.deadlineMs = positiveInteger(options.deadlineMs, 20_000, "deadlineMs");
    this.maxAvailabilityAttempts = integerRange(
      options.maxAvailabilityAttempts,
      3,
      1,
      3,
      "maxAvailabilityAttempts"
    );
    this.inFlight = new Map();
  }

  async recommend(value = {}) {
    const input = validateRecommendInput(value);
    const existingPromise = this.inFlight.get(input.request_id);
    if (existingPromise) return { ...(await existingPromise), duplicate: true };
    const operation = this.#recommendOnce(input);
    this.inFlight.set(input.request_id, operation);
    try {
      return await operation;
    } finally {
      this.inFlight.delete(input.request_id);
    }
  }

  async feedback(value = {}) {
    const input = validateFeedbackInput(value);
    const runId = runIdFromRecommendationId(input.recommendation_id);
    const run = await this.runtime.inspect(runId);
    if (run.profile_id !== input.profile_id) {
      throw serviceError("PROFILE_RECOMMENDATION_MISMATCH", "推荐记录不属于该用户画像");
    }
    const result = await this.runtime.recordFeedback({
      run_id: runId,
      event_id: input.event_id,
      action: input.type
    });
    return {
      ok: true,
      status: result.status === "duplicate" ? "duplicate" : "accepted",
      event_id: input.event_id,
      recommendation_id: input.recommendation_id,
      type: result.action,
      applied: result.status !== "duplicate"
    };
  }

  async #recommendOnce(input) {
    const requestHash = checksumValue({
      profile_id: input.profile_id,
      scene_id: input.scene_id,
      explicit_request: input.explicit_request
    });
    const stored = await this.requestStore.read(input.request_id);
    if (stored) {
      if (stored.request_hash !== requestHash) {
        throw serviceError("REQUEST_ID_CONFLICT", "request_id 已用于不同的推荐请求");
      }
      return { ...structuredClone(stored.response), duplicate: true };
    }

    const startedAt = this.clock().getTime();
    const deadlineAt = startedAt + this.deadlineMs;
    const traceId = `trc_${sha256(input.request_id).slice(0, 24)}`;
    const excludedVideoIds = [];
    let lastAvailability = null;

    for (let attempt = 0; attempt < this.maxAvailabilityAttempts; attempt += 1) {
      if (this.clock().getTime() >= deadlineAt) {
        return this.#persistResponse(input, requestHash, noSuitableResponse({
          traceId,
          code: "REQUEST_DEADLINE_EXCEEDED",
          retryable: true,
          availability: lastAvailability
        }));
      }

      let run = await this.runtime.start({
        profile_id: input.profile_id,
        scene_id: input.scene_id,
        mode: "shadow",
        request_id: runtimeRequestId(input.request_id, attempt),
        explicit_request: input.explicit_request,
        exclude_video_ids: excludedVideoIds,
        max_content_reviews: 0
      });
      if (run.status === "awaiting_hermes") {
        if (run.next_action?.role !== "final_curator") {
          throw serviceError(
            "UNSUPPORTED_RUNTIME_ACTION",
            `MVP 接口不能自动处理节点：${run.next_action?.role ?? "unknown"}`
          );
        }
        run = await this.runtime.continue({
          run_id: run.run_id,
          action_id: run.next_action.action_id,
          role: "final_curator",
          output: {}
        });
      }

      const candidate = run.result?.selected_candidate ?? null;
      if (!candidate) {
        return this.#persistResponse(input, requestHash, noSuitableResponse({
          traceId,
          code: "NO_ELIGIBLE_CANDIDATE",
          retryable: false,
          availability: lastAvailability
        }));
      }

      if (this.clock().getTime() >= deadlineAt) {
        return this.#persistResponse(input, requestHash, noSuitableResponse({
          traceId,
          code: "REQUEST_DEADLINE_EXCEEDED",
          retryable: true,
          availability: lastAvailability
        }));
      }

      lastAvailability = await this.availabilityChecker.check(candidate.video_id);
      if (this.clock().getTime() >= deadlineAt) {
        return this.#persistResponse(input, requestHash, noSuitableResponse({
          traceId,
          code: "REQUEST_DEADLINE_EXCEEDED",
          retryable: true,
          availability: lastAvailability
        }));
      }
      if (lastAvailability.status === VIDEO_AVAILABILITY_STATUS.UNKNOWN) {
        return this.#persistResponse(input, requestHash, noSuitableResponse({
          traceId,
          code: lastAvailability.code,
          retryable: true,
          availability: lastAvailability
        }));
      }
      if (lastAvailability.status === VIDEO_AVAILABILITY_STATUS.UNAVAILABLE) {
        excludedVideoIds.push(candidate.video_id);
        continue;
      }

      const recommendationId = recommendationIdFromRunId(run.run_id);
      await this.runtime.recordFeedback({
        run_id: run.run_id,
        event_id: deliveryEventId(input.request_id),
        action: "shown"
      });
      const selection = run.result.selection?.selections?.[0] ?? null;
      return this.#persistResponse(input, requestHash, {
        ok: true,
        status: run.result.accepted ? "success" : "degraded",
        recommendation: {
          recommendation_id: recommendationId,
          title: candidate.title,
          bvid: candidate.video_id,
          url: candidate.url,
          duration_seconds: candidate.duration_seconds,
          reason: cleanText(selection?.reason ?? selection?.rationale)
            || "符合当前场景硬约束，并通过实时可用性验证。"
        },
        trace_id: traceId,
        fallback_used: !run.result.accepted,
        availability: publicAvailability(lastAvailability)
      });
    }

    return this.#persistResponse(input, requestHash, noSuitableResponse({
      traceId,
      code: "ALL_CHECKED_CANDIDATES_UNAVAILABLE",
      retryable: false,
      availability: lastAvailability
    }));
  }

  async #persistResponse(input, requestHash, response) {
    const record = {
      schema_version: "1.0",
      request_id: input.request_id,
      profile_id: input.profile_id,
      request_hash: requestHash,
      completed_at: toIso(this.clock()),
      response
    };
    try {
      await this.requestStore.create(record);
      return response;
    } catch (error) {
      if (error.code !== "API_REQUEST_ALREADY_EXISTS") throw error;
      const stored = await this.requestStore.read(input.request_id);
      if (!stored || stored.request_hash !== requestHash) {
        throw serviceError("REQUEST_ID_CONFLICT", "request_id 已用于不同的推荐请求");
      }
      return { ...structuredClone(stored.response), duplicate: true };
    }
  }
}

export { FEEDBACK_TYPES };

function validateRecommendInput(value) {
  assertPlainObject(value, "推荐请求");
  assertOnlyKeys(value, ["request_id", "profile_id", "scene_id", "explicit_request"]);
  return {
    request_id: identifier(value.request_id, "request_id", /^req_[0-9A-Za-z-]{6,100}$/),
    profile_id: identifier(value.profile_id, "profile_id", /^[0-9A-Za-z_-]{1,120}$/),
    scene_id: identifier(value.scene_id, "scene_id", /^[0-9A-Za-z_-]{1,120}$/),
    explicit_request: normalizeExplicitRequest(value.explicit_request)
  };
}

function validateFeedbackInput(value) {
  assertPlainObject(value, "反馈请求");
  assertOnlyKeys(value, ["event_id", "profile_id", "recommendation_id", "type"]);
  const type = cleanText(value.type);
  if (!FEEDBACK_TYPES.has(type)) {
    throw serviceError("INVALID_FEEDBACK_TYPE", `不支持的反馈类型：${type || "<空>"}`);
  }
  return {
    event_id: identifier(value.event_id, "event_id", /^[0-9A-Za-z_-]{6,120}$/),
    profile_id: identifier(value.profile_id, "profile_id", /^[0-9A-Za-z_-]{1,120}$/),
    recommendation_id: identifier(
      value.recommendation_id,
      "recommendation_id",
      /^rec_[0-9A-Za-z-]{6,100}$/
    ),
    type
  };
}

function noSuitableResponse({ traceId, code, retryable, availability }) {
  return {
    ok: true,
    status: "no_suitable_video",
    recommendation: null,
    reason_code: code,
    retryable,
    trace_id: traceId,
    fallback_used: true,
    ...(availability ? { availability: publicAvailability(availability) } : {})
  };
}

function publicAvailability(value) {
  return {
    status: value.status,
    checked_at: value.checked_at,
    code: value.code
  };
}

function runtimeRequestId(requestId, attempt) {
  return `req_api-${sha256(`${requestId}:${attempt}`).slice(0, 32)}`;
}

function deliveryEventId(requestId) {
  return `evt_${sha256(`${requestId}:shown`).slice(0, 32)}_shown`;
}

function recommendationIdFromRunId(runId) {
  return `rec_${String(runId).slice(4)}`;
}

function runIdFromRecommendationId(recommendationId) {
  return `run_${recommendationId.slice(4)}`;
}

function normalizeExplicitRequest(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") {
    const text = value.trim();
    if (text.length > 280) throw serviceError("INVALID_EXPLICIT_REQUEST", "explicit_request 最多 280 字");
    return text || null;
  }
  throw serviceError("INVALID_EXPLICIT_REQUEST", "explicit_request 必须是字符串");
}

function assertOnlyKeys(value, keys) {
  const allowed = new Set(keys);
  const unexpected = Object.keys(value).find((key) => !allowed.has(key));
  if (unexpected) throw serviceError("UNKNOWN_FIELD", `不支持的字段：${unexpected}`);
}

function assertPlainObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw serviceError("INVALID_REQUEST", `${label}必须是 JSON 对象`);
  }
}

function identifier(value, field, pattern) {
  const text = cleanText(value);
  if (!pattern.test(text)) throw serviceError("INVALID_IDENTIFIER", `${field} 格式无效`);
  return text;
}

function positiveInteger(value, fallback, field) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) {
    throw new TypeError(`${field} 必须是正整数`);
  }
  return number;
}

function integerRange(value, fallback, minimum, maximum, field) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw new TypeError(`${field} 必须是 ${minimum} 到 ${maximum} 的整数`);
  }
  return number;
}

function cleanText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function toIso(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间无效");
  return date.toISOString();
}

function serviceError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
