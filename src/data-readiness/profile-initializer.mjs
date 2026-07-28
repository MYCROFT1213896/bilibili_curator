/**
 * profile-initializer.mjs
 *
 * 职责：把产品负责人已确认的 InitialProfileInsight 桥接到正式 Profile v3 写入。
 *
 * 设计原则：
 * - 规则给事实，Hermes 给判断，人来裁决——本模块处理"人已裁决后"的确定性落地。
 * - InitialProfileInsight 卷宗（叙事 + 分场景偏好 + 三态创作者）作为一等字段存入 profile_metadata。
 * - InitialProfileInsight 先作为卷宗保存；后续服务升级另行决定如何消费，不在本轮硬编码投影规则。
 * - 正式写入必须经过部署闸门（assertFormalWriteAllowed，默认关闭）。
 * - 返回值包含写入快照引用，供撤销使用。
 */

import { createHash } from "node:crypto";
import {
  PROFILE_PREVIEW_SCHEMA_VERSION
} from "./profile-preview.mjs";
import {
  buildAdjudicatedInsight,
  canonicalizeAdjudication,
  validateProfileAdjudication,
  summarizeAdjudication
} from "./profile-adjudication.mjs";
import {
  createBootstrapProfile,
  deriveProfileVersion
} from "../profile-curator/profile-curator.mjs";
import {
  migrateProfileToV3,
  validateProfileV3
} from "../user-memory/profile-schema.mjs";
import { assertFormalWriteAllowed } from "../production-runtime/deployment-gate.mjs";

export const PROFILE_INITIALIZER_VERSION = "1.0";
export const FORMAL_WRITE_CONFIRMATION = "INITIALIZE_FORMAL_PROFILE_FROM_INSIGHT";

/**
 * 从已就绪的 InitialProfileInsight 预览初始化正式 Profile v3。
 *
 * @param {object} input
 *   - preview          {object}  ProfilePreviewStore 读出的完整预览对象（含 insight、product_review）
 *   - adjudication     {object}  产品负责人逐条裁决记录（可选；由 profile-adjudication-cli 生成）
 *   - deploymentGate   {object}  来自 assertFormalWriteAllowed 的放行令牌；不提供则只返回影子快照
 *   - confirm          {string}  必须为 FORMAL_WRITE_CONFIRMATION 才允许正式写入
 *   - now              {Date|string}  可选，测试用时间注入
 *
 * @returns {{ profile, snapshot, writes_formal_profile, validation_errors }}
 */
export function initializeProfileFromInsight(input = {}) {
  const now = toIso(input.now ?? new Date());
  const preview = input.preview;

  // 1. 校验预览已通过确定性契约。逐条裁决是可选的，不再是初始化前置。
  if (!preview || preview.schema_version !== PROFILE_PREVIEW_SCHEMA_VERSION) {
    throw initError("INVALID_PREVIEW", "预览 schema_version 不合法");
  }
  if (preview.status !== "ready"
    && preview.status !== "awaiting_product_review"
    && preview.status !== "product_accepted") {
    throw initError(
      "PREVIEW_NOT_ACCEPTED",
      `画像预览状态为 ${preview.status}，必须是 ready、awaiting_product_review 或 product_accepted 才能初始化`
    );
  }
  if (preview.writes_formal_profile !== false) {
    throw initError("UNEXPECTED_FORMAL_FLAG", "预览不应提前标记 writes_formal_profile");
  }

  const insight = preview.insight;
  if (!insight) throw initError("MISSING_INSIGHT", "预览缺少 insight 字段");
  const adjudicationPreview = preview.original_insight
    ? { ...preview, insight: preview.original_insight }
    : preview;

  // 2. 裁决是可选输入。修订后的 preview.insight 已经是 Hermes 重新分析的完整结果，
  // 不再把旧裁决当作代码删除规则重复应用。
  let adjudication = null;
  let adjudicationErrors = [];
  if (input.adjudication) {
    adjudicationErrors = validateProfileAdjudication(input.adjudication, adjudicationPreview);
    if (adjudicationErrors.length === 0) {
      adjudication = canonicalizeAdjudication(input.adjudication, adjudicationPreview);
    }
  }
  if (adjudicationErrors.length > 0 && input.confirm === FORMAL_WRITE_CONFIRMATION) {
    throw initError(
      "INVALID_PROFILE_ADJUDICATION",
      `正式初始化前裁决必须完整有效：${adjudicationErrors[0].path}/${adjudicationErrors[0].code}`
    );
  }

  // 3. 验证真实部署闸门。调用方不能用 CLI 确认词自行伪造 gate。
  const formalWriteRequested = input.confirm === FORMAL_WRITE_CONFIRMATION;
  const deploymentGate = input.deploymentGate ?? null;
  let formalWriteAllowed = false;
  if (formalWriteRequested) {
    try {
      assertFormalWriteAllowed(deploymentGate, "profile", { now });
      formalWriteAllowed = true;
    } catch (error) {
      throw initError(error.code ?? "FORMAL_WRITE_GATE_CLOSED", error.message);
    }
  }

  // 4. 从 createBootstrapProfile 创建空白正式画像
  const profileId = preview.profile_id;
  const base = createBootstrapProfile(profileId, { now });

  // 5. 将裁决后的卷宗（dossier）存入 profile_metadata；本轮不硬编码推荐权重。
  const adjudicationSummary = adjudication ? summarizeAdjudication(adjudication) : null;
  const canAttachCompleteAccurateAdjudication = preview.status === "product_accepted"
    && !preview.revision
    && adjudicationSummary?.complete === true
    && adjudicationSummary.partial === 0
    && adjudicationSummary.rejected === 0;
  const acceptedInsight = canAttachCompleteAccurateAdjudication
    ? buildAdjudicatedInsight(adjudicationPreview, adjudication)
    : insight;
  const dossier = buildInsightDossier(acceptedInsight, adjudication);

  // profile_metadata 附加字段（migrateProfileToV3 的 ...structuredClone(value) 会原样保留）
  const augmented = {
    ...base,
    profile_metadata: {
      ...base.profile_metadata,
      bootstrap_source: "initial_insight_from_hermes",
      initial_insight_dossier: dossier,
      initial_insight_batch_id: preview.batch_id,
      initial_insight_prompt_version: insight.generated_by?.prompt_version ?? null,
      initial_insight_initialized_at: now,
      watch_history_count: input.behaviorEvidenceBatch?.summary?.source_counts
        ?.find((item) => item.source === "watch_history")?.count ?? 0,
      data_sources: uniqueStrings([
        ...(base.profile_metadata.data_sources ?? []),
        ...((input.behaviorEvidenceBatch?.summary?.source_counts ?? [])
          .filter((item) => item.count > 0)
          .map((item) => item.source)),
        ...(input.behaviorEvidenceBatch ? [] : ["watch_history"])
      ])
    }
  };

  // 6. 迁移校验（确保附加字段不破坏 v3 结构）
  const profile = migrateProfileToV3(augmented, { now });
  const validationErrors = validateProfileV3(profile);
  if (validationErrors.length > 0) {
    const first = validationErrors[0];
    throw initError("INVALID_PROFILE_V3", `初始化后 Profile v3 校验失败：${first.field}/${first.code}`);
  }

  // 7. 生成快照（版本哈希 + 时间戳）
  const snapshotId = `init_snapshot_${sha256(`${profileId}|${preview.batch_id}|${now}`).slice(0, 24)}`;
  const snapshot = {
    snapshot_id: snapshotId,
    profile_id: profileId,
    batch_id: preview.batch_id,
    created_at: now,
    profile_version: deriveProfileVersion(profile),
    writes_formal_profile: formalWriteAllowed,
    source: "initial_insight_from_hermes",
    prompt_version: insight.generated_by?.prompt_version ?? null,
    adjudication_provided: Boolean(adjudication),
    adjudication_summary: adjudication ? summarizeAdjudication(adjudication) : null
  };

  return {
    profile: formalWriteAllowed ? profile : null,       // 仅在闸门开启时返回正式画像
    shadow_profile: profile,                            // 影子预览始终可用
    snapshot,
    writes_formal_profile: formalWriteAllowed,
    validation_errors: validationErrors
  };
}

/**
 * 从已确认的 InitialProfileInsight 构建可读卷宗（dossier）。
 * 这是画像的长期叙事资产，与 taxonomy 权重互补——
 * 权重表达"喜欢哪类"，卷宗表达"为什么、什么场景、对哪些创作者是何种关系"。
 */
export function buildInsightDossier(insight, adjudication = null) {
  const dims = insight.dimensions ?? {};
  const claims = [
    ...(dims.stable_interests ?? []),
    ...(dims.emerging_interests ?? []),
    ...(dims.content_form_preferences ?? []),
    ...(dims.exploration_tendencies ?? [])
  ];
  const markedClaims = adjudication?.claim_verdicts
    ? claims.map((claim) => {
        const verdict = adjudication.claim_verdicts.find(
          (v) => v.label === claim.label
        );
        return verdict ? { ...claim, adjudication: verdict } : claim;
      })
    : claims;

  return {
    schema_version: "1.0",
    created_at: insight.generated_at,
    batch_id: insight.batch_id,
    prompt_version: insight.generated_by?.prompt_version ?? null,
    overall_summary: insight.overall_summary ?? "",
    stable_interests: dims.stable_interests ?? [],
    emerging_interests: dims.emerging_interests ?? [],
    content_form_preferences: dims.content_form_preferences ?? [],
    scene_preferences: dims.scene_preferences ?? [],
    exploration_tendencies: dims.exploration_tendencies ?? [],
    creator_observations: dims.creator_observations ?? [],
    uncertainty_notes: insight.uncertainty_notes ?? [],
    limitations: insight.coverage?.limitations ?? [],
    adjudication_summary: adjudication
      ? buildAdjudicationSummary(adjudication, markedClaims.length)
      : null
  };
}

/**
 * 读取一个已初始化画像的卷宗（从 profile_metadata 取出，供展示和后续 ProfilePatch 参考）。
 */
export function extractInsightDossier(profile) {
  const dossier = profile?.profile_metadata?.initial_insight_dossier;
  if (!dossier) return null;
  return structuredClone(dossier);
}

/**
 * 检查画像是否已用 InitialProfileInsight 初始化过。
 */
export function isProfileInitializedFromInsight(profile) {
  return Boolean(profile?.profile_metadata?.initial_insight_dossier);
}

function buildAdjudicationSummary(adjudication, totalClaims) {
  const verdicts = adjudication.claim_verdicts ?? [];
  const WRONG_VERDICTS = new Set(["wrong-induction", "overreach", "wrong-number", "not-actionable"]);
  return {
    total_claims: totalClaims,
    accurate_count: verdicts.filter((v) => v.verdict === "accurate").length,
    partial_count: verdicts.filter((v) => v.verdict === "partial").length,
    wrong_count: verdicts.filter((v) => WRONG_VERDICTS.has(v.verdict)).length,
    unresolved_count: verdicts.filter((v) => v.verdict === "partial").length,
    adjudicated_at: adjudication.adjudicated_at ?? null
  };
}

// ─── Private helpers ──────────────────────────────────────────────────────────

function initError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间必须是有效日期");
  return date.toISOString();
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function uniqueStrings(values) {
  return [...new Set((Array.isArray(values) ? values : []).filter(Boolean))];
}
