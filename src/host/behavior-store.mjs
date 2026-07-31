import { parseWatchHistory } from "../user-memory/watch-history-parser.mjs";
import { buildMinimalProfileFacts } from "../profile-minimal/index.mjs";
import { checksumValue } from "./state-store.mjs";
import { hostError } from "./errors.mjs";

export const HOST_BEHAVIOR_SCHEMA_VERSION = "host-behavior.v1";
export const HOST_BEHAVIOR_SOURCE_KINDS = Object.freeze([
  "watch_history_export",
  "manual_entry",
  "project_feedback",
  "synthetic_fixture"
]);

const MAX_WATCH_EVENTS = 20_000;
const MAX_SMALL_COLLECTION = 1_000;
const MAX_IMPORT_RECEIPTS = 5_000;
const ALLOWED_INPUT_KEYS = new Set([
  "profile_id",
  "base_version",
  "idempotency_key",
  "authorization",
  "source_id",
  "cursor",
  "watch_history",
  "follows",
  "explicit_preferences",
  "project_feedback",
  "manual_corrections"
]);
const FORBIDDEN_KEY = /(?:cookie|token|password|secret|authorization_header|sessdata|bili_jct|uid|user_id)/i;
const FORBIDDEN_VALUE = /(?:SESSDATA|bili_jct|access[_-]?token|refresh[_-]?token|api[_-]?key|authorization|cookie|password)\s*[:=]\s*\S+/i;
const FEEDBACK_ACTIONS = new Set([
  "like",
  "dislike",
  "skip",
  "later",
  "not_fit_scene",
  "played",
  "shown"
]);

export class HostBehaviorStore {
  constructor(stateStore, options = {}) {
    this.stateStore = stateStore;
    this.clock = options.clock ?? (() => new Date());
  }

  async inspect() {
    const active = await this.#readActive();
    return summarize(active);
  }

  async importIncrement(input = {}) {
    rejectUnexpectedInput(input);
    rejectCredentialMaterial(input);
    const normalized = normalizeImport(input, this.clock);
    return this.stateStore.withLock("behavior", async () => {
      const current = await this.#readActive();
      const receipt = current?.imports.find((item) =>
        item.idempotency_key === normalized.idempotency_key
      );
      if (receipt) {
        if (receipt.request_hash !== normalized.request_hash) {
          throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一幂等键对应了不同的行为导入请求");
        }
        return { ...receipt.result, replayed: true };
      }
      if (current && current.profile_id !== normalized.profile_id) {
        throw hostError("HOST_BEHAVIOR_SCOPE_MISMATCH", "行为事实仓不能无声切换画像范围");
      }
      const previousSource = current?.sources?.[normalized.source_id] ?? null;
      if (previousSource?.cursor === normalized.cursor.next
        && current.imports.some((item) => item.batch_hash === normalized.batch_hash)) {
        return {
          ...summarizeImportResult(current, normalized, {
            status: "no_change",
            imported: emptyCounts(),
            duplicate_count: totalBatchItems(normalized)
          }),
          replayed: false
        };
      }
      const currentVersion = current?.version ?? 0;
      if (normalized.base_version !== currentVersion) {
        throw hostError("HOST_STATE_VERSION_CONFLICT", "行为事实仓基础版本已经变化", {
          details: {
            expected_base_version: currentVersion,
            actual_base_version: normalized.base_version
          }
        });
      }
      const expectedCursor = previousSource?.cursor ?? null;
      if (normalized.cursor.before !== expectedCursor) {
        throw hostError("HOST_BEHAVIOR_CURSOR_CONFLICT", "行为源游标已经变化");
      }

      const merged = mergeCollections(current, normalized);
      const nextVersion = currentVersion + 1;
      const result = summarizeImportResult({
        version: nextVersion,
        profile_id: normalized.profile_id,
        sources: {
          ...(current?.sources ?? {}),
          [normalized.source_id]: {
            source_kind: normalized.authorization.source_kind,
            cursor: normalized.cursor.next,
            updated_at: normalized.imported_at
          }
        },
        watch_history: merged.watch_history,
        follows: merged.follows,
        explicit_preferences: merged.explicit_preferences,
        project_feedback: merged.project_feedback,
        manual_corrections: merged.manual_corrections
      }, normalized, {
        status: merged.total_imported === 0 ? "no_change" : "imported",
        imported: merged.imported,
        duplicate_count: merged.duplicate_count
      });
      const next = {
        schema_version: HOST_BEHAVIOR_SCHEMA_VERSION,
        version: nextVersion,
        profile_id: normalized.profile_id,
        updated_at: normalized.imported_at,
        sources: {
          ...(current?.sources ?? {}),
          [normalized.source_id]: {
            source_kind: normalized.authorization.source_kind,
            cursor: normalized.cursor.next,
            updated_at: normalized.imported_at
          }
        },
        watch_history: merged.watch_history,
        follows: merged.follows,
        explicit_preferences: merged.explicit_preferences,
        project_feedback: merged.project_feedback,
        manual_corrections: merged.manual_corrections,
        imports: [
          ...(current?.imports ?? []),
          {
            idempotency_key: normalized.idempotency_key,
            request_hash: normalized.request_hash,
            batch_hash: normalized.batch_hash,
            result
          }
        ].slice(-MAX_IMPORT_RECEIPTS)
      };
      await this.stateStore.writeRecord("behavior/active.json", next);
      return { ...result, replayed: false };
    });
  }

  async buildFacts(profileId, options = {}) {
    const active = await this.#readActive();
    if (!active) throw hostError("HOST_BEHAVIOR_UNAVAILABLE", "没有可用于画像维护的行为事实");
    if (active.profile_id !== safeIdentifier(profileId, "HOST_PROFILE_ID_INVALID", "画像 ID 格式无效")) {
      throw hostError("HOST_BEHAVIOR_SCOPE_MISMATCH", "行为事实仓与请求画像不一致");
    }
    const referenceAt = toIso(options.referenceAt ?? this.clock());
    const built = buildMinimalProfileFacts({
      reference_at: referenceAt,
      timezone: options.timeZone ?? "Asia/Shanghai",
      watch_history: active.watch_history,
      follows: active.follows,
      explicit_preferences: active.explicit_preferences,
      project_feedback: active.project_feedback,
      manual_corrections: active.manual_corrections
    });
    return {
      behavior_version: active.version,
      profile_id: active.profile_id,
      facts: built.facts,
      facts_digest: built.digest,
      evidence_digest: checksumValue({
        ...built.facts,
        generated_at: null
      }),
      warnings: built.warnings
    };
  }

  async #readActive() {
    const result = await this.stateStore.readRecord("behavior/active.json", {
      allowMissing: true
    });
    return result.value ? validateActive(result.value) : null;
  }
}

function normalizeImport(input, clock) {
  const profileId = safeIdentifier(input.profile_id, "HOST_PROFILE_ID_INVALID", "画像 ID 格式无效");
  const sourceId = safeIdentifier(input.source_id, "HOST_SOURCE_ID_INVALID", "行为源 ID 格式无效");
  const idempotencyKey = safeIdentifier(
    input.idempotency_key,
    "HOST_IDEMPOTENCY_KEY_INVALID",
    "幂等键格式无效"
  );
  const baseVersion = nonNegativeInteger(
    input.base_version,
    "HOST_BASE_VERSION_INVALID",
    "base_version 必须是非负整数"
  );
  const authorization = normalizeAuthorization(input.authorization);
  const cursor = normalizeCursor(input.cursor);
  const watchHistory = normalizeWatchHistory(input.watch_history ?? []);
  const follows = normalizeFollows(input.follows ?? []);
  const explicitPreferences = normalizeStatements(input.explicit_preferences ?? [], "explicit_preferences");
  const projectFeedback = normalizeFeedback(input.project_feedback ?? []);
  const manualCorrections = normalizeStatements(input.manual_corrections ?? [], "manual_corrections");
  const importedAt = toIso(clock());
  const batch = {
    profile_id: profileId,
    source_id: sourceId,
    authorization,
    cursor,
    watch_history: watchHistory,
    follows,
    explicit_preferences: explicitPreferences,
    project_feedback: projectFeedback,
    manual_corrections: manualCorrections
  };
  return {
    ...batch,
    base_version: baseVersion,
    idempotency_key: idempotencyKey,
    imported_at: importedAt,
    batch_hash: checksumValue(batch),
    request_hash: checksumValue({ ...batch, base_version: baseVersion })
  };
}

function normalizeAuthorization(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || value.granted !== true
    || value.purpose !== "profile_maintenance"
    || value.retention !== "host_private_state"
    || !HOST_BEHAVIOR_SOURCE_KINDS.includes(value.source_kind)) {
    throw hostError(
      "HOST_BEHAVIOR_AUTHORIZATION_REQUIRED",
      "行为导入需要明确的画像维护授权、私有保留边界和受支持来源类型"
    );
  }
  return {
    granted: true,
    purpose: "profile_maintenance",
    retention: "host_private_state",
    source_kind: value.source_kind
  };
}

function normalizeCursor(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw hostError("HOST_BEHAVIOR_CURSOR_INVALID", "行为导入必须提供 before/next 游标");
  }
  const before = value.before === null
    ? null
    : safeIdentifier(value.before, "HOST_BEHAVIOR_CURSOR_INVALID", "before 游标格式无效");
  const next = safeIdentifier(value.next, "HOST_BEHAVIOR_CURSOR_INVALID", "next 游标格式无效");
  return { before, next };
}

function normalizeWatchHistory(value) {
  if (!Array.isArray(value)) throw hostError("HOST_BEHAVIOR_INVALID", "watch_history 必须是数组");
  const parsed = parseWatchHistory(value);
  if (parsed.warnings.length > 0) {
    throw hostError("HOST_BEHAVIOR_INVALID", "观看行为中存在无法安全解析的记录", {
      details: { invalid_row_count: parsed.warnings.length }
    });
  }
  return parsed.events.map((event) => ({
    video_id: event.video_id,
    title: event.title,
    up_name: event.up_name,
    category: event.category,
    watched_at: event.watched_at,
    duration_seconds: event.duration_seconds,
    watched_duration_seconds: event.watched_duration_seconds,
    completion_ratio: event.completion_ratio,
    is_liked: event.is_liked,
    is_favorite: event.is_favorite
  }));
}

function normalizeFollows(value) {
  if (!Array.isArray(value)) throw hostError("HOST_BEHAVIOR_INVALID", "follows 必须是数组");
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw hostError("HOST_BEHAVIOR_INVALID", "关注记录必须是对象");
    }
    const creatorName = text(item.creator_name ?? item.name ?? item.up_name, 100);
    if (!creatorName) throw hostError("HOST_BEHAVIOR_INVALID", "关注记录缺少创作者名称");
    return {
      creator_name: creatorName,
      followed_at: optionalIso(item.followed_at),
      public_summary: text(item.public_summary, 240)
    };
  });
}

function normalizeStatements(value, field) {
  if (!Array.isArray(value) || value.length > 100) {
    throw hostError("HOST_BEHAVIOR_INVALID", `${field} 必须是最多 100 条的数组`);
  }
  return value.map((item) => {
    const statement = typeof item === "string"
      ? text(item, 300)
      : text(item?.statement ?? item?.text ?? item?.label, 300);
    if (!statement) throw hostError("HOST_BEHAVIOR_INVALID", `${field} 包含空陈述`);
    return statement;
  });
}

function normalizeFeedback(value) {
  if (!Array.isArray(value) || value.length > 100) {
    throw hostError("HOST_BEHAVIOR_INVALID", "project_feedback 必须是最多 100 条的数组");
  }
  return value.map((item) => {
    if (!item || typeof item !== "object" || !FEEDBACK_ACTIONS.has(item.action)) {
      throw hostError("HOST_BEHAVIOR_INVALID", "项目反馈动作不受支持");
    }
    return {
      action: item.action,
      title: text(item.title, 240),
      creator_name: text(item.creator_name ?? item.up_name, 100),
      category: text(item.category, 80),
      scene_id: text(item.scene_id, 80),
      occurred_at: optionalIso(item.occurred_at)
    };
  });
}

function mergeCollections(current, incoming) {
  const definitions = [
    ["watch_history", MAX_WATCH_EVENTS],
    ["follows", MAX_SMALL_COLLECTION],
    ["explicit_preferences", MAX_SMALL_COLLECTION],
    ["project_feedback", MAX_SMALL_COLLECTION],
    ["manual_corrections", MAX_SMALL_COLLECTION]
  ];
  const output = {};
  const imported = {};
  let duplicateCount = 0;
  for (const [field, maximum] of definitions) {
    const existing = current?.[field] ?? [];
    const seen = new Set(existing.map(itemDigest));
    const additions = [];
    for (const item of incoming[field]) {
      const digest = itemDigest(item);
      if (seen.has(digest)) {
        duplicateCount += 1;
        continue;
      }
      seen.add(digest);
      additions.push(item);
    }
    const combined = [...existing, ...additions];
    if (combined.length > maximum) {
      throw hostError("HOST_BEHAVIOR_LIMIT_EXCEEDED", `行为事实字段 ${field} 超过保留上限`);
    }
    output[field] = field === "watch_history"
      ? combined.sort((left, right) =>
        left.watched_at.localeCompare(right.watched_at)
        || left.video_id.localeCompare(right.video_id))
      : combined;
    imported[field] = additions.length;
  }
  return {
    ...output,
    imported,
    duplicate_count: duplicateCount,
    total_imported: Object.values(imported).reduce((sum, item) => sum + item, 0)
  };
}

function validateActive(value) {
  if (value?.schema_version !== HOST_BEHAVIOR_SCHEMA_VERSION
    || !Number.isInteger(value.version)
    || value.version < 1
    || !value.sources
    || !Array.isArray(value.watch_history)
    || !Array.isArray(value.follows)
    || !Array.isArray(value.explicit_preferences)
    || !Array.isArray(value.project_feedback)
    || !Array.isArray(value.manual_corrections)
    || !Array.isArray(value.imports)) {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "行为事实仓 Schema 不兼容");
  }
  return value;
}

function summarize(active) {
  return {
    configured: Boolean(active),
    version: active?.version ?? 0,
    source_count: active ? Object.keys(active.sources).length : 0,
    watch_event_count: active?.watch_history.length ?? 0,
    follow_count: active?.follows.length ?? 0,
    explicit_preference_count: active?.explicit_preferences.length ?? 0,
    feedback_count: active?.project_feedback.length ?? 0,
    manual_correction_count: active?.manual_corrections.length ?? 0,
    cursors: active
      ? Object.entries(active.sources).sort(([left], [right]) => left.localeCompare(right))
        .map(([source_id, source]) => ({
          source_id,
          source_kind: source.source_kind,
          cursor: source.cursor
        }))
      : []
  };
}

function summarizeImportResult(active, incoming, details) {
  return {
    status: details.status,
    version: active.version,
    source_id: incoming.source_id,
    cursor: incoming.cursor.next,
    imported: details.imported,
    duplicate_count: details.duplicate_count
  };
}

function emptyCounts() {
  return {
    watch_history: 0,
    follows: 0,
    explicit_preferences: 0,
    project_feedback: 0,
    manual_corrections: 0
  };
}

function totalBatchItems(value) {
  return [
    value.watch_history,
    value.follows,
    value.explicit_preferences,
    value.project_feedback,
    value.manual_corrections
  ].reduce((sum, items) => sum + items.length, 0);
}

function itemDigest(value) {
  return checksumValue(value);
}

function rejectUnexpectedInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw hostError("HOST_BEHAVIOR_INVALID", "行为导入输入必须是对象");
  }
  const unexpected = Object.keys(input).filter((key) => !ALLOWED_INPUT_KEYS.has(key));
  if (unexpected.length > 0) {
    throw hostError("HOST_BEHAVIOR_INVALID", "行为导入包含未批准的顶层字段", {
      details: { unexpected_field_count: unexpected.length }
    });
  }
}

function rejectCredentialMaterial(value, seen = new Set()) {
  if (typeof value === "string" && FORBIDDEN_VALUE.test(value)) {
    throw hostError("HOST_BEHAVIOR_SENSITIVE_INPUT", "行为导入包含禁止的身份或凭据内容");
  }
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key)) {
      throw hostError("HOST_BEHAVIOR_SENSITIVE_INPUT", "行为导入包含禁止的身份或凭据字段");
    }
    rejectCredentialMaterial(item, seen);
  }
}

function safeIdentifier(value, code, message) {
  const normalized = String(value ?? "").trim();
  if (!/^[0-9A-Za-z._-]{1,120}$/.test(normalized)) throw hostError(code, message);
  return normalized;
}

function nonNegativeInteger(value, code, message) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw hostError(code, message);
  return number;
}

function text(value, maximum) {
  return typeof value === "string" || typeof value === "number"
    ? String(value).trim().slice(0, maximum)
    : "";
}

function optionalIso(value) {
  if (value === undefined || value === null || value === "") return null;
  return toIso(value);
}

function toIso(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw hostError("HOST_TIME_INVALID", "时间格式无效");
  return date.toISOString();
}
