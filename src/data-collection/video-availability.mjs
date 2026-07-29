import { BilibiliApiClient, BilibiliApiError } from "./bilibili-api-client.mjs";

export const VIDEO_AVAILABILITY_STATUS = Object.freeze({
  AVAILABLE: "available",
  UNAVAILABLE: "unavailable",
  UNKNOWN: "unknown"
});

export class VideoAvailabilityChecker {
  constructor(options = {}) {
    this.clock = options.clock ?? (() => new Date());
    this.client = options.client ?? new BilibiliApiClient({
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs ?? 4_000,
      maxRetries: options.maxRetries ?? 0,
      detailIntervalMs: 0
    });
  }

  async check(bvid) {
    if (!/^BV[0-9A-Za-z]{10}$/.test(String(bvid ?? ""))) {
      throw availabilityError("INVALID_BVID", "BVID 格式无效");
    }
    const checkedAt = toIso(this.clock());
    try {
      const detail = await this.client.fetchVideoDetail(bvid);
      if (detail.bvid !== bvid) {
        return result(VIDEO_AVAILABILITY_STATUS.UNAVAILABLE, bvid, checkedAt, {
          code: "BVID_MISMATCH",
          retryable: false
        });
      }
      return result(VIDEO_AVAILABILITY_STATUS.AVAILABLE, bvid, checkedAt, {
        code: "VERIFIED",
        retryable: false
      });
    } catch (error) {
      if (error instanceof BilibiliApiError
        && !error.retryable
        && ["api", "http"].includes(error.kind)) {
        return result(VIDEO_AVAILABILITY_STATUS.UNAVAILABLE, bvid, checkedAt, {
          code: "BILIBILI_REJECTED_VIDEO",
          retryable: false
        });
      }
      return result(VIDEO_AVAILABILITY_STATUS.UNKNOWN, bvid, checkedAt, {
        code: availabilityFailureCode(error),
        retryable: true
      });
    }
  }
}

function result(status, bvid, checkedAt, details) {
  return {
    schema_version: "1.0",
    status,
    bvid,
    checked_at: checkedAt,
    code: details.code,
    retryable: details.retryable
  };
}

function availabilityFailureCode(error) {
  if (error instanceof BilibiliApiError) {
    if (error.kind === "timeout") return "BILIBILI_TIMEOUT";
    if (error.kind === "rate_limited") return "BILIBILI_RATE_LIMITED";
    if (error.kind === "network") return "BILIBILI_NETWORK_ERROR";
    return "BILIBILI_UNVERIFIED";
  }
  return "AVAILABILITY_CHECK_FAILED";
}

function availabilityError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function toIso(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间无效");
  return date.toISOString();
}
