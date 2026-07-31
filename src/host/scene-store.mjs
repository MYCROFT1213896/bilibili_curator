import {
  buildSceneCompilationRequest,
  resolveSceneCompilation,
  validateSceneCompilationOutput
} from "../scene-compiler/index.mjs";
import {
  createSceneSpecFallback,
  validateSceneSpec
} from "../hermes-contracts/index.mjs";
import { checksumValue } from "./state-store.mjs";
import { hostError } from "./errors.mjs";

export const HOST_SCENE_PREPARE_SCHEMA_VERSION = "host-scene-prepare.v1";
export const HOST_SCENE_SELECTION_SCHEMA_VERSION = "host-scene-selection.v1";
export const HOST_PRESET_SCENE_SCHEMA_VERSION = "host-preset-scene.v1";
export const SAVE_PRESET_CONFIRMATION = "SAVE_PRESET_SCENE";

const MAX_SCENE_ATTEMPTS = 2;

export class HostSceneStore {
  constructor(stateStore, profileStore, options = {}) {
    this.stateStore = stateStore;
    this.profileStore = profileStore;
    this.clock = options.clock ?? (() => new Date());
  }

  async prepare(input = {}) {
    const requestId = safeIdentifier(input.request_id, "HOST_REQUEST_ID_INVALID", "请求 ID 格式无效");
    const profileId = safeIdentifier(input.profile_id, "HOST_PROFILE_ID_INVALID", "画像 ID 格式无效");
    const idempotencyKey = safeIdentifier(
      input.idempotency_key,
      "HOST_IDEMPOTENCY_KEY_INVALID",
      "幂等键格式无效"
    );
    const userDescription = requiredText(input.user_description, 280, "当前场景描述不能为空");
    const fallbackSceneId = input.fallback_scene_id === null || input.fallback_scene_id === undefined
      ? null
      : safeSceneId(input.fallback_scene_id);
    return this.stateStore.withLock(`scene_prepare_${requestId}`, async () => {
      const directory = `selections/${requestId}`;
      await this.stateStore.ensureDirectory(directory);
      const path = `${directory}/scene-prepare.json`;
      const existing = (await this.stateStore.readRecord(path, { allowMissing: true })).value;
      const profile = await this.profileStore.getActiveRecord(profileId);
      const presets = await this.#activePresetRecords();
      const presetCards = presets.map((item) => item.scene_card);
      const now = toIso(input.now ?? this.clock());
      const requestHash = checksumValue({
        request_id: requestId,
        profile_id: profileId,
        profile_version: profile.version,
        user_description: userDescription,
        fallback_scene_id: fallbackSceneId,
        idempotency_key: idempotencyKey,
        preset_versions: presets.map((item) => [item.scene_id, item.version])
      });
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一场景请求 ID 对应了不同准备输入");
        }
        return { request: structuredClone(existing.compiler_request), replayed: true };
      }
      let compilerRequest;
      try {
        compilerRequest = buildSceneCompilationRequest({
          requestId,
          profileId,
          profileSummary: summarizeProfile(profile.profile),
          profileSummaryVersion: `minimal-profile.v1@${profile.version}`,
          userDescription,
          fallbackSceneId,
          presetSceneCards: presetCards,
          now
        });
      } catch (error) {
        throw hostError("HOST_SCENE_PREPARE_INVALID", "场景准备输入未通过本地契约", {
          cause: error
        });
      }
      const record = {
        schema_version: HOST_SCENE_PREPARE_SCHEMA_VERSION,
        request_id: requestId,
        profile_id: profileId,
        profile_version: profile.version,
        created_at: now,
        expires_at: compilerRequest.expires_at,
        idempotency_key: idempotencyKey,
        request_hash: requestHash,
        compiler_request: compilerRequest,
        preset_scene_cards: presetCards
      };
      await this.stateStore.writeRecord(path, record, { preservePrevious: false });
      return { request: structuredClone(compilerRequest), replayed: false };
    });
  }

  async resolve(input = {}) {
    const requestId = safeIdentifier(input.request_id, "HOST_REQUEST_ID_INVALID", "请求 ID 格式无效");
    const idempotencyKey = safeIdentifier(
      input.idempotency_key,
      "HOST_IDEMPOTENCY_KEY_INVALID",
      "幂等键格式无效"
    );
    if (!input.scene_spec || typeof input.scene_spec !== "object" || Array.isArray(input.scene_spec)) {
      throw hostError("HOST_SCENE_SPEC_INVALID", "场景解析需要 SceneSpec 对象");
    }
    return this.stateStore.withLock(`scene_resolve_${requestId}`, async () => {
      const directory = `selections/${requestId}`;
      const prepared = (await this.stateStore.readRecord(`${directory}/scene-prepare.json`, {
        recover: false
      })).value;
      const requestHash = checksumValue({
        request_id: requestId,
        idempotency_key: idempotencyKey,
        scene_spec: input.scene_spec
      });
      const ledgerPath = `${directory}/scene-attempts.json`;
      const ledger = (await this.stateStore.readRecord(ledgerPath, {
        allowMissing: true
      })).value ?? {
        schema_version: "host-scene-attempts.v1",
        attempts: [],
        finalized: false
      };
      const replay = ledger.attempts.find((item) => item.idempotency_key === idempotencyKey);
      if (replay) {
        if (replay.request_hash !== requestHash) {
          throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一场景解析幂等键对应了不同输出");
        }
        return { ...structuredClone(replay.result), replayed: true };
      }
      if (ledger.finalized || ledger.attempts.length >= MAX_SCENE_ATTEMPTS) {
        throw hostError("HOST_SCENE_ATTEMPTS_EXHAUSTED", "场景生成尝试已经结束");
      }
      if (Date.parse(toIso(this.clock())) > Date.parse(prepared.expires_at)) {
        throw hostError("HOST_REQUEST_EXPIRED", "场景编译请求已经过期");
      }
      const profile = await this.profileStore.getActiveRecord(prepared.profile_id);
      if (profile.version !== prepared.profile_version) {
        throw hostError("HOST_STATE_VERSION_CONFLICT", "画像在场景准备后已经变化");
      }
      const errors = validateSceneCompilationOutput(
        input.scene_spec,
        prepared.compiler_request
      );
      const attemptNumber = ledger.attempts.length + 1;
      let result;
      let finalized = false;
      let sceneSelection = null;
      if (errors.length === 0) {
        const resolved = resolveSceneCompilation({
          request: prepared.compiler_request,
          hermesOutput: input.scene_spec,
          presetSceneCards: prepared.preset_scene_cards
        });
        result = {
          status: "resolved",
          source: resolved.source,
          request_id: requestId,
          attempt: attemptNumber,
          attempts_remaining: MAX_SCENE_ATTEMPTS - attemptNumber,
          scene_card: resolved.scene_card,
          validation_errors: []
        };
        finalized = true;
        sceneSelection = selectionRecord(prepared, resolved, idempotencyKey, requestHash);
      } else if (attemptNumber < MAX_SCENE_ATTEMPTS) {
        result = {
          status: "retry_required",
          source: "validation_rejected",
          request_id: requestId,
          attempt: attemptNumber,
          attempts_remaining: MAX_SCENE_ATTEMPTS - attemptNumber,
          scene_card: null,
          validation_errors: errors
        };
      } else {
        const resolved = resolveSceneCompilation({
          request: prepared.compiler_request,
          hermesOutput: input.scene_spec,
          presetSceneCards: prepared.preset_scene_cards
        });
        result = {
          status: resolved.source === "preset_fallback"
            ? "resolved"
            : "clarification_required",
          source: resolved.source,
          request_id: requestId,
          attempt: attemptNumber,
          attempts_remaining: 0,
          scene_card: resolved.scene_card,
          validation_errors: errors,
          fallback_action: resolved.fallback_action,
          clarification_prompt: resolved.clarification_prompt
        };
        finalized = true;
        if (resolved.scene_card) {
          sceneSelection = selectionRecord(prepared, resolved, idempotencyKey, requestHash);
        }
      }
      const nextLedger = {
        schema_version: "host-scene-attempts.v1",
        attempts: [
          ...ledger.attempts,
          {
            idempotency_key: idempotencyKey,
            request_hash: requestHash,
            result
          }
        ],
        finalized
      };
      if (sceneSelection) {
        await this.stateStore.writeRecord(`${directory}/scene.json`, sceneSelection, {
          preservePrevious: false
        });
      }
      await this.stateStore.writeRecord(ledgerPath, nextLedger);
      return { ...structuredClone(result), replayed: false };
    });
  }

  async list() {
    const records = await this.#allPresetRecords();
    return {
      scene_count: records.length,
      scenes: records.map((record) => ({
        scene_id: record.scene_id,
        name: record.name,
        version: record.version,
        active: record.active,
        updated_at: record.updated_at
      }))
    };
  }

  async getSelectionForRequest(requestId, profileId) {
    const normalizedRequestId = safeIdentifier(
      requestId,
      "HOST_REQUEST_ID_INVALID",
      "场景请求 ID 格式无效"
    );
    const normalizedProfileId = safeIdentifier(
      profileId,
      "HOST_PROFILE_ID_INVALID",
      "画像 ID 格式无效"
    );
    const selection = (await this.stateStore.readRecord(
      `selections/${normalizedRequestId}/scene.json`,
      { recover: false }
    )).value;
    if (selection?.schema_version !== HOST_SCENE_SELECTION_SCHEMA_VERSION
      || selection.request_id !== normalizedRequestId
      || selection.profile_id !== normalizedProfileId
      || !selection.scene_card) {
      throw hostError("HOST_STATE_SCHEMA_MISMATCH", "临时场景记录 Schema 或画像绑定不兼容");
    }
    if (Date.parse(toIso(this.clock())) > Date.parse(selection.expires_at)) {
      throw hostError("HOST_REQUEST_EXPIRED", "临时场景已经过期");
    }
    return {
      kind: "temporary",
      source_id: normalizedRequestId,
      version: checksumValue(selection),
      expires_at: selection.expires_at,
      scene_card: structuredClone(selection.scene_card)
    };
  }

  async getActivePresetRecord(sceneId) {
    const normalizedSceneId = safeSceneId(sceneId);
    const preset = await this.#readPreset(normalizedSceneId);
    if (!preset || !preset.active) {
      throw hostError("HOST_SCENE_UNAVAILABLE", "没有可用的 active 预设场景");
    }
    return {
      kind: "preset",
      source_id: normalizedSceneId,
      version: preset.version,
      expires_at: null,
      scene_card: structuredClone(preset.scene_card)
    };
  }

  async publish(input = {}) {
    const sceneId = safeSceneId(input.scene_id);
    const name = requiredText(input.name, 60, "预设场景必须提供名称");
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
    const sourceRequestId = input.source_request_id === null || input.source_request_id === undefined
      ? null
      : safeIdentifier(input.source_request_id, "HOST_REQUEST_ID_INVALID", "来源请求 ID 格式无效");
    const activeFlag = input.active === undefined ? true : input.active;
    if (typeof activeFlag !== "boolean") {
      throw hostError("HOST_SCENE_PUBLISH_INVALID", "active 必须是布尔值");
    }
    if (input.confirm !== SAVE_PRESET_CONFIRMATION) {
      throw hostError(
        "HOST_SCENE_PUBLISH_CONFIRMATION_REQUIRED",
        `保存预设场景必须提供确认词 ${SAVE_PRESET_CONFIRMATION}`
      );
    }
    const requestHash = checksumValue({
      scene_id: sceneId,
      name,
      base_version: baseVersion,
      source_request_id: sourceRequestId,
      active: activeFlag,
      confirm: input.confirm
    });
    return this.stateStore.withLock(`preset_${sceneId}`, async () => {
      const current = await this.#readPreset(sceneId);
      const replay = await this.#findPresetByIdempotency(sceneId, idempotencyKey);
      if (replay) {
        if (replay.request_hash !== requestHash) {
          throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一幂等键对应了不同的场景发布");
        }
        return { ...publishSummary(replay), replayed: true };
      }
      const currentVersion = current?.version ?? 0;
      if (currentVersion !== baseVersion) {
        throw hostError("HOST_STATE_VERSION_CONFLICT", "预设场景基础版本已经变化");
      }
      let sourceCard;
      if (sourceRequestId) {
        const selection = (await this.stateStore.readRecord(
          `selections/${sourceRequestId}/scene.json`,
          { recover: false }
        )).value;
        if (Date.parse(toIso(this.clock())) > Date.parse(selection.expires_at)) {
          throw hostError("HOST_REQUEST_EXPIRED", "临时场景已经过期，不能保存为预设");
        }
        sourceCard = selection.scene_card;
      } else if (current) {
        sourceCard = current.scene_card;
      } else {
        throw hostError("HOST_SCENE_SOURCE_REQUIRED", "创建预设场景必须引用已校验的临时场景");
      }
      const now = toIso(this.clock());
      const sceneCard = {
        ...structuredClone(sourceCard),
        scene_id: sceneId,
        name,
        type: "preset",
        runtime_metadata: {
          ...(sourceCard.runtime_metadata ?? {}),
          temporary: false,
          persist_to_profile: false,
          persist_to_preset: true,
          published_at: now
        }
      };
      assertValidPresetCard(sceneCard);
      const next = {
        schema_version: HOST_PRESET_SCENE_SCHEMA_VERSION,
        scene_id: sceneId,
        version: currentVersion + 1,
        name,
        active: activeFlag,
        updated_at: now,
        source_request_id: sourceRequestId ?? current.source_request_id,
        idempotency_key: idempotencyKey,
        request_hash: requestHash,
        scene_card: sceneCard
      };
      const versionPath = presetVersionPath(sceneId, next.version);
      try {
        await this.stateStore.writeImmutableRecord(versionPath, next);
      } catch (error) {
        if (error.code !== "HOST_STATE_VERSION_EXISTS") throw error;
        const existing = (await this.stateStore.readRecord(versionPath, {
          recover: false
        })).value;
        if (existing.request_hash !== requestHash) throw error;
      }
      await this.stateStore.writeRecord(presetActivePath(sceneId), next);
      return { ...publishSummary(next), replayed: false };
    });
  }

  async #activePresetRecords() {
    return (await this.#allPresetRecords()).filter((item) => item.active);
  }

  async #allPresetRecords() {
    const names = await this.stateStore.listRecordNames("scenes/presets/active");
    const records = [];
    for (const name of names) {
      const record = (await this.stateStore.readRecord(
        `scenes/presets/active/${name}`,
        { recover: false }
      )).value;
      records.push(validatePresetRecord(record));
    }
    return records.sort((left, right) => left.scene_id.localeCompare(right.scene_id));
  }

  async #readPreset(sceneId) {
    const result = await this.stateStore.readRecord(presetActivePath(sceneId), {
      allowMissing: true
    });
    return result.value ? validatePresetRecord(result.value) : null;
  }

  async #findPresetByIdempotency(sceneId, idempotencyKey) {
    const names = await this.stateStore.listRecordNames("scenes/presets/versions");
    for (const name of names.filter((item) => item.startsWith(`${sceneId}.`))) {
      const value = (await this.stateStore.readRecord(
        `scenes/presets/versions/${name}`,
        { recover: false }
      )).value;
      const record = validatePresetRecord(value);
      if (record.idempotency_key === idempotencyKey) return record;
    }
    return null;
  }
}

function selectionRecord(prepared, resolved, idempotencyKey, requestHash) {
  return {
    schema_version: HOST_SCENE_SELECTION_SCHEMA_VERSION,
    request_id: prepared.request_id,
    profile_id: prepared.profile_id,
    profile_version: prepared.profile_version,
    created_at: prepared.created_at,
    expires_at: prepared.expires_at,
    source: resolved.source,
    idempotency_key: idempotencyKey,
    request_hash: requestHash,
    scene_spec: resolved.scene_spec,
    scene_card: resolved.scene_card
  };
}

function assertValidPresetCard(sceneCard) {
  try {
    const fallback = createSceneSpecFallback(sceneCard, {
      now: "2026-01-01T00:00:00.000Z",
      validUntil: "2026-01-01T00:30:00.000Z"
    });
    const errors = validateSceneSpec(fallback);
    if (errors.length > 0) throw new TypeError(`${errors[0].path}/${errors[0].code}`);
  } catch (error) {
    throw hostError("HOST_SCENE_PUBLISH_INVALID", "预设 Scene Card 未通过本地契约", {
      cause: error
    });
  }
}

function validatePresetRecord(value) {
  if (value?.schema_version !== HOST_PRESET_SCENE_SCHEMA_VERSION
    || !Number.isInteger(value.version)
    || value.version < 1
    || typeof value.active !== "boolean"
    || !value.scene_card) {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "预设场景记录 Schema 不兼容");
  }
  assertValidPresetCard(value.scene_card);
  return value;
}

function publishSummary(record) {
  return {
    status: "published",
    scene_id: record.scene_id,
    name: record.name,
    version: record.version,
    active: record.active,
    updated_at: record.updated_at
  };
}

function presetActivePath(sceneId) {
  return `scenes/presets/active/${sceneId}.json`;
}

function presetVersionPath(sceneId, version) {
  return `scenes/presets/versions/${sceneId}.${String(version).padStart(8, "0")}.json`;
}

function summarizeProfile(profile) {
  const parts = [
    profile.summary,
    ...(profile.stable_interests ?? []).map((item) => `稳定兴趣：${item.label}（${item.why}）`),
    ...(profile.recent_interests ?? []).map((item) => `近期兴趣：${item.label}（${item.why}）`),
    ...(profile.avoidance ?? []).map((item) => `回避：${item}`),
    ...(profile.manual_corrections ?? []).map((item) => `用户修正：${item}`)
  ];
  return parts.join("\n").slice(0, 800);
}

function safeIdentifier(value, code, message) {
  const text = String(value ?? "").trim();
  if (!/^[0-9A-Za-z._-]{1,120}$/.test(text)) throw hostError(code, message);
  return text;
}

function safeSceneId(value) {
  const text = String(value ?? "").trim();
  if (!/^scene_[0-9A-Za-z._-]{1,100}$/.test(text)) {
    throw hostError("HOST_SCENE_ID_INVALID", "场景 ID 格式无效");
  }
  return text;
}

function requiredText(value, maximum, message) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > maximum) throw hostError("HOST_SCENE_INPUT_INVALID", message);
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
