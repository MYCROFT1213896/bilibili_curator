import { constants } from "node:fs";
import { appendFile, mkdir, open, readFile, readdir, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const REQUEST_ID_PATTERN = /^req_[0-9A-Za-z-]+$/;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export class RequestLedger {
  constructor(rootDirectory) {
    this.rootDirectory = resolve(rootDirectory);
    this.requestsDirectory = join(this.rootDirectory, "requests");
    this.eventsDirectory = join(this.rootDirectory, "events");
  }

  async createRequest(snapshot) {
    assertRequestId(snapshot?.request_id);
    await Promise.all([
      mkdir(this.requestsDirectory, { recursive: true, mode: 0o700 }),
      mkdir(this.eventsDirectory, { recursive: true, mode: 0o700 })
    ]);
    const path = this.requestPath(snapshot.request_id);
    let handle;
    try {
      handle = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      await handle.writeFile(`${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
      await handle.sync();
    } catch (error) {
      if (error.code === "EEXIST") throw new LedgerConflictError(`request_id 已存在：${snapshot.request_id}`);
      throw error;
    } finally {
      await handle?.close();
    }
    return { status: "created", path };
  }

  async readRequest(requestId) {
    assertRequestId(requestId);
    try {
      return JSON.parse(await readFile(this.requestPath(requestId), "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") throw new LedgerNotFoundError(`找不到 request_id：${requestId}`);
      if (error instanceof SyntaxError) throw new Error(`请求快照损坏：${requestId}`);
      throw error;
    }
  }

  async readEvents(requestId) {
    assertRequestId(requestId);
    try {
      const content = await readFile(this.eventPath(requestId), "utf8");
      return content.split("\n").filter(Boolean).map((line, index) => {
        try {
          return JSON.parse(line);
        } catch {
          throw new Error(`事件日志损坏：${requestId} 第 ${index + 1} 行`);
        }
      });
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }

  async appendEvent(requestId, event, options = {}) {
    const request = options.request ?? await this.readRequest(requestId);
    const events = options.events ?? await this.readEvents(requestId);
    const validation = this.validateEventAppend(request, events, event);
    if (validation.status === "duplicate") return validation;
    await mkdir(dirname(this.eventPath(requestId)), { recursive: true, mode: 0o700 });
    await appendFile(this.eventPath(requestId), `${JSON.stringify(event)}\n`, { encoding: "utf8", mode: 0o600, flag: "a" });
    return { status: "appended", event };
  }

  validateEventAppend(request, events, event) {
    assertEvent(event);
    const existing = events.find((item) => item.event_id === event.event_id);
    if (existing) {
      if (stableStringify(existing) !== stableStringify(event)) {
        throw new LedgerConflictError(`event_id 已存在但内容不同：${event.event_id}`);
      }
      return { status: "duplicate", event: existing };
    }
    validateEventWindow(request, event);
    validateTerminalConflict(events, event);
    return { status: "ready", event };
  }

  async listRequestIds() {
    try {
      return (await readdir(this.requestsDirectory))
        .filter((name) => name.endsWith(".json"))
        .map((name) => name.slice(0, -5))
        .filter((requestId) => REQUEST_ID_PATTERN.test(requestId))
        .sort();
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }

  async removeRawRequest(requestId) {
    assertRequestId(requestId);
    await Promise.all([
      rm(this.requestPath(requestId), { force: true }),
      rm(this.eventPath(requestId), { force: true })
    ]);
  }

  async requestFileMode(requestId) {
    return (await stat(this.requestPath(requestId))).mode & 0o777;
  }

  requestPath(requestId) {
    assertRequestId(requestId);
    return join(this.requestsDirectory, `${requestId}.json`);
  }

  eventPath(requestId) {
    assertRequestId(requestId);
    return join(this.eventsDirectory, `${requestId}.jsonl`);
  }
}

export class LedgerConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = "LedgerConflictError";
    this.code = "LEDGER_CONFLICT";
  }
}

export class LedgerNotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = "LedgerNotFoundError";
    this.code = "LEDGER_NOT_FOUND";
  }
}

function validateEventWindow(request, event) {
  const occurredAt = new Date(event.occurred_at).getTime();
  const expiresAt = new Date(request.expires_at).getTime();
  const createdAt = new Date(request.created_at).getTime();
  if (occurredAt < createdAt) throw new LedgerConflictError("事件时间不能早于请求创建时间");
  if (event.type === "selection" || event.type === "delivery") {
    if (occurredAt > expiresAt) throw new LedgerConflictError("请求的 30 分钟选择有效期已过");
  } else if (event.type === "feedback" && occurredAt > createdAt + SEVEN_DAYS_MS) {
    throw new LedgerConflictError("请求的 7 天反馈补录期已过");
  }
}

function validateTerminalConflict(events, event) {
  if (event.type === "selection") {
    const delivery = events.find((item) => item.type === "delivery");
    if (delivery) throw new LedgerConflictError("该请求已经记录最终展示，不能再追加 Hermes 终选");
    const terminal = events.find((item) => item.type === "selection" && item.valid !== false);
    if (terminal) throw new LedgerConflictError("该请求已经记录合法 Hermes 终选");
  }
  if (event.type === "delivery") {
    const terminal = events.find((item) => item.type === "delivery");
    if (terminal) throw new LedgerConflictError("该请求已经记录最终展示结果");
  }
  if (event.type === "feedback" && event.action === "unknown") {
    const terminal = events.find((item) => item.type === "feedback" && ["opened", "played", "confirmed", "unknown"].includes(item.action));
    if (terminal) throw new LedgerConflictError("该请求已经形成接受或 unknown 终态");
  }
  if (event.type === "feedback" && ["opened", "played", "confirmed"].includes(event.action)) {
    const terminal = events.find((item) => item.type === "feedback" && item.action === "unknown");
    if (terminal) throw new LedgerConflictError("该请求已标为 unknown，不能写入冲突的 accepted 终态");
  }
}

function assertRequestId(value) {
  if (!REQUEST_ID_PATTERN.test(String(value ?? ""))) throw new TypeError("request_id 格式无效");
}

function assertEvent(event) {
  if (!event || typeof event !== "object") throw new TypeError("事件必须是对象");
  if (!/^[0-9A-Za-z_-]{6,120}$/.test(String(event.event_id ?? ""))) throw new TypeError("event_id 格式无效");
  if (!["selection", "delivery", "feedback"].includes(event.type)) throw new TypeError(`不支持的事件类型：${event.type}`);
  if (Number.isNaN(new Date(event.occurred_at).getTime())) throw new TypeError("occurred_at 必须是有效时间");
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
