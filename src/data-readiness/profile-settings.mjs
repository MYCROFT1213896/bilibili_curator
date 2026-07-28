import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { migrateProfileToV3 } from "../user-memory/profile-schema.mjs";
import { buildInsightDossier } from "./profile-initializer.mjs";

export const PROFILE_SETTINGS_SCHEMA_VERSION = "1.0";

export class ProfileSettingsStore {
  constructor(directory) {
    this.directory = resolve(directory);
  }

  async read(profileId) {
    const normalizedProfileId = safeIdentifier(profileId);
    try {
      const value = JSON.parse(await readFile(this.pathFor(normalizedProfileId), "utf8"));
      return validateProfileSettings(value, normalizedProfileId);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return emptyProfileSettings(normalizedProfileId);
    }
  }

  async writeManualPreferences(profileId, labels, options = {}) {
    const current = await this.read(profileId);
    const now = toIso(options.now ?? new Date());
    const manualPreferences = normalizeLabels(labels);
    const next = {
      ...current,
      updated_at: now,
      manual_preferences: manualPreferences
    };
    await atomicPrivateJson(this.pathFor(profileId), next);
    return structuredClone(next);
  }

  pathFor(profileId) {
    return join(this.directory, `${safeIdentifier(profileId)}.settings.json`);
  }
}

export function applyReadyInsightOverlay(profileValue, preview, settings, options = {}) {
  const profile = migrateProfileToV3(profileValue, { now: options.now ?? new Date() });
  const manualPreferences = normalizeLabels(settings?.manual_preferences ?? []);
  if (!preview?.insight?.dimensions) {
    return migrateProfileToV3({
      ...profile,
      profile_metadata: {
        ...profile.profile_metadata,
        manual_preferences: manualPreferences
      }
    }, { now: options.now ?? new Date() });
  }
  const dossier = buildInsightDossier(preview.insight);
  return migrateProfileToV3({
    ...profile,
    profile_metadata: {
      ...profile.profile_metadata,
      active_insight_source: preview.status === "awaiting_product_review"
        ? "legacy_ready_preview"
        : "ready_preview",
      active_insight_batch_id: preview.batch_id,
      active_insight_generated_at: preview.generated_at ?? preview.insight.generated_at,
      initial_insight_dossier: dossier,
      manual_preferences: manualPreferences
    }
  }, { now: options.now ?? new Date() });
}

export function normalizeManualPreferences(value) {
  return normalizeLabels(value);
}

function validateProfileSettings(value, expectedProfileId) {
  if (value?.schema_version !== PROFILE_SETTINGS_SCHEMA_VERSION) {
    throw settingsError("INVALID_PROFILE_SETTINGS", "画像设置版本无效");
  }
  if (value?.profile_id !== expectedProfileId) {
    throw settingsError("PROFILE_SETTINGS_SCOPE_MISMATCH", "画像设置与请求画像不一致");
  }
  if (!isIso(value?.updated_at)) {
    throw settingsError("INVALID_PROFILE_SETTINGS", "画像设置更新时间无效");
  }
  return {
    schema_version: PROFILE_SETTINGS_SCHEMA_VERSION,
    profile_id: expectedProfileId,
    updated_at: value.updated_at,
    manual_preferences: normalizeLabels(value.manual_preferences)
  };
}

function emptyProfileSettings(profileId) {
  return {
    schema_version: PROFILE_SETTINGS_SCHEMA_VERSION,
    profile_id: safeIdentifier(profileId),
    updated_at: new Date(0).toISOString(),
    manual_preferences: []
  };
}

function normalizeLabels(value) {
  if (!Array.isArray(value)) {
    throw settingsError("INVALID_MANUAL_PREFERENCES", "自定义偏好必须是字符串数组");
  }
  const labels = [...new Set(value.map((item) =>
    typeof item === "string" ? item.trim().slice(0, 120) : ""
  ).filter(Boolean))];
  if (labels.length > 100) {
    throw settingsError("INVALID_MANUAL_PREFERENCES", "自定义偏好数量超过安全上限");
  }
  return labels;
}

async function atomicPrivateJson(path, value) {
  const absolutePath = resolve(path);
  const temporaryPath = `${absolutePath}.${process.pid}.${createHash("sha256")
    .update(String(Date.now()))
    .digest("hex")
    .slice(0, 8)}.tmp`;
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

function safeIdentifier(value) {
  const text = String(value ?? "").trim();
  if (!/^[0-9A-Za-z_-]{1,120}$/.test(text)) {
    throw settingsError("INVALID_PROFILE_ID", "画像 ID 格式无效");
  }
  return text;
}

function toIso(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间无效");
  return date.toISOString();
}

function isIso(value) {
  if (typeof value !== "string") return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

function settingsError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
