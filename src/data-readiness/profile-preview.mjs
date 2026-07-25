import { chmod, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  buildProfileCuratorRequest,
  createBootstrapProfile,
  resolveProfileCuratorReview
} from "../profile-curator/index.mjs";
import { validateBehaviorEvidenceBatch } from "./behavior-evidence.mjs";

export const PROFILE_PREVIEW_SCHEMA_VERSION = "1.0";
export const PROFILE_PREVIEW_PROMPT_VERSION = "task-014-initial-profile-preview-v1";
export const HERMES_PROFILE_PREVIEW_CONFIRMATION = "SEND_CURATOR_EVIDENCE_TO_HERMES";
export const DELETE_PROFILE_PREVIEW_CONFIRMATION = "DELETE_CURATOR_PROFILE_PREVIEWS";

export function buildInitialProfilePreviewRequest(input = {}) {
  const batchErrors = validateBehaviorEvidenceBatch(input.behaviorEvidenceBatch);
  if (batchErrors.length > 0) {
    throw previewError(
      "INVALID_BEHAVIOR_EVIDENCE_BATCH",
      `行为证据包无效：${batchErrors[0].path}/${batchErrors[0].code}`
    );
  }
  const profile = createBootstrapProfile(input.behaviorEvidenceBatch.profile_id, {
    now: input.now
  });
  const sceneIds = (input.sceneCards ?? [])
    .map((scene) => clean(scene?.scene_id, 120))
    .filter(Boolean);
  const request = buildProfileCuratorRequest({
    profile,
    behaviorEvidenceBatch: input.behaviorEvidenceBatch,
    allowedSceneIds: [...new Set(sceneIds)],
    allowedCreatorKeys: [...new Set(
      input.behaviorEvidenceBatch.evidence
        .map((item) => clean(item.creator_name, 100))
        .filter(Boolean)
    )].slice(0, 50),
    requestId: input.requestId,
    now: input.now
  });
  return { profile, request };
}

export function buildHermesProfilePreviewPrompt(request) {
  return [
    "执行一次 B站个人内容策展画像预览。",
    `预览提示版本：${PROFILE_PREVIEW_PROMPT_VERSION}。`,
    "不得调用任何工具，不得读写文件，不得访问网络，不得索取更多用户数据。",
    "只依据下方请求里的精选 behavior_evidence_batch、最小画像摘要、taxonomy 和 instructions。",
    "严格返回一个符合 output_schema 的 JSON 对象；不要 Markdown、代码围栏、解释前缀或后缀。",
    "generated_at 必须逐字复制 request.created_at；valid_until 必须逐字复制 request.result_valid_until。",
    "顶层 evidence_refs 必须逐项原样复制 request.evidence_refs。",
    "每个 operation.evidence_ref_ids 只能填写 request.evidence_refs 中 aggregated_behavior 的 ref_id；不得填写 behavior_evidence_batch 内单条 evidence_id。",
    "每个 operation 都必须有一条 field_confidence；其 field 必须逐字等于该 operation.operation_id。",
    "adjust_interest_weight 使用非零 numeric_value，绝对值不超过 0.09，level_value 必须为 null。",
    "set_creator_affinity 的 key 必须来自 allowed_creator_keys，numeric_value 必须为 0 到 1，level_value 必须为 null。",
    "如果证据不足，可以返回 operations 为空的合法 ProfilePatch，禁止编造。",
    "",
    JSON.stringify(request)
  ].join("\n");
}

export function parseHermesProfilePreviewOutput(value) {
  const text = String(value ?? "").trim();
  const normalized = text
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  if (!normalized) throw previewError("EMPTY_HERMES_OUTPUT", "Hermes 没有返回画像补丁");
  try {
    return JSON.parse(normalized);
  } catch (error) {
    throw previewError("INVALID_HERMES_JSON", `Hermes 输出不是合法 JSON：${error.message}`);
  }
}

export function resolveInitialProfilePreview(input = {}) {
  const resolution = resolveProfileCuratorReview({
    request: input.request,
    profile: input.profile,
    hermesOutput: input.hermesOutput,
    qualityGate: {
      deploymentReadinessReady: false,
      sameEvaluationSet: false,
      productApproved: false
    },
    now: input.now
  });
  return {
    schema_version: PROFILE_PREVIEW_SCHEMA_VERSION,
    profile_id: input.profile.profile_id,
    batch_id: input.behaviorEvidenceBatch.batch_id,
    consent_receipt_id: input.behaviorEvidenceBatch.consent_receipt_id,
    generated_at: new Date(input.now ?? new Date()).toISOString(),
    status: resolution.accepted ? "awaiting_product_review" : "rejected",
    writes_formal_profile: false,
    request_metadata: {
      request_id: input.request.request_id,
      base_profile_version: input.request.base_profile_version,
      prompt_version: input.request.prompt_version,
      preview_prompt_version: PROFILE_PREVIEW_PROMPT_VERSION,
      evidence_refs: structuredClone(input.request.evidence_refs)
    },
    bootstrap_profile: structuredClone(input.profile),
    hermes_patch: structuredClone(input.hermesOutput),
    resolution
  };
}

export class ProfilePreviewStore {
  constructor(directory) {
    this.directory = resolve(directory);
  }

  async write(preview) {
    if (preview?.schema_version !== PROFILE_PREVIEW_SCHEMA_VERSION) {
      throw new TypeError("画像预览 schema_version 无效");
    }
    const filename = `${safeIdentifier(preview.profile_id)}.${safeIdentifier(preview.batch_id)}.json`;
    const path = join(this.directory, filename);
    await atomicPrivateJson(path, preview);
    return { path, preview: structuredClone(preview) };
  }

  async read(profileId, batchId) {
    const path = join(
      this.directory,
      `${safeIdentifier(profileId)}.${safeIdentifier(batchId)}.json`
    );
    return JSON.parse(await readFile(path, "utf8"));
  }

  async deletionPreview(profileId) {
    const prefix = `${safeIdentifier(profileId)}.`;
    const entries = await readdir(this.directory, { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const files = entries
      .filter((entry) => entry.isFile() && entry.name.startsWith(prefix) && entry.name.endsWith(".json"))
      .map((entry) => entry.name)
      .sort();
    return {
      profile_id: profileId,
      preview_count: files.length,
      files
    };
  }

  async deleteForProfile(profileId, options = {}) {
    if (options.confirm !== DELETE_PROFILE_PREVIEW_CONFIRMATION) {
      throw previewError(
        "PROFILE_PREVIEW_DELETE_CONFIRMATION_REQUIRED",
        `删除画像预览必须提供确认词 ${DELETE_PROFILE_PREVIEW_CONFIRMATION}`
      );
    }
    const preview = await this.deletionPreview(profileId);
    for (const filename of preview.files) {
      await unlink(join(this.directory, filename));
    }
    return {
      ...preview,
      deleted: true
    };
  }
}

export function summarizeProfilePreview(preview) {
  const profile = preview?.resolution?.profile;
  return {
    profile_id: preview?.profile_id ?? null,
    batch_id: preview?.batch_id ?? null,
    status: preview?.status ?? "unknown",
    accepted: preview?.resolution?.accepted === true,
    writes_formal_profile: false,
    patch_id: preview?.resolution?.audit_entry?.patch_id ?? null,
    operation_count: preview?.hermes_patch?.operations?.length ?? 0,
    top_weights: Object.fromEntries(
      ["topics", "content_types", "creator_styles"].map((group) => [
        group,
        Object.entries(profile?.interest_weights?.[group] ?? {})
          .sort((left, right) => right[1] - left[1])
          .slice(0, 8)
          .map(([key, weight]) => ({ key, weight }))
      ])
    ),
    consumption_preferences: structuredClone(profile?.consumption_preferences ?? {}),
    creator_affinity: Object.entries(profile?.creator_affinity ?? {})
      .sort((left, right) => right[1] - left[1])
      .slice(0, 10)
      .map(([creator, affinity]) => ({ creator, affinity })),
    validation_errors: structuredClone(preview?.resolution?.validation_errors ?? [])
  };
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

function safeIdentifier(value) {
  const cleaned = clean(value, 160);
  if (!/^[0-9A-Za-z_-]+$/.test(cleaned)) throw new TypeError("标识符格式无效");
  return cleaned;
}

function clean(value, maximum) {
  return typeof value === "string" ? value.trim().slice(0, maximum) : "";
}

function previewError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
