import { inspectContentPool } from "../recommendation-core/schema.mjs";
import { checksumValue } from "./state-store.mjs";
import { hostError } from "./errors.mjs";

export const HOST_CONTENT_POOL_SCHEMA_VERSION = "host-content-pool.v1";
export const HOST_CONTENT_STAGING_SCHEMA_VERSION = "host-content-staging.v1";
export const HOST_CONTENT_SOURCE_KINDS = Object.freeze([
  "public_bilibili_api",
  "synthetic_fixture"
]);

const MAX_CONTENT_ITEMS = 2_000;
const PUBLIC_VIDEO_FIELDS = new Set([
  "video_id",
  "title",
  "description",
  "summary",
  "up_name",
  "url",
  "cover_url",
  "source",
  "collection_sources",
  "collected_at",
  "first_collected_at",
  "last_collected_at",
  "published_at",
  "duration_seconds",
  "basic_stats",
  "quality_score",
  "availability",
  "ai_tags",
  "origin",
  "content_kind",
  "is_ad",
  "capture_metadata"
]);
const SENSITIVE_KEY = /(?:^|_)(?:cookie|authorization|token|api_?key|password|secret|uid|sessdata|bili_jct)(?:$|_)/i;
const CREDENTIAL_VALUE = /(?:SESSDATA|bili_jct|access[_-]?token|refresh[_-]?token|authorization|cookie|password)\s*[:=]\s*\S+/i;

export class HostContentStore {
  constructor(stateStore, options = {}) {
    this.stateStore = stateStore;
    this.clock = options.clock ?? (() => new Date());
  }

  async refresh(input = {}) {
    const normalized = normalizeRefresh(input, this.clock);
    return this.stateStore.withLock("content_refresh", async () => {
      const current = await this.#readActive();
      const replay = await this.#findByIdempotency(
        normalized.idempotency_key,
        current?.version ?? 0
      );
      if (replay) {
        if (replay.request_hash !== normalized.request_hash) {
          throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一内容刷新幂等键对应了不同输入");
        }
        return { ...summary(replay), replayed: true };
      }
      const currentVersion = current?.version ?? 0;
      if (normalized.base_version !== currentVersion) {
        throw hostError("HOST_STATE_VERSION_CONFLICT", "内容池基础版本已经变化", {
          details: {
            expected_base_version: currentVersion,
            actual_base_version: normalized.base_version
          }
        });
      }

      const report = inspectContentPool({ items: normalized.items });
      const validationErrors = report.validationErrors;
      const duplicateRows = countDuplicateVideoRows(normalized.items);
      const staging = {
        schema_version: HOST_CONTENT_STAGING_SCHEMA_VERSION,
        staged_at: normalized.generated_at,
        pool_id: normalized.pool_id,
        source_kind: normalized.source_kind,
        base_version: normalized.base_version,
        idempotency_key: normalized.idempotency_key,
        request_hash: normalized.request_hash,
        raw_count: report.rawCount,
        available_count: report.availableCount,
        expired_count: report.expiredCount,
        invalid_count: report.invalidCount,
        duplicate_rows: duplicateRows,
        status: validationErrors.length === 0 && duplicateRows === 0
          ? "validated"
          : "rejected"
      };
      await this.stateStore.writeRecord("content/staging/latest.json", staging);
      if (validationErrors.length > 0) {
        throw hostError("HOST_CONTENT_VALIDATION_FAILED", "staging 内容包含不合法公开视频", {
          details: { invalid_count: validationErrors.length }
        });
      }
      if (duplicateRows > 0) {
        throw hostError("HOST_CONTENT_DUPLICATE_VIDEO", "staging 内容包含重复视频 ID", {
          details: { duplicate_rows: duplicateRows }
        });
      }

      const next = {
        schema_version: HOST_CONTENT_POOL_SCHEMA_VERSION,
        version: currentVersion + 1,
        pool_id: normalized.pool_id,
        source_kind: normalized.source_kind,
        generated_at: normalized.generated_at,
        published_at: toIso(this.clock()),
        idempotency_key: normalized.idempotency_key,
        request_hash: normalized.request_hash,
        raw_count: report.rawCount,
        expired_count: report.expiredCount,
        items: structuredClone(report.items),
        item_order_hash: checksumValue(report.items.map((item) => item.video_id))
      };
      const versionPath = `content/versions/${String(next.version).padStart(8, "0")}.json`;
      try {
        await this.stateStore.writeImmutableRecord(versionPath, next);
      } catch (error) {
        if (error.code !== "HOST_STATE_VERSION_EXISTS") throw error;
        const existing = (await this.stateStore.readRecord(versionPath, { recover: false })).value;
        if (existing.request_hash !== next.request_hash) throw error;
      }
      await this.stateStore.writeRecord("content/active.json", next);
      await this.stateStore.writeRecord("content/staging/latest.json", {
        ...staging,
        status: "published",
        published_version: next.version
      });
      return { ...summary(next), replayed: false };
    });
  }

  async inspect() {
    const active = await this.#readActive();
    const staging = (await this.stateStore.readRecord("content/staging/latest.json", {
      allowMissing: true
    })).value;
    return {
      ...summary(active),
      staging_status: staging?.status ?? "empty",
      ...(staging ? { staging_raw_count: staging.raw_count } : {})
    };
  }

  async getActiveRecord() {
    const active = await this.#readActive();
    if (!active) throw hostError("HOST_CONTENT_UNAVAILABLE", "没有合法 active 内容池");
    return structuredClone(active);
  }

  async #readActive() {
    const result = await this.stateStore.readRecord("content/active.json", {
      allowMissing: true
    });
    return result.value ? validateRecord(result.value) : null;
  }

  async #findByIdempotency(idempotencyKey, activeVersion) {
    const names = await this.stateStore.listRecordNames("content/versions");
    for (const name of names) {
      const version = Number.parseInt(name.slice(0, -".json".length), 10);
      if (!Number.isInteger(version) || version > activeVersion) continue;
      const record = validateRecord((await this.stateStore.readRecord(
        `content/versions/${name}`,
        { recover: false }
      )).value);
      if (record.idempotency_key === idempotencyKey) return record;
    }
    return null;
  }
}

function normalizeRefresh(input, clock) {
  assertNoCredentials(input);
  const baseVersion = Number(input.base_version);
  if (!Number.isInteger(baseVersion) || baseVersion < 0) {
    throw hostError("HOST_BASE_VERSION_INVALID", "base_version 必须是非负整数");
  }
  const idempotencyKey = safeIdentifier(
    input.idempotency_key,
    "HOST_IDEMPOTENCY_KEY_INVALID",
    "内容刷新幂等键格式无效"
  );
  const poolId = safeIdentifier(input.pool_id, "HOST_CONTENT_POOL_ID_INVALID", "内容池 ID 格式无效");
  if (!HOST_CONTENT_SOURCE_KINDS.includes(input.source_kind)) {
    throw hostError("HOST_CONTENT_SOURCE_INVALID", "内容刷新来源不在公开或合成白名单中");
  }
  if (!Array.isArray(input.items) || input.items.length > MAX_CONTENT_ITEMS) {
    throw hostError("HOST_CONTENT_INPUT_INVALID", `items 必须是最多 ${MAX_CONTENT_ITEMS} 条的数组`);
  }
  const items = input.items.map(normalizePublicVideo);
  const generatedAt = toIso(input.generated_at ?? clock());
  const canonical = {
    base_version: baseVersion,
    idempotency_key: idempotencyKey,
    pool_id: poolId,
    source_kind: input.source_kind,
    generated_at: generatedAt,
    items
  };
  return {
    ...canonical,
    request_hash: checksumValue(canonical)
  };
}

function normalizePublicVideo(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw hostError("HOST_CONTENT_INPUT_INVALID", "每个内容项都必须是公开视频对象");
  }
  const extraKeys = Object.keys(value).filter((key) => !PUBLIC_VIDEO_FIELDS.has(key));
  if (extraKeys.length > 0) {
    throw hostError("HOST_CONTENT_FIELD_NOT_ALLOWED", "内容项包含未批准字段", {
      details: { field_count: extraKeys.length }
    });
  }
  for (const [field, maximum] of [["title", 200], ["up_name", 120], ["summary", 2_000]]) {
    if (value[field] !== undefined
      && (typeof value[field] !== "string" || value[field].length > maximum)) {
      throw hostError("HOST_CONTENT_INPUT_INVALID", `公开字段 ${field} 格式或长度无效`);
    }
  }
  return structuredClone(value);
}

function countDuplicateVideoRows(items) {
  const seen = new Set();
  let duplicates = 0;
  for (const item of items) {
    if (!item.video_id || seen.has(item.video_id)) {
      if (seen.has(item.video_id)) duplicates += 1;
      continue;
    }
    seen.add(item.video_id);
  }
  return duplicates;
}

function validateRecord(value) {
  if (value?.schema_version !== HOST_CONTENT_POOL_SCHEMA_VERSION
    || !Number.isInteger(value.version)
    || value.version < 1
    || !Array.isArray(value.items)
    || value.items.some((item) => item?.availability !== "available")) {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "active 内容池记录 Schema 不兼容");
  }
  const report = inspectContentPool({ items: value.items });
  if (report.validationErrors.length > 0
    || countDuplicateVideoRows(value.items) > 0
    || value.item_order_hash !== checksumValue(value.items.map((item) => item.video_id))) {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "active 内容池成员或顺序校验失败");
  }
  return value;
}

function summary(record) {
  if (!record) {
    return {
      configured: false,
      version: 0,
      item_count: 0
    };
  }
  return {
    configured: true,
    version: record.version,
    pool_id: record.pool_id,
    source_kind: record.source_kind,
    item_count: record.items.length,
    raw_count: record.raw_count,
    expired_count: record.expired_count,
    generated_at: record.generated_at,
    published_at: record.published_at,
    item_order_hash: record.item_order_hash
  };
}

function assertNoCredentials(value, path = "$", seen = new Set()) {
  if (!value || typeof value !== "object") {
    if (typeof value === "string" && CREDENTIAL_VALUE.test(value)) {
      throw hostError("HOST_CONTENT_SENSITIVE_INPUT", "内容刷新输入包含凭据样式值");
    }
    return;
  }
  if (seen.has(value)) throw hostError("HOST_CONTENT_INPUT_INVALID", "内容刷新输入不能包含循环引用");
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (SENSITIVE_KEY.test(key)) {
      throw hostError("HOST_CONTENT_SENSITIVE_INPUT", `内容刷新输入包含禁止字段 ${path}.${key}`);
    }
    assertNoCredentials(child, `${path}.${key}`, seen);
  }
  seen.delete(value);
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
