import { checksumValue } from "./state-store.mjs";
import { hostError } from "./errors.mjs";

export const HOST_SETTINGS_SCHEMA_VERSION = "host-settings.v1";
export const DELETE_SETTINGS_CONFIRMATION = "DELETE_HOST_SETTINGS";

export class HostSettingsStore {
  constructor(stateStore, options = {}) {
    this.stateStore = stateStore;
    this.clock = options.clock ?? (() => new Date());
  }

  async inspect() {
    const active = await this.#readActive();
    return summarize(active);
  }

  async buildHardEligibilityContext(profileId) {
    const normalizedProfileId = safeIdentifier(profileId, "HOST_PROFILE_ID_INVALID", "画像 ID 格式无效");
    const active = await this.#readActive();
    if (active && active.profile_id !== normalizedProfileId) {
      throw hostError("HOST_SETTINGS_SCOPE_MISMATCH", "显式设置与请求画像不一致");
    }
    return {
      profile_id: normalizedProfileId,
      blocked_creators: [...(active?.blocked_creators ?? [])]
    };
  }

  async update(input = {}) {
    const normalized = normalizeUpdate(input);
    return this.stateStore.withLock("settings", async () => {
      const current = await this.#readActive();
      if (current?.idempotency_key === normalized.idempotency_key) {
        if (current.request_hash !== normalized.request_hash) {
          throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一幂等键对应了不同的设置请求");
        }
        return { ...summarize(current), replayed: true };
      }
      const currentVersion = current?.version ?? 0;
      const historical = await this.#findPublishedVersionByIdempotencyKey(
        normalized.idempotency_key,
        currentVersion
      );
      if (historical) {
        if (historical.request_hash !== normalized.request_hash) {
          throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一幂等键对应了不同的设置请求");
        }
        return { ...summarize(historical), replayed: true };
      }
      if (normalized.base_version !== currentVersion) {
        throw hostError("HOST_STATE_VERSION_CONFLICT", "设置基础版本已经变化", {
          details: { expected_base_version: currentVersion, actual_base_version: normalized.base_version }
        });
      }
      if (current && current.profile_id !== normalized.profile_id) {
        throw hostError("HOST_SETTINGS_SCOPE_MISMATCH", "显式设置不能无声切换画像范围");
      }
      const next = {
        schema_version: HOST_SETTINGS_SCHEMA_VERSION,
        version: currentVersion + 1,
        profile_id: normalized.profile_id,
        updated_at: toIso(this.clock()),
        blocked_creators: normalized.blocked_creators,
        idempotency_key: normalized.idempotency_key,
        request_hash: normalized.request_hash
      };
      const versionPath = `settings/versions/${String(next.version).padStart(8, "0")}.json`;
      try {
        await this.stateStore.writeImmutableRecord(versionPath, next);
      } catch (error) {
        if (error.code !== "HOST_STATE_VERSION_EXISTS") throw error;
        const existing = (await this.stateStore.readRecord(versionPath, { recover: false })).value;
        if (existing.request_hash !== next.request_hash) throw error;
      }
      await this.stateStore.writeRecord("settings/active.json", next);
      return { ...summarize(next), replayed: false };
    });
  }

  async deletePreview() {
    const active = await this.#readActive();
    const versions = await this.stateStore.listRecordNames("settings/versions");
    return {
      configured: Boolean(active),
      active_version: active?.version ?? 0,
      blocked_creator_count: active?.blocked_creators.length ?? 0,
      version_count: versions.length,
      confirmation: DELETE_SETTINGS_CONFIRMATION
    };
  }

  async delete(input = {}) {
    const baseVersion = nonNegativeInteger(input.base_version, "HOST_BASE_VERSION_INVALID", "base_version 必须是非负整数");
    const idempotencyKey = safeIdentifier(
      input.idempotency_key,
      "HOST_IDEMPOTENCY_KEY_INVALID",
      "幂等键格式无效"
    );
    if (input.confirm !== DELETE_SETTINGS_CONFIRMATION) {
      throw hostError("HOST_DELETE_CONFIRMATION_REQUIRED", `删除设置必须提供确认词 ${DELETE_SETTINGS_CONFIRMATION}`);
    }
    const requestHash = checksumValue({ base_version: baseVersion, confirm: input.confirm });
    return this.stateStore.withLock("settings", async () => {
      const deletion = (await this.stateStore.readRecord("settings/deletion.json", {
        allowMissing: true
      })).value;
      if (deletion?.idempotency_key === idempotencyKey) {
        if (deletion.request_hash !== requestHash) {
          throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一幂等键对应了不同的删除请求");
        }
        return { executed: true, removed_version_count: deletion.removed_version_count, replayed: true };
      }
      const active = await this.#readActive();
      const currentVersion = active?.version ?? 0;
      if (baseVersion !== currentVersion) {
        throw hostError("HOST_STATE_VERSION_CONFLICT", "设置基础版本已经变化", {
          details: { expected_base_version: currentVersion, actual_base_version: baseVersion }
        });
      }
      const versions = await this.stateStore.listRecordNames("settings/versions");
      await this.stateStore.removeRecord("settings/active.json");
      for (const name of versions) await this.stateStore.removeRecord(`settings/versions/${name}`);
      const receipt = {
        schema_version: "host-settings-deletion.v1",
        deleted_at: toIso(this.clock()),
        removed_version_count: versions.length,
        idempotency_key: idempotencyKey,
        request_hash: requestHash
      };
      await this.stateStore.writeRecord("settings/deletion.json", receipt, { preservePrevious: false });
      return { executed: true, removed_version_count: versions.length, replayed: false };
    });
  }

  async #readActive() {
    const result = await this.stateStore.readRecord("settings/active.json", { allowMissing: true });
    return result.value ? validateActive(result.value) : null;
  }

  async #findPublishedVersionByIdempotencyKey(idempotencyKey, activeVersion) {
    const names = await this.stateStore.listRecordNames("settings/versions");
    for (const name of names) {
      const version = Number.parseInt(name.slice(0, -".json".length), 10);
      if (!Number.isInteger(version) || version > activeVersion) continue;
      const value = (await this.stateStore.readRecord(`settings/versions/${name}`, {
        recover: false
      })).value;
      const validated = validateActive(value);
      if (validated.idempotency_key === idempotencyKey) return validated;
    }
    return null;
  }
}

function normalizeUpdate(input) {
  const profileId = safeIdentifier(input.profile_id, "HOST_PROFILE_ID_INVALID", "画像 ID 格式无效");
  const baseVersion = nonNegativeInteger(input.base_version, "HOST_BASE_VERSION_INVALID", "base_version 必须是非负整数");
  const idempotencyKey = safeIdentifier(
    input.idempotency_key,
    "HOST_IDEMPOTENCY_KEY_INVALID",
    "幂等键格式无效"
  );
  if (!Array.isArray(input.blocked_creators)) {
    throw hostError("HOST_SETTINGS_INVALID", "blocked_creators 必须是字符串数组");
  }
  const blockedCreators = [...new Set(input.blocked_creators.map((item) =>
    typeof item === "string" ? item.trim() : ""
  ).filter(Boolean))];
  if (blockedCreators.length > 100 || blockedCreators.some((item) => item.length > 120)) {
    throw hostError("HOST_SETTINGS_INVALID", "屏蔽创作者数量或名称长度超过上限");
  }
  return {
    profile_id: profileId,
    base_version: baseVersion,
    idempotency_key: idempotencyKey,
    blocked_creators: blockedCreators,
    request_hash: checksumValue({ profile_id: profileId, base_version: baseVersion, blocked_creators: blockedCreators })
  };
}

function validateActive(value) {
  if (value?.schema_version !== HOST_SETTINGS_SCHEMA_VERSION
    || !Number.isInteger(value.version)
    || value.version < 1
    || !Array.isArray(value.blocked_creators)) {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "显式设置记录 Schema 不兼容");
  }
  return value;
}

function summarize(active) {
  return {
    configured: Boolean(active),
    version: active?.version ?? 0,
    blocked_creator_count: active?.blocked_creators.length ?? 0,
    ...(active ? { updated_at: active.updated_at } : {})
  };
}

function safeIdentifier(value, code, message) {
  const text = String(value ?? "").trim();
  if (!/^[0-9A-Za-z._-]{1,120}$/.test(text)) throw hostError(code, message);
  return text;
}

function nonNegativeInteger(value, code, message) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw hostError(code, message);
  return number;
}

function toIso(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw hostError("HOST_TIME_INVALID", "时间格式无效");
  return date.toISOString();
}
