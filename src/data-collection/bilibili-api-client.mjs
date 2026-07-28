const API_BASE_URL = "https://api.bilibili.com";
export const DEFAULT_HEADERS = Object.freeze({
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126 Safari/537.36",
  Referer: "https://www.bilibili.com/",
  Accept: "application/json"
});

export class BilibiliApiError extends Error {
  constructor(message, options = {}) {
    super(message, { cause: options.cause });
    this.name = "BilibiliApiError";
    this.kind = options.kind ?? "api";
    this.apiCode = options.apiCode ?? null;
    this.retryable = options.retryable ?? false;
    this.endpoint = options.endpoint ?? null;
    this.attempts = options.attempts ?? 1;
  }
}

export class BilibiliApiClient {
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof this.fetchImpl !== "function") throw new TypeError("当前运行环境不支持 fetch");
    this.sleep = options.sleep ?? defaultSleep;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.maxRetries = options.maxRetries ?? 3;
    this.backoffMs = options.backoffMs ?? [2_000, 4_000, 8_000];
    this.popularIntervalMs = options.popularIntervalMs ?? 3_000;
    this.categoryIntervalMs = options.categoryIntervalMs ?? 2_000;
    this.searchIntervalMs = options.searchIntervalMs ?? 1_500;
    this.detailIntervalMs = options.detailIntervalMs ?? 2_000;
    this.headers = { ...DEFAULT_HEADERS, ...(options.headers ?? {}) };
    this.baseUrl = options.baseUrl ?? API_BASE_URL;
  }

  async fetchPopularVideos(pageSize = 50, pageNum = 1) {
    assertIntegerRange(pageSize, 1, 100, "pageSize");
    assertIntegerRange(pageNum, 1, 1000, "pageNum");
    const data = await this.#request("/x/web-interface/popular", { ps: pageSize, pn: pageNum }, this.popularIntervalMs);
    if (!Array.isArray(data?.list)) throw parsingError("热门接口缺少 data.list", "/x/web-interface/popular");
    return data.list.map((video) => normalizeApiVideo(video, { source: "popular" })).filter(Boolean);
  }

  async fetchCategoryVideos(rid, pageSize = 30, pageNum = 1) {
    assertIntegerRange(Number(rid), 1, 10000, "rid");
    assertIntegerRange(pageSize, 1, 100, "pageSize");
    assertIntegerRange(pageNum, 1, 1000, "pageNum");
    const data = await this.#request("/x/web-interface/newlist", {
      rid: Number(rid), pn: pageNum, ps: pageSize, type: 0
    }, this.categoryIntervalMs);
    if (!Array.isArray(data?.archives)) throw parsingError("分区接口缺少 data.archives", "/x/web-interface/newlist");
    return data.archives
      .map((video) => normalizeApiVideo(video, { source: "category", collectionTid: Number(rid) }))
      .filter(Boolean);
  }

  async fetchVideoDetail(bvid) {
    if (!/^BV[0-9A-Za-z]{10}$/.test(bvid ?? "")) throw new TypeError("bvid 格式不正确");
    const data = await this.#request("/x/web-interface/view", { bvid }, this.detailIntervalMs);
    const normalized = normalizeApiVideo(data, { source: "detail" });
    if (!normalized) throw parsingError("视频详情字段不完整", "/x/web-interface/view");
    return normalized;
  }

  async fetchSearchVideos(keyword, pageSize = 20, pageNum = 1) {
    if (typeof keyword !== "string" || !keyword.trim()) throw new TypeError("keyword 不能为空");
    assertIntegerRange(pageSize, 1, 50, "pageSize");
    assertIntegerRange(pageNum, 1, 100, "pageNum");
    const data = await this.#request("/x/web-interface/search/type", {
      search_type: "video",
      keyword: keyword.trim(),
      page: pageNum,
      page_size: pageSize,
      order: "totalrank"
    }, this.searchIntervalMs);
    if (!Array.isArray(data?.result)) throw parsingError("搜索接口缺少 data.result", "/x/web-interface/search/type");
    return data.result
      .map((video) => normalizeSearchVideo(video, { keyword: keyword.trim() }))
      .filter(Boolean);
  }

  async #request(pathname, query, intervalMs) {
    const endpoint = `${pathname}?${new URLSearchParams(query).toString()}`;
    let lastError;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (attempt > 0) await this.sleep(this.backoffMs[Math.min(attempt - 1, this.backoffMs.length - 1)] ?? 0);
      if (intervalMs > 0) await this.sleep(intervalMs);
      try {
        return await this.#fetchOnce(endpoint);
      } catch (error) {
        lastError = classifyError(error, pathname);
        lastError.attempts = attempt + 1;
        if (!lastError.retryable || attempt === this.maxRetries) throw lastError;
      }
    }
    throw lastError;
  }

  async #fetchOnce(endpoint) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("请求超时")), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${endpoint}`, {
        method: "GET",
        headers: this.headers,
        signal: controller.signal
      });
      if (!response?.ok) {
        throw new BilibiliApiError(`B站 API HTTP ${response?.status ?? "unknown"}`, {
          kind: response?.status === 412 ? "rate_limited" : "http",
          retryable: Number(response?.status) >= 500 || [412, 429].includes(response?.status),
          endpoint
        });
      }
      let payload;
      try {
        payload = await response.json();
      } catch (error) {
        throw new BilibiliApiError("B站 API 返回了无法解析的 JSON", {
          kind: "parsing", retryable: true, endpoint, cause: error
        });
      }
      if (!payload || typeof payload !== "object" || !Number.isInteger(payload.code)) {
        throw new BilibiliApiError("B站 API 响应格式不完整", { kind: "parsing", retryable: true, endpoint });
      }
      if (payload.code !== 0) {
        throw new BilibiliApiError(`B站 API 错误 ${payload.code}：${payload.message ?? "未知错误"}`, {
          kind: payload.code === -352 ? "rate_limited" : "api",
          apiCode: payload.code,
          retryable: payload.code === -352 || payload.code === -412,
          endpoint
        });
      }
      return payload.data;
    } catch (error) {
      if (error instanceof BilibiliApiError) throw error;
      if (controller.signal.aborted || error?.name === "AbortError") {
        throw new BilibiliApiError(`B站 API 请求在 ${this.timeoutMs}ms 后超时`, {
          kind: "timeout", retryable: true, endpoint, cause: error
        });
      }
      throw new BilibiliApiError(`B站 API 网络请求失败：${error?.message ?? String(error)}`, {
        kind: "network", retryable: true, endpoint, cause: error
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

export function normalizeApiVideo(video, context = {}) {
  if (!video || typeof video !== "object" || !/^BV[0-9A-Za-z]{10}$/.test(video.bvid ?? "")) return null;
  const owner = video.owner ?? {};
  return {
    bvid: video.bvid,
    aid: Number(video.aid) || null,
    title: cleanText(video.title),
    description: cleanText(video.desc),
    owner: { mid: Number(owner.mid) || null, name: cleanText(owner.name) },
    pic: normalizeImageUrl(video.pic),
    duration: normalizeDuration(video.duration),
    tid: Number(video.tid) || null,
    tname: cleanText(video.tname),
    pubdate: Number(video.pubdate) || null,
    stat: normalizeStats(video.stat),
    source: context.source ?? "unknown",
    collection_tid: context.collectionTid ?? null
  };
}

let defaultClient;

export function fetchPopularVideos(pageSize, pageNum) {
  defaultClient ??= new BilibiliApiClient();
  return defaultClient.fetchPopularVideos(pageSize, pageNum);
}

export function fetchCategoryVideos(rid, pageSize, pageNum) {
  defaultClient ??= new BilibiliApiClient();
  return defaultClient.fetchCategoryVideos(rid, pageSize, pageNum);
}

export function fetchVideoDetail(bvid) {
  defaultClient ??= new BilibiliApiClient();
  return defaultClient.fetchVideoDetail(bvid);
}

export function fetchSearchVideos(keyword, pageSize, pageNum) {
  defaultClient ??= new BilibiliApiClient();
  return defaultClient.fetchSearchVideos(keyword, pageSize, pageNum);
}

export function normalizeSearchVideo(video, context = {}) {
  if (!video || typeof video !== "object" || !/^BV[0-9A-Za-z]{10}$/.test(video.bvid ?? "")) return null;
  return {
    bvid: video.bvid,
    aid: Number(video.aid) || null,
    title: cleanText(video.title),
    description: cleanText(video.description ?? video.desc),
    owner: {
      mid: Number(video.mid ?? video.uid) || null,
      name: cleanText(video.author ?? video.uname)
    },
    pic: normalizeImageUrl(video.pic ?? video.cover),
    duration: normalizeDuration(video.duration),
    tid: Number(video.typeid) || null,
    tname: cleanText(video.typename ?? video.cate_name),
    pubdate: Number(video.pubdate ?? video.senddate) || null,
    stat: {
      views: Math.max(0, Number(video.play) || 0),
      likes: Math.max(0, Number(video.like) || 0),
      favorites: Math.max(0, Number(video.favorites) || 0),
      coins: 0,
      replies: Math.max(0, Number(video.video_review ?? video.review) || 0),
      shares: 0
    },
    source: "strict_supply",
    collection_tid: null,
    supply_keyword: context.keyword ?? null
  };
}

function normalizeStats(stat = {}) {
  return {
    views: Math.max(0, Number(stat.view ?? stat.vv) || 0),
    likes: Math.max(0, Number(stat.like) || 0),
    favorites: Math.max(0, Number(stat.favorite) || 0),
    coins: Math.max(0, Number(stat.coin) || 0),
    replies: Math.max(0, Number(stat.reply) || 0),
    shares: Math.max(0, Number(stat.share) || 0)
  };
}

function normalizeDuration(value) {
  if (Number.isFinite(value)) return Math.max(0, Math.round(value));
  if (typeof value !== "string") return 0;
  const parts = value.split(":").map(Number);
  if (parts.some((part) => !Number.isFinite(part))) return 0;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

function normalizeImageUrl(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  if (value.startsWith("//")) return `https:${value}`;
  return value.replace(/^http:\/\//i, "https://");
}

function cleanText(value) {
  return String(value ?? "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
}

function classifyError(error, endpoint) {
  if (error instanceof BilibiliApiError) return error;
  return new BilibiliApiError(error?.message ?? String(error), {
    kind: "unknown", retryable: false, endpoint, cause: error
  });
}

function parsingError(message, endpoint) {
  return new BilibiliApiError(message, { kind: "parsing", retryable: false, endpoint });
}

function assertIntegerRange(value, minimum, maximum, name) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(`${name} 必须是 ${minimum}-${maximum} 的整数`);
  }
}

function defaultSleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
