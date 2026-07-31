import {
  assertMinimalProfile,
  minimalProfileJsonSchema
} from "../profile-minimal/index.mjs";
import { checksumValue } from "./state-store.mjs";
import { hostError } from "./errors.mjs";

export const HOST_PROFILE_SCHEMA_VERSION = "host-profile.v1";
export const HOST_PROFILE_PREPARE_SCHEMA_VERSION = "host-profile-prepare.v1";
export const HOST_PROFILE_PROPOSAL_SCHEMA_VERSION = "host-profile-proposal.v1";
export const HOST_PROFILE_PROMPT_VERSION = "task-022b-minimal-profile-v1";
export const DELETE_PROFILE_CONFIRMATION = "DELETE_HOST_PROFILE";

const PROFILE_TTL_MS = 30 * 60_000;
const PROPOSAL_MODES = Object.freeze(["initial", "update", "no_change", "correction"]);

export class HostProfileStore {
  constructor(stateStore, behaviorStore, options = {}) {
    this.stateStore = stateStore;
    this.behaviorStore = behaviorStore;
    this.clock = options.clock ?? (() => new Date());
  }

  async prepare(input = {}) {
    const profileId = safeIdentifier(input.profile_id, "HOST_PROFILE_ID_INVALID", "画像 ID 格式无效");
    const requestId = safeIdentifier(input.request_id, "HOST_REQUEST_ID_INVALID", "请求 ID 格式无效");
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
    const now = toIso(input.now ?? this.clock());
    const expiresAt = toIso(input.expires_at ?? new Date(Date.parse(now) + PROFILE_TTL_MS));
    if (Date.parse(expiresAt) <= Date.parse(now)
      || Date.parse(expiresAt) - Date.parse(now) > PROFILE_TTL_MS) {
      throw hostError("HOST_REQUEST_EXPIRY_INVALID", "画像维护请求有效期必须在 30 分钟内");
    }
    return this.stateStore.withLock(`profile_prepare_${requestId}`, async () => {
      const directory = `selections/${requestId}`;
      await this.stateStore.ensureDirectory(directory);
      const path = `${directory}/profile-prepare.json`;
      const existing = (await this.stateStore.readRecord(path, { allowMissing: true })).value;
      const active = await this.#readActive();
      const factsResult = await this.behaviorStore.buildFacts(profileId, { referenceAt: now });
      const requestHash = checksumValue({
        profile_id: profileId,
        base_version: baseVersion,
        behavior_version: factsResult.behavior_version,
        facts_digest: factsResult.facts_digest,
        idempotency_key: idempotencyKey
      });
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一画像请求 ID 对应了不同准备输入");
        }
        return { ...publicPrepare(existing), replayed: true };
      }
      const currentVersion = active?.version ?? 0;
      if (baseVersion !== currentVersion) {
        throw hostError("HOST_STATE_VERSION_CONFLICT", "画像基础版本已经变化", {
          details: {
            expected_base_version: currentVersion,
            actual_base_version: baseVersion
          }
        });
      }
      if (active && active.profile_id !== profileId) {
        throw hostError("HOST_PROFILE_SCOPE_MISMATCH", "画像状态与请求画像不一致");
      }
      const recommendedMode = currentVersion === 0
        ? "initial"
        : (active.evidence_digest === factsResult.evidence_digest ? "no_change" : "update");
      const request = {
        schema_version: HOST_PROFILE_PREPARE_SCHEMA_VERSION,
        request_id: requestId,
        profile_id: profileId,
        base_version: currentVersion,
        behavior_version: factsResult.behavior_version,
        facts_digest: factsResult.facts_digest,
        evidence_digest: factsResult.evidence_digest,
        created_at: now,
        expires_at: expiresAt,
        prompt_version: HOST_PROFILE_PROMPT_VERSION,
        recommended_mode: recommendedMode,
        idempotency_key: idempotencyKey,
        request_hash: requestHash,
        hermes_input: {
          current_profile: active?.profile ?? null,
          facts: factsResult.facts
        },
        output_schema: profileProposalJsonSchema(),
        instructions: profileInstructions(recommendedMode)
      };
      await this.stateStore.writeRecord(path, request, { preservePrevious: false });
      return { ...publicPrepare(request), replayed: false };
    });
  }

  async resolve(input = {}) {
    const requestId = safeIdentifier(input.request_id, "HOST_REQUEST_ID_INVALID", "请求 ID 格式无效");
    const idempotencyKey = safeIdentifier(
      input.idempotency_key,
      "HOST_IDEMPOTENCY_KEY_INVALID",
      "幂等键格式无效"
    );
    if (!input.proposal || typeof input.proposal !== "object" || Array.isArray(input.proposal)) {
      throw hostError("HOST_PROFILE_PROPOSAL_INVALID", "画像解析需要 proposal 对象");
    }
    return this.stateStore.withLock("profile", async () => {
      const directory = `selections/${requestId}`;
      const request = (await this.stateStore.readRecord(`${directory}/profile-prepare.json`, {
        recover: false
      })).value;
      const requestHash = checksumValue({
        request_id: requestId,
        idempotency_key: idempotencyKey,
        proposal: input.proposal
      });
      const receiptPath = `${directory}/profile-resolve.json`;
      const receipt = (await this.stateStore.readRecord(receiptPath, {
        allowMissing: true
      })).value;
      if (receipt) {
        if (receipt.request_hash !== requestHash) {
          throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一画像解析请求对应了不同提案");
        }
        return { ...receipt.result, replayed: true };
      }
      if (Date.parse(toIso(this.clock())) > Date.parse(request.expires_at)) {
        throw hostError("HOST_REQUEST_EXPIRED", "画像维护请求已经过期");
      }
      const active = await this.#readActive();
      const currentVersion = active?.version ?? 0;
      if (currentVersion !== request.base_version) {
        throw hostError("HOST_STATE_VERSION_CONFLICT", "画像在准备后已经变化");
      }
      const validated = validateProposal(input.proposal, request);
      let result;
      if (validated.mode === "no_change") {
        if (!active) {
          throw hostError("HOST_PROFILE_INITIAL_REQUIRED", "尚无可用画像，不能以 no_change 结束初始构建");
        }
        result = {
          status: "no_change",
          profile_id: active.profile_id,
          version: active.version,
          behavior_version: request.behavior_version
        };
      } else {
        const next = {
          schema_version: HOST_PROFILE_SCHEMA_VERSION,
          version: currentVersion + 1,
          profile_id: request.profile_id,
          created_at: toIso(this.clock()),
          source_behavior_version: request.behavior_version,
          facts_digest: request.facts_digest,
          evidence_digest: request.evidence_digest,
          source_mode: validated.mode,
          source_request_id: requestId,
          idempotency_key: idempotencyKey,
          request_hash: requestHash,
          profile: validated.profile
        };
        await this.#publish(next);
        result = {
          status: "published",
          mode: validated.mode,
          profile_id: next.profile_id,
          version: next.version,
          behavior_version: next.source_behavior_version
        };
      }
      await this.stateStore.writeRecord(receiptPath, {
        schema_version: "host-profile-resolution.v1",
        resolved_at: toIso(this.clock()),
        idempotency_key: idempotencyKey,
        request_hash: requestHash,
        result
      }, { preservePrevious: false });
      return { ...result, replayed: false };
    });
  }

  async inspect() {
    const active = await this.#readActive();
    if (!active) {
      return { configured: false, version: 0, profile: null };
    }
    return {
      configured: true,
      version: active.version,
      profile_id: active.profile_id,
      created_at: active.created_at,
      source_mode: active.source_mode,
      source_behavior_version: active.source_behavior_version,
      profile: structuredClone(active.profile)
    };
  }

  async rollback(input = {}) {
    const profileId = safeIdentifier(input.profile_id, "HOST_PROFILE_ID_INVALID", "画像 ID 格式无效");
    const baseVersion = nonNegativeInteger(
      input.base_version,
      "HOST_BASE_VERSION_INVALID",
      "base_version 必须是非负整数"
    );
    const targetVersion = positiveInteger(
      input.target_version,
      "HOST_TARGET_VERSION_INVALID",
      "target_version 必须是正整数"
    );
    const idempotencyKey = safeIdentifier(
      input.idempotency_key,
      "HOST_IDEMPOTENCY_KEY_INVALID",
      "幂等键格式无效"
    );
    const requestHash = checksumValue({
      profile_id: profileId,
      base_version: baseVersion,
      target_version: targetVersion
    });
    return this.stateStore.withLock("profile", async () => {
      const active = await this.#readActive();
      if (!active) throw hostError("PROFILE_UNAVAILABLE", "没有可回滚的 active 画像");
      const replay = await this.#findPublishedByIdempotency(idempotencyKey, active.version);
      if (replay) {
        if (replay.request_hash !== requestHash) {
          throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一幂等键对应了不同的画像回滚");
        }
        return rollbackResult(replay, targetVersion, true);
      }
      if (active.profile_id !== profileId) {
        throw hostError("HOST_PROFILE_SCOPE_MISMATCH", "画像状态与回滚请求不一致");
      }
      if (active.version !== baseVersion) {
        throw hostError("HOST_STATE_VERSION_CONFLICT", "画像基础版本已经变化");
      }
      const target = await this.#readVersion(targetVersion);
      if (target.profile_id !== profileId) {
        throw hostError("HOST_PROFILE_SCOPE_MISMATCH", "目标快照不属于当前画像");
      }
      const next = {
        ...structuredClone(target),
        version: active.version + 1,
        created_at: toIso(this.clock()),
        source_mode: "rollback",
        source_request_id: `rollback_${targetVersion}`,
        rollback_target_version: targetVersion,
        idempotency_key: idempotencyKey,
        request_hash: requestHash
      };
      await this.#publish(next);
      return rollbackResult(next, targetVersion, false);
    });
  }

  async deletePreview() {
    const active = await this.#readActive();
    const versions = await this.stateStore.listRecordNames("profiles/versions");
    const selections = active
      ? await this.#profileSelectionDirectories(active.profile_id)
      : [];
    return {
      configured: Boolean(active),
      active_version: active?.version ?? 0,
      profile_id: active?.profile_id ?? null,
      version_count: versions.length,
      selection_snapshot_count: selections.length,
      confirmation: DELETE_PROFILE_CONFIRMATION
    };
  }

  async delete(input = {}) {
    const baseVersion = nonNegativeInteger(
      input.base_version,
      "HOST_BASE_VERSION_INVALID",
      "base_version 必须是非负整数"
    );
    const idempotencyKey = safeIdentifier(
      input.idempotency_key,
      "HOST_IDEMPOTENCY_KEY_INVALID",
      "幂等键格式无效"
    );
    if (input.confirm !== DELETE_PROFILE_CONFIRMATION) {
      throw hostError(
        "HOST_DELETE_CONFIRMATION_REQUIRED",
        `删除画像必须提供确认词 ${DELETE_PROFILE_CONFIRMATION}`
      );
    }
    const requestHash = checksumValue({ base_version: baseVersion, confirm: input.confirm });
    return this.stateStore.withLock("profile", async () => {
      const prior = (await this.stateStore.readRecord("profiles/deletion.json", {
        allowMissing: true
      })).value;
      if (prior?.idempotency_key === idempotencyKey) {
        if (prior.request_hash !== requestHash) {
          throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一幂等键对应了不同的画像删除请求");
        }
        return { ...prior.result, replayed: true };
      }
      const active = await this.#readActive();
      const currentVersion = active?.version ?? 0;
      if (currentVersion !== baseVersion) {
        throw hostError("HOST_STATE_VERSION_CONFLICT", "画像基础版本已经变化");
      }
      const versions = await this.stateStore.listRecordNames("profiles/versions");
      const selectionDirectories = active
        ? await this.#profileSelectionDirectories(active.profile_id)
        : [];
      await this.stateStore.removeRecord("profiles/active.json");
      for (const name of versions) {
        await this.stateStore.removeRecord(`profiles/versions/${name}`);
      }
      for (const directory of selectionDirectories) {
        for (const name of [
          "profile-prepare.json",
          "profile-resolve.json",
          "scene-prepare.json",
          "scene-attempts.json",
          "scene.json"
        ]) {
          await this.stateStore.removeRecord(`selections/${directory}/${name}`);
        }
        await this.stateStore.removeDirectoryIfEmpty(`selections/${directory}`);
      }
      const result = {
        executed: true,
        removed_version_count: versions.length,
        removed_selection_snapshot_count: selectionDirectories.length
      };
      await this.stateStore.writeRecord("profiles/deletion.json", {
        schema_version: "host-profile-deletion.v1",
        deleted_at: toIso(this.clock()),
        idempotency_key: idempotencyKey,
        request_hash: requestHash,
        result
      }, { preservePrevious: false });
      return { ...result, replayed: false };
    });
  }

  async getActiveRecord(profileId) {
    const active = await this.#readActive();
    if (!active) throw hostError("PROFILE_UNAVAILABLE", "没有合法 active 画像");
    if (active.profile_id !== safeIdentifier(profileId, "HOST_PROFILE_ID_INVALID", "画像 ID 格式无效")) {
      throw hostError("HOST_PROFILE_SCOPE_MISMATCH", "active 画像与请求不一致");
    }
    return structuredClone(active);
  }

  async #publish(record) {
    validateRecord(record);
    const versionPath = `profiles/versions/${String(record.version).padStart(8, "0")}.json`;
    try {
      await this.stateStore.writeImmutableRecord(versionPath, record);
    } catch (error) {
      if (error.code !== "HOST_STATE_VERSION_EXISTS") throw error;
      const existing = (await this.stateStore.readRecord(versionPath, {
        recover: false
      })).value;
      if (existing.request_hash !== record.request_hash) throw error;
    }
    await this.stateStore.writeRecord("profiles/active.json", record);
  }

  async #readActive() {
    const result = await this.stateStore.readRecord("profiles/active.json", {
      allowMissing: true
    });
    return result.value ? validateRecord(result.value) : null;
  }

  async #readVersion(version) {
    const result = await this.stateStore.readRecord(
      `profiles/versions/${String(version).padStart(8, "0")}.json`,
      { recover: false }
    );
    return validateRecord(result.value);
  }

  async #findPublishedByIdempotency(idempotencyKey, activeVersion) {
    const names = await this.stateStore.listRecordNames("profiles/versions");
    for (const name of names) {
      const version = Number.parseInt(name.slice(0, -".json".length), 10);
      if (!Number.isInteger(version) || version > activeVersion) continue;
      const value = await this.#readVersion(version);
      if (value.idempotency_key === idempotencyKey) return value;
    }
    return null;
  }

  async #profileSelectionDirectories(profileId) {
    const directories = await this.stateStore.listDirectoryNames("selections");
    const matches = [];
    for (const directory of directories) {
      let matched = false;
      for (const name of ["profile-prepare.json", "scene-prepare.json", "scene.json"]) {
        const record = (await this.stateStore.readRecord(
          `selections/${directory}/${name}`,
          { allowMissing: true }
        )).value;
        if (record?.profile_id === profileId) {
          matched = true;
          break;
        }
      }
      if (matched) matches.push(directory);
    }
    return matches;
  }
}

export function profileProposalJsonSchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: [
      "schema_version",
      "request_id",
      "profile_id",
      "base_version",
      "behavior_version",
      "facts_digest",
      "mode",
      "generated_at",
      "profile"
    ],
    properties: {
      schema_version: { const: HOST_PROFILE_PROPOSAL_SCHEMA_VERSION },
      request_id: { type: "string", pattern: "^[0-9A-Za-z._-]{1,120}$" },
      profile_id: { type: "string", pattern: "^[0-9A-Za-z._-]{1,120}$" },
      base_version: { type: "integer", minimum: 0 },
      behavior_version: { type: "integer", minimum: 1 },
      facts_digest: { type: "string", pattern: "^[a-f0-9]{64}$" },
      mode: { enum: [...PROPOSAL_MODES] },
      generated_at: { type: "string", format: "date-time" },
      profile: {
        anyOf: [
          minimalProfileJsonSchema(),
          { type: "null" }
        ]
      }
    }
  };
}

function validateProposal(value, request) {
  const expectedKeys = Object.keys(profileProposalJsonSchema().properties).sort();
  const actualKeys = Object.keys(value).sort();
  if (JSON.stringify(expectedKeys) !== JSON.stringify(actualKeys)
    || value.schema_version !== HOST_PROFILE_PROPOSAL_SCHEMA_VERSION
    || value.request_id !== request.request_id
    || value.profile_id !== request.profile_id
    || value.base_version !== request.base_version
    || value.behavior_version !== request.behavior_version
    || value.facts_digest !== request.facts_digest
    || !PROPOSAL_MODES.includes(value.mode)) {
    throw hostError("HOST_PROFILE_PROPOSAL_INVALID", "画像提案未绑定当前准备快照");
  }
  const generatedAt = Date.parse(value.generated_at);
  if (!Number.isFinite(generatedAt)
    || generatedAt < Date.parse(request.created_at)
    || generatedAt > Date.parse(request.expires_at)) {
    throw hostError("HOST_PROFILE_PROPOSAL_INVALID", "画像提案时间超出当前请求有效期");
  }
  if (value.mode === "no_change") {
    if (value.profile !== null) {
      throw hostError("HOST_PROFILE_PROPOSAL_INVALID", "no_change 提案不得携带新画像");
    }
    return value;
  }
  if (request.recommended_mode === "no_change") {
    throw hostError("HOST_PROFILE_PROPOSAL_INVALID", "没有新证据时只能返回 no_change");
  }
  if (request.recommended_mode === "initial" && value.mode !== "initial") {
    throw hostError("HOST_PROFILE_PROPOSAL_INVALID", "初始画像必须使用 initial 模式");
  }
  if (!value.profile) {
    throw hostError("HOST_PROFILE_PROPOSAL_INVALID", "画像发布提案必须携带 minimal-profile.v1");
  }
  if (value.mode === "initial" && request.base_version !== 0) {
    throw hostError("HOST_PROFILE_PROPOSAL_INVALID", "只有空画像状态可以使用 initial");
  }
  if (["update", "correction"].includes(value.mode) && request.base_version === 0) {
    throw hostError("HOST_PROFILE_PROPOSAL_INVALID", "初始画像不能伪装为增量更新");
  }
  if (value.mode === "correction"
    && (request.hermes_input.facts.manual_corrections?.length ?? 0) === 0) {
    throw hostError("HOST_PROFILE_PROPOSAL_INVALID", "correction 必须有明确用户修正证据");
  }
  try {
    assertMinimalProfile(value.profile, {
      facts: request.hermes_input.facts,
      manualCorrections: request.hermes_input.facts.manual_corrections
    });
  } catch (error) {
    throw hostError("HOST_PROFILE_PROPOSAL_INVALID", "minimal-profile.v1 未通过事实与修正校验", {
      cause: error,
      details: { validation_error_count: error.errors?.length ?? 1 }
    });
  }
  return value;
}

function validateRecord(value) {
  if (value?.schema_version !== HOST_PROFILE_SCHEMA_VERSION
    || !Number.isInteger(value.version)
    || value.version < 1
    || typeof value.profile_id !== "string"
    || !value.profile) {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "画像记录 Schema 不兼容");
  }
  try {
    assertMinimalProfile(value.profile, {
      manualCorrections: value.profile.manual_corrections
    });
  } catch (error) {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "画像记录中的 minimal-profile.v1 无效", {
      cause: error
    });
  }
  return value;
}

function publicPrepare(request) {
  const {
    idempotency_key: ignoredIdempotency,
    request_hash: ignoredHash,
    ...output
  } = structuredClone(request);
  void ignoredIdempotency;
  void ignoredHash;
  return output;
}

function profileInstructions(recommendedMode) {
  return [
    "你是 B站个人内容策展系统的画像维护者，只根据本次授权 FACTS 和 current_profile 工作。",
    `优先模式是 ${recommendedMode}；若没有足够新证据，必须使用 no_change。`,
    "单次展示、沉默、一次跳过和短期集中不能升级为稳定偏好。",
    "manual_corrections 必须逐字复制到 profile.manual_corrections，不得删除、改写或反驳。",
    "只输出 host-profile-proposal.v1 JSON；不要输出 Markdown、身份推断、权重或旧 ProfilePatch。",
    "initial/update/correction 必须携带合法 minimal-profile.v1；no_change 的 profile 必须为 null。"
  ].join("\n");
}

function rollbackResult(record, targetVersion, replayed) {
  return {
    status: "rolled_back",
    profile_id: record.profile_id,
    version: record.version,
    target_version: targetVersion,
    replayed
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

function positiveInteger(value, code, message) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw hostError(code, message);
  return number;
}

function toIso(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw hostError("HOST_TIME_INVALID", "时间格式无效");
  return date.toISOString();
}
