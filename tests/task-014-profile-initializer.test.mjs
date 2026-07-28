import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACCEPT_PROFILE_PREVIEW_CONFIRMATION,
  BehaviorEvidenceStore,
  DATA_AUTHORIZATION_CONFIRMATION,
  FORMAL_WRITE_CONFIRMATION,
  ProfilePreviewStore,
  REJECT_PROFILE_PREVIEW_CONFIRMATION,
  buildAdjudicatedInsight,
  buildAdjudicationReview,
  buildBehaviorEvidenceBatch,
  buildInitialProfilePreviewRequest,
  configureDataAuthorization,
  extractInsightDossier,
  initializeProfileFromInsight,
  isProfileInitializedFromInsight,
  materializeInitialProfileInsight,
  resolveInitialProfilePreview
} from "../src/data-readiness/index.mjs";
import { validateProfileV3 } from "../src/user-memory/profile-schema.mjs";

const NOW = "2026-07-25T10:00:00.000Z";
const PROFILE_ID = "profile_init_test";

test("initializeProfileFromInsight：闸门关闭时返回影子快照，不写正式画像", async () => {
  const { preview, request, batch } = await buildPreview();

  // 不提供 confirm → 影子模式
  const result = initializeProfileFromInsight({ preview, now: NOW });

  assert.equal(result.writes_formal_profile, false);
  assert.equal(result.profile, null, "正式画像不应返回");
  assert.ok(result.shadow_profile, "影子画像应始终返回");
  assert.equal(validateProfileV3(result.shadow_profile).length, 0, "影子画像应通过 v3 校验");
  assert.ok(result.snapshot);
  assert.match(result.snapshot.snapshot_id, /^init_snapshot_[a-f0-9]{24}$/);
  assert.equal(result.snapshot.writes_formal_profile, false);
  assert.equal(result.snapshot.profile_id, PROFILE_ID);
  assert.equal(result.snapshot.batch_id, batch.batch_id);
});

test("initializeProfileFromInsight：闸门开启时返回正式画像并写入卷宗", async () => {
  const { preview, batch } = await buildPreview();
  const { acceptedPreview, adjudication } = await acceptPreview(preview);

  const result = initializeProfileFromInsight({
    preview: acceptedPreview,
    adjudication,
    behaviorEvidenceBatch: batch,
    confirm: FORMAL_WRITE_CONFIRMATION,
    deploymentGate: formalDeploymentGate(),
    now: NOW
  });

  assert.equal(result.writes_formal_profile, true);
  assert.ok(result.profile, "正式画像应存在");
  assert.equal(validateProfileV3(result.profile).length, 0, "正式画像应通过 v3 校验");

  // 卷宗（dossier）存入 profile_metadata
  assert.ok(isProfileInitializedFromInsight(result.profile), "画像应标记已通过 Insight 初始化");
  const dossier = extractInsightDossier(result.profile);
  assert.ok(dossier, "应能提取卷宗");
  assert.equal(dossier.schema_version, "1.0");
  assert.ok(dossier.stable_interests.length >= 1, "卷宗应保留稳定兴趣");
  assert.deepEqual(dossier.scene_preferences, [], "没有直接场景事实时卷宗应保留空场景偏好");
  assert.ok(dossier.overall_summary.length >= 40, "卷宗应保留摘要");

  // Profile v3 基础字段完整
  assert.ok(result.profile.long_term_weights, "应有长期权重结构");
  assert.deepEqual(result.profile.long_term_weights.topics, {}, "本轮不硬编码画像到推荐权重的投影");
  assert.equal(result.profile.profile_id, PROFILE_ID);
  assert.equal(result.profile.profile_metadata.bootstrap_source, "initial_insight_from_hermes");
  assert.equal(result.profile.profile_metadata.initial_insight_batch_id, batch.batch_id);
});

test("initializeProfileFromInsight：ready 画像无需逐条裁决也可通过部署闸门正式初始化", async () => {
  const { preview, batch } = await buildPreview();
  assert.equal(preview.status, "ready");
  assert.equal(preview.product_review.required, false);

  const result = initializeProfileFromInsight({
    preview,
    behaviorEvidenceBatch: batch,
    confirm: FORMAL_WRITE_CONFIRMATION,
    deploymentGate: formalDeploymentGate(),
    now: NOW
  });

  assert.equal(result.writes_formal_profile, true);
  assert.equal(result.profile.profile_metadata.initial_insight_dossier.adjudication_summary, null);
  assert.deepEqual(result.profile.long_term_weights.topics, {});
});

test("initializeProfileFromInsight：存在非 accurate 裁决时必须先由 Hermes 修订", async () => {
  const { preview } = await buildPreview();
  await assert.rejects(
    acceptPreview(preview, {
      verdictFor: (claim) => claim.label === "案例复盘与访谈"
        ? {
            verdict: "overreach",
            comment: "不要据此判断长期形式偏好"
          }
        : { verdict: "accurate" }
    }),
    (error) => error.code === "PROFILE_REVISION_REQUIRED"
  );
});

test("initializeProfileFromInsight：非 accepted 状态被拒绝", async () => {
  const { preview } = await buildPreview();

  // 产品判废后，status=rejected_by_product_owner，不允许初始化
  const directory = await mkdtemp(join(tmpdir(), "init-reject-"));
  const store = new ProfilePreviewStore(directory);
  await store.write(preview);
  const rejected = await store.markProductRejected(PROFILE_ID, preview.batch_id, {
    confirm: REJECT_PROFILE_PREVIEW_CONFIRMATION,
    now: NOW,
    reasons: ["测试"]
  });

  assert.throws(
    () => initializeProfileFromInsight({ preview: rejected.preview, now: NOW }),
    (error) => error.code === "PREVIEW_NOT_ACCEPTED"
  );
});

test("initializeProfileFromInsight：提供错误 confirm 不开启正式写入", async () => {
  const { preview } = await buildPreview();

  const result = initializeProfileFromInsight({
    preview,
    confirm: "WRONG_CONFIRMATION",
    deploymentGate: { formal_write_allowed: true },
    now: NOW
  });
  assert.equal(result.writes_formal_profile, false, "confirm 不匹配时不得正式写入");
  assert.equal(result.profile, null, "confirm 不匹配时不返回正式画像");
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function buildPreview() {
  const directory = await mkdtemp(join(tmpdir(), "init-receipt-"));
  const receipt = await configureDataAuthorization(
    join(directory, "authorization.json"),
    {
      schema_version: "1.0",
      profile_ids: [PROFILE_ID],
      enabled_sources: ["watch_history"],
      hermes_fields: [
        "evidence_id", "source", "public_content_id", "title", "creator_name",
        "category", "completion_band", "interaction_signals", "recency_band",
        "repeat_count", "selection_reasons", "evidence_strength", "rule_confidence"
      ],
      retention_days: {
        source_files_copied_by_project: 0,
        evidence_batches: 30,
        profile_snapshots: 180,
        audit_records: 365
      },
      public_media_evidence: { subtitles: false, chapters: false, audio_summaries: false },
      granted_at: NOW,
      expires_at: "2027-07-25T10:00:00.000Z",
      purpose: "测试初始化桥接"
    },
    { confirm: DATA_AUTHORIZATION_CONFIRMATION, now: NOW }
  );

  const batch = buildBehaviorEvidenceBatch({
    profileId: PROFILE_ID,
    authorization: receipt,
    now: NOW,
    sources: {
      watch_history: [
        { bvid: "BV_AI_1", title: "AI Agent 工程实践", author_name: "工程甲", tag_name: "科技",
          view_at: "2026-07-20T08:00:00.000Z", duration: 1000, progress: 950 },
        { bvid: "BV_AI_2", title: "大模型应用复盘", author_name: "工程乙", tag_name: "科技",
          view_at: "2026-07-19T08:00:00.000Z", duration: 1000, progress: 900 },
        { bvid: "BV_AI_3", title: "Agent 架构访谈", author_name: "工程甲", tag_name: "科技",
          view_at: "2026-06-18T08:00:00.000Z", duration: 1000, progress: 850 },
        { bvid: "BV_AI_4", title: "提示工程案例", author_name: "工程乙", tag_name: "科技",
          view_at: "2026-06-17T08:00:00.000Z", duration: 1000, progress: 800 }
      ]
    }
  });

  const { request } = buildInitialProfilePreviewRequest({
    behaviorEvidenceBatch: batch,
    sceneCards: [{ scene_id: "commute" }],
    requestId: "req_init_test",
    now: NOW
  });

  const evidenceRefs = request.analysis_input.semantic_evidence.map((_, index) => ({
    type: "evidence",
    index
  }));
  const insightDraft = {
    limitations: [
      "当前只有观看历史，没有关注等独立来源。",
      "三个月窗口不足以确认长期稳定偏好。"
    ],
    dimensions: {
      stable_interests: [{
        label: "AI 工程与应用",
        confidence: 0.82,
        basis: "observed",
        strength: "strong",
        temporal_scope: "stable",
        explanation: "多个创作者的工程实践内容反复出现，跨越近30天和31至180天。",
        supporting_refs: evidenceRefs.slice(0, 4)
      }],
      emerging_interests: [],
      content_form_preferences: [{
        label: "案例复盘与访谈",
        confidence: 0.72,
        basis: "observed",
        strength: "moderate",
        temporal_scope: "stable",
        explanation: "多条高完成度内容采用复盘形式。",
        supporting_refs: evidenceRefs.slice(0, 3)
      }],
      scene_preferences: [],
      exploration_tendencies: [{
        label: "专注单主题深度消费",
        confidence: 0.65,
        basis: "observed",
        strength: "moderate",
        temporal_scope: "stable",
        explanation: "分区集中在科技，探索倾向偏低。",
        supporting_refs: [{ type: "category", name: "科技" }]
      }],
      creator_observations: []
    },
    overall_summary: "优先推荐：AI 工程与应用、访谈和案例复盘。近期可试：相邻主题的工程实践。不要据此推荐：一次性问题、短期刷屏或疑似自动播放内容。数据边界：当前没有直接场景事实，观察窗口不足以确认终身偏好。",
    uncertainty_notes: ["缺少真实关注、收藏和点赞导出，不能把观看频次直接等同于钟爱。"]
  };

  const hermesOutput = materializeInitialProfileInsight(insightDraft, request);
  const preview = resolveInitialProfilePreview({
    request,
    hermesOutput,
    behaviorEvidenceBatch: batch,
    now: NOW
  });

  return { preview, request, batch };
}

async function acceptPreview(preview, options = {}) {
  const review = buildAdjudicationReview(preview);
  const adjudication = {
    schema_version: review.schema_version,
    profile_id: preview.profile_id,
    batch_id: preview.batch_id,
    adjudicated_at: NOW,
    claim_verdicts: review.claims.map((claim) => ({
      claim_id: claim.claim_id,
      dimension: claim.dimension,
      label: claim.label,
      comment: "",
      ...(options.verdictFor?.(claim) ?? { verdict: "accurate" })
    })),
    coverage_check: {
      known_interests: [],
      known_scenes: [],
      missing_from_profile: []
    }
  };
  const directory = await mkdtemp(join(tmpdir(), "init-accept-"));
  const store = new ProfilePreviewStore(directory);
  await store.write(preview);
  const accepted = await store.markProductAccepted(preview.profile_id, preview.batch_id, {
    confirm: ACCEPT_PROFILE_PREVIEW_CONFIRMATION,
    adjudication,
    adjudicationSummary: null,
    acceptedInsight: buildAdjudicatedInsight(preview, adjudication),
    now: NOW
  });
  return { acceptedPreview: accepted.preview, adjudication };
}

function formalDeploymentGate() {
  return {
    schema_version: "1.0",
    mode: "formal",
    profile_formal_write_allowed: true,
    content_formal_write_allowed: false,
    evidence_readiness_id: "readiness_task014",
    product_approval_id: "approval_task014",
    approved_at: "2026-07-25T09:00:00.000Z",
    expires_at: "2026-07-26T09:00:00.000Z",
    updated_at: "2026-07-25T09:00:00.000Z"
  };
}
