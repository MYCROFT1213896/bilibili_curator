import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile
} from "node:fs/promises";
import { dirname, resolve } from "node:path";

export const DATA_AUTHORIZATION_SCHEMA_VERSION = "1.0";
export const DATA_AUTHORIZATION_CONFIRMATION = "AUTHORIZE_CURATOR_DATA_USE";
export const DATA_AUTHORIZATION_REVOKE_CONFIRMATION = "REVOKE_CURATOR_DATA_USE";

export const DATA_SOURCE_NAMES = Object.freeze([
  "watch_history",
  "favorites",
  "follows",
  "likes",
  "project_feedback"
]);

export const HERMES_BEHAVIOR_FIELDS = Object.freeze([
  "evidence_id",
  "source",
  "public_content_id",
  "title",
  "creator_name",
  "category",
  "watched_at",
  "watched_date",
  "duration_seconds",
  "watched_duration_seconds",
  "completion_ratio",
  "repeat_count",
  "explicit_project_feedback",
  "analysis_timezone",
  "temporal_distribution",
  "relationship_id",
  "relation",
  "public_titles"
]);
const DATE_ONLY_HERMES_BEHAVIOR_FIELDS = Object.freeze([
  "evidence_id",
  "source",
  "public_content_id",
  "title",
  "creator_name",
  "category",
  "watched_date",
  "duration_seconds",
  "watched_duration_seconds",
  "completion_ratio",
  "repeat_count",
  "explicit_project_feedback",
  "relationship_id",
  "relation",
  "public_titles"
]);
const LEGACY_HERMES_BEHAVIOR_FIELDS = Object.freeze([
  "evidence_id",
  "source",
  "public_content_id",
  "title",
  "creator_name",
  "category",
  "completion_band",
  "interaction_signals",
  "recency_band",
  "repeat_count",
  "selection_reasons",
  "evidence_strength",
  "rule_confidence"
]);

export function createAuthorizationTemplate(now = new Date()) {
  const grantedAt = toIso(now);
  return {
    schema_version: DATA_AUTHORIZATION_SCHEMA_VERSION,
    profile_ids: ["请填写画像 ID"],
    enabled_sources: ["watch_history", "favorites", "follows", "likes", "project_feedback"],
    hermes_fields: [...HERMES_BEHAVIOR_FIELDS],
    retention_days: {
      source_files_copied_by_project: 0,
      evidence_batches: 30,
      profile_snapshots: 180,
      audit_records: 365
    },
    public_media_evidence: {
      subtitles: false,
      chapters: false,
      audio_summaries: false
    },
    granted_at: grantedAt,
    expires_at: toIso(new Date(Date.parse(grantedAt) + 365 * 86_400_000)),
    purpose: "B站个人内容推荐的真实画像建立、增量维护和严格场景供给复审"
  };
}

export function validateDataAuthorization(value, options = {}) {
  const errors = [];
  if (value?.schema_version !== DATA_AUTHORIZATION_SCHEMA_VERSION) {
    errors.push(finding("schema_version", "invalid_schema_version"));
  }
  validateUniqueAllowlist(value?.profile_ids, "profile_ids", null, errors);
  validateUniqueAllowlist(value?.enabled_sources, "enabled_sources", DATA_SOURCE_NAMES, errors);
  const fields = value?.hermes_fields;
  const supportedFields = [...new Set([
    ...HERMES_BEHAVIOR_FIELDS,
    ...DATE_ONLY_HERMES_BEHAVIOR_FIELDS,
    ...LEGACY_HERMES_BEHAVIOR_FIELDS
  ])];
  validateUniqueAllowlist(fields, "hermes_fields", supportedFields, errors);
  const currentFields = sameStringSet(fields, HERMES_BEHAVIOR_FIELDS);
  const dateOnlyFields = sameStringSet(fields, DATE_ONLY_HERMES_BEHAVIOR_FIELDS);
  const legacyFields = sameStringSet(fields, LEGACY_HERMES_BEHAVIOR_FIELDS);
  if (!currentFields && !dateOnlyFields && !legacyFields) {
    errors.push(finding("hermes_fields", "required_minimized_field_set_mismatch"));
  }
  const retention = value?.retention_days;
  if (!isPlainObject(retention)) {
    errors.push(finding("retention_days", "missing"));
  } else {
    for (const field of [
      "source_files_copied_by_project",
      "evidence_batches",
      "profile_snapshots",
      "audit_records"
    ]) {
      if (!Number.isInteger(retention[field]) || retention[field] < 0 || retention[field] > 3650) {
        errors.push(finding(`retention_days.${field}`, "invalid_retention_days"));
      }
    }
    if (retention.source_files_copied_by_project !== 0) {
      errors.push(finding(
        "retention_days.source_files_copied_by_project",
        "project_must_not_copy_source_files"
      ));
    }
  }
  const media = value?.public_media_evidence;
  if (!isPlainObject(media)) {
    errors.push(finding("public_media_evidence", "missing"));
  } else {
    for (const field of ["subtitles", "chapters", "audio_summaries"]) {
      if (typeof media[field] !== "boolean") {
        errors.push(finding(`public_media_evidence.${field}`, "invalid_boolean"));
      }
    }
  }
  for (const field of ["granted_at", "expires_at"]) {
    if (!isIso(value?.[field])) errors.push(finding(field, "invalid_datetime"));
  }
  if (isIso(value?.granted_at)
    && isIso(value?.expires_at)
    && Date.parse(value.expires_at) <= Date.parse(value.granted_at)) {
    errors.push(finding("expires_at", "must_be_after_granted_at"));
  }
  const purpose = cleanText(value?.purpose, 300);
  if (!purpose) errors.push(finding("purpose", "missing"));
  if (options.now && isIso(value?.expires_at) && Date.parse(value.expires_at) <= new Date(options.now).getTime()) {
    errors.push(finding("expires_at", "already_expired"));
  }
  return uniqueFindings(errors);
}

export async function configureDataAuthorization(path, value, options = {}) {
  if (options.confirm !== DATA_AUTHORIZATION_CONFIRMATION) {
    throw authorizationError(
      "DATA_AUTHORIZATION_CONFIRMATION_REQUIRED",
      `配置真实数据授权必须提供确认词 ${DATA_AUTHORIZATION_CONFIRMATION}`
    );
  }
  const errors = validateDataAuthorization(value, { now: options.now ?? new Date() });
  if (errors.length > 0) {
    const error = authorizationError(
      "INVALID_DATA_AUTHORIZATION",
      `数据授权配置无效：${errors[0].path}/${errors[0].code}`
    );
    error.validation_errors = errors;
    throw error;
  }
  const configuredAt = toIso(options.now ?? new Date());
  const normalized = {
    schema_version: DATA_AUTHORIZATION_SCHEMA_VERSION,
    consent_receipt_id: `consent_${sha256(stableStringify({
      ...value,
      configured_at: configuredAt
    })).slice(0, 24)}`,
    status: "active",
    profile_ids: uniqueStrings(value.profile_ids),
    enabled_sources: uniqueStrings(value.enabled_sources),
    hermes_fields: [...HERMES_BEHAVIOR_FIELDS],
    retention_days: structuredClone(value.retention_days),
    public_media_evidence: structuredClone(value.public_media_evidence),
    purpose: cleanText(value.purpose, 300),
    granted_at: toIso(value.granted_at),
    expires_at: toIso(value.expires_at),
    configured_at: configuredAt,
    revoked_at: null
  };
  await atomicPrivateJson(path, normalized);
  return structuredClone(normalized);
}

export async function loadDataAuthorization(path, options = {}) {
  const absolutePath = resolve(path);
  let value;
  try {
    value = JSON.parse(await readFile(absolutePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      return { exists: false, active: false, path: absolutePath, receipt: null, reason: "not_configured" };
    }
    throw authorizationError("DATA_AUTHORIZATION_CORRUPT", `数据授权记录不可读：${absolutePath}`);
  }
  const errors = validateStoredAuthorization(value);
  if (errors.length > 0) {
    const error = authorizationError(
      "DATA_AUTHORIZATION_CORRUPT",
      `数据授权记录无效：${errors[0].path}/${errors[0].code}`
    );
    error.validation_errors = errors;
    throw error;
  }
  const now = new Date(options.now ?? new Date()).getTime();
  const active = value.status === "active" && Date.parse(value.expires_at) > now;
  return {
    exists: true,
    active,
    path: absolutePath,
    receipt: structuredClone(value),
    reason: active ? null : (value.status === "revoked" ? "revoked" : "expired")
  };
}

export function assertDataUseAllowed(receipt, input = {}, options = {}) {
  const now = new Date(options.now ?? new Date()).getTime();
  if (receipt?.status !== "active") {
    throw authorizationError("DATA_AUTHORIZATION_INACTIVE", "真实数据授权未启用或已撤销");
  }
  if (!Number.isFinite(now) || Date.parse(receipt.expires_at) <= now) {
    throw authorizationError("DATA_AUTHORIZATION_EXPIRED", "真实数据授权已过期");
  }
  const profileId = cleanText(input.profileId, 120);
  if (!profileId || !receipt.profile_ids.includes(profileId)) {
    throw authorizationError("PROFILE_OUTSIDE_AUTHORIZATION", "画像 ID 不在授权范围内");
  }
  const requestedSources = uniqueStrings(input.sources ?? []);
  const forbidden = requestedSources.filter((source) => !receipt.enabled_sources.includes(source));
  if (forbidden.length > 0) {
    throw authorizationError(
      "SOURCE_OUTSIDE_AUTHORIZATION",
      `数据来源不在授权范围内：${forbidden.join(", ")}`
    );
  }
  const requestedFields = uniqueStrings(input.hermesFields ?? []);
  const unauthorizedFields = requestedFields.filter((field) =>
    !(receipt.hermes_fields ?? []).includes(field)
  );
  if (unauthorizedFields.length > 0) {
    throw authorizationError(
      "FIELD_OUTSIDE_AUTHORIZATION",
      `Hermes 字段不在授权范围内：${unauthorizedFields.join(", ")}`
    );
  }
  return true;
}

export async function revokeDataAuthorization(path, options = {}) {
  if (options.confirm !== DATA_AUTHORIZATION_REVOKE_CONFIRMATION) {
    throw authorizationError(
      "DATA_AUTHORIZATION_REVOKE_CONFIRMATION_REQUIRED",
      `撤销真实数据授权必须提供确认词 ${DATA_AUTHORIZATION_REVOKE_CONFIRMATION}`
    );
  }
  const loaded = await loadDataAuthorization(path, { now: options.now });
  if (!loaded.exists) {
    throw authorizationError("DATA_AUTHORIZATION_NOT_FOUND", "没有可撤销的数据授权记录");
  }
  if (loaded.receipt.status === "revoked") {
    return { ...loaded.receipt, duplicate: true };
  }
  const next = {
    ...loaded.receipt,
    status: "revoked",
    revoked_at: toIso(options.now ?? new Date())
  };
  await atomicPrivateJson(path, next);
  return structuredClone(next);
}

function validateStoredAuthorization(value) {
  const errors = validateDataAuthorization(value);
  if (!/^consent_[a-f0-9]{24}$/.test(value?.consent_receipt_id ?? "")) {
    errors.push(finding("consent_receipt_id", "invalid_identifier"));
  }
  if (!["active", "revoked"].includes(value?.status)) errors.push(finding("status", "invalid_status"));
  if (!isIso(value?.configured_at)) errors.push(finding("configured_at", "invalid_datetime"));
  if (value?.revoked_at !== null && !isIso(value?.revoked_at)) {
    errors.push(finding("revoked_at", "invalid_datetime"));
  }
  return uniqueFindings(errors);
}

async function atomicPrivateJson(path, value) {
  const absolutePath = resolve(path);
  const temporaryPath = `${absolutePath}.${process.pid}.tmp`;
  await mkdir(dirname(absolutePath), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600
    });
    await rename(temporaryPath, absolutePath);
    await chmod(absolutePath, 0o600);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

function validateUniqueAllowlist(value, path, allowlist, errors) {
  if (!Array.isArray(value) || value.length === 0) {
    errors.push(finding(path, "non_empty_array_required"));
    return;
  }
  if (value.some((item) => !cleanText(item, 120))) errors.push(finding(path, "invalid_value"));
  if (new Set(value).size !== value.length) errors.push(finding(path, "duplicate_value"));
  if (allowlist && value.some((item) => !allowlist.includes(item))) {
    errors.push(finding(path, "value_outside_allowlist"));
  }
}

function sameStringSet(value, expected) {
  return Array.isArray(value)
    && value.length === expected.length
    && new Set(value).size === value.length
    && value.every((item) => expected.includes(item));
}

function uniqueStrings(values) {
  return [...new Set((values ?? []).map((value) => cleanText(value, 120)).filter(Boolean))];
}

function cleanText(value, maximum) {
  return typeof value === "string" ? value.trim().slice(0, maximum) : "";
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isIso(value) {
  if (typeof value !== "string") return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

function toIso(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间无效");
  return date.toISOString();
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function finding(path, code) {
  return { path, code };
}

function uniqueFindings(values) {
  const seen = new Set();
  return values.filter((item) => {
    const key = `${item.path}/${item.code}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function authorizationError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
