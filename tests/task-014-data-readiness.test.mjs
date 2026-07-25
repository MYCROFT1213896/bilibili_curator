import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BehaviorEvidenceStore,
  DATA_AUTHORIZATION_CONFIRMATION,
  DATA_AUTHORIZATION_REVOKE_CONFIRMATION,
  DELETE_PROFILE_EVIDENCE_CONFIRMATION,
  DELETE_PROFILE_PREVIEW_CONFIRMATION,
  ProfilePreviewStore,
  buildBehaviorEvidenceBatch,
  buildHermesProfilePreviewPrompt,
  buildInitialProfilePreviewRequest,
  configureDataAuthorization,
  createAuthorizationTemplate,
  loadDataAuthorization,
  parseHermesProfilePreviewOutput,
  resolveInitialProfilePreview,
  revokeDataAuthorization,
  summarizeProfilePreview,
  toProfileEvidenceSummary,
  validateBehaviorEvidenceBatch,
  validateDataAuthorization
} from "../src/data-readiness/index.mjs";
import { validateHermesPayloadSafety } from "../src/hermes-contracts/index.mjs";
import {
  buildProfileCuratorRequest,
  validateProfileCuratorRequest
} from "../src/profile-curator/index.mjs";

const NOW = "2026-07-25T08:00:00.000Z";
const PROFILE_ID = "profile_real_test";

test("授权模板默认不复制源文件，配置需要显式确认且可撤销", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task014-auth-"));
  const path = join(directory, "authorization.json");
  const template = validAuthorization();
  assert.equal(validateDataAuthorization(template).length, 0);
  assert.equal(createAuthorizationTemplate(new Date(NOW)).retention_days.source_files_copied_by_project, 0);

  await assert.rejects(
    configureDataAuthorization(path, template),
    (error) => error.code === "DATA_AUTHORIZATION_CONFIRMATION_REQUIRED"
  );
  const receipt = await configureDataAuthorization(path, template, {
    confirm: DATA_AUTHORIZATION_CONFIRMATION,
    now: NOW
  });
  assert.equal(receipt.status, "active");
  assert.match(receipt.consent_receipt_id, /^consent_[a-f0-9]{24}$/);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await loadDataAuthorization(path, { now: NOW })).active, true);

  await assert.rejects(
    revokeDataAuthorization(path),
    (error) => error.code === "DATA_AUTHORIZATION_REVOKE_CONFIRMATION_REQUIRED"
  );
  const revoked = await revokeDataAuthorization(path, {
    confirm: DATA_AUTHORIZATION_REVOKE_CONFIRMATION,
    now: "2026-07-25T09:00:00.000Z"
  });
  assert.equal(revoked.status, "revoked");
  assert.equal((await loadDataAuthorization(path, { now: NOW })).active, false);
});

test("授权拒绝新增来源、扩大字段和复制原始源文件", () => {
  const unknownSource = validAuthorization();
  unknownSource.enabled_sources.push("private_messages");
  assert.ok(validateDataAuthorization(unknownSource).some((item) =>
    item.path === "enabled_sources" && item.code === "value_outside_allowlist"
  ));

  const expandedFields = validAuthorization();
  expandedFields.hermes_fields.push("raw_url");
  assert.ok(validateDataAuthorization(expandedFields).some((item) =>
    item.path === "hermes_fields" && item.code === "value_outside_allowlist"
  ));

  const copiesRaw = validAuthorization();
  copiesRaw.retention_days.source_files_copied_by_project = 7;
  assert.ok(validateDataAuthorization(copiesRaw).some((item) =>
    item.code === "project_must_not_copy_source_files"
  ));
});

test("规则按真实分布精选强中信号，弱信号不变成负向推断", async () => {
  const receipt = await configuredReceipt();
  const batch = buildBehaviorEvidenceBatch({
    profileId: PROFILE_ID,
    authorization: receipt,
    now: NOW,
    sources: {
      watch_history: [
        history("BV_HIGH", "深度访谈", 0.95, "2026-07-20T08:00:00.000Z"),
        history("BV_REPEAT", "技术播客", 0.55, "2026-07-18T08:00:00.000Z"),
        history("BV_REPEAT", "技术播客", 0.5, "2026-07-19T08:00:00.000Z"),
        history("BV_WEAK", "偶然点开", 0.02, "2026-07-17T08:00:00.000Z"),
        {
          ...history("BV_BROKEN", "异常进度", 0.9, "2026-07-16T08:00:00.000Z"),
          duration: 100,
          progress: 500
        }
      ],
      favorites: [
        { bvid: "BV_FAV", title: "收藏的长谈", up_name: "公开UP", category: "知识" }
      ],
      follows: [
        { name: "关注的公开UP", video_titles: ["代表作"] }
      ],
      likes: [],
      project_feedback: [
        { video_id: "BV_SCENE", title: "场景不合适样本", action: "not_fit_scene" }
      ]
    }
  });

  assert.equal(validateBehaviorEvidenceBatch(batch).length, 0);
  assert.equal(validateHermesPayloadSafety(batch).length, 0);
  assert.equal(batch.calibration.sample_size, 5);
  assert.ok(batch.summary.strong_count >= 3);
  assert.ok(batch.summary.exclusions.weak_signal >= 1);
  assert.ok(batch.summary.exclusions.invalid_or_anomalous >= 1);
  assert.ok(batch.evidence.some((item) =>
    item.public_content_id === "BV_REPEAT"
      && item.interaction_signals.includes("repeat_view")
  ));
  assert.equal(batch.evidence.filter((item) => item.public_content_id === "BV_REPEAT").length, 1);
  assert.equal(batch.summary.aggregated_repeat_events, 1);
  assert.ok(batch.evidence.some((item) =>
    item.public_content_id === "BV_SCENE"
      && item.selection_reasons.includes("explicit_scene_feedback")
  ));
  assert.equal(batch.evidence.some((item) => item.public_content_id === "BV_WEAK"), false);
  for (const item of batch.evidence) {
    assert.equal(Object.hasOwn(item, "watched_at"), false);
    assert.equal(Object.hasOwn(item, "completion_ratio"), false);
    assert.equal(Object.hasOwn(item, "url"), false);
  }
  assert.equal(JSON.stringify(batch).includes("cookie"), false);
  assert.equal(JSON.stringify(batch).includes("UID"), false);
});

test("画像策展请求携带精选逐条证据并保持契约与隐私校验通过", async () => {
  const receipt = await configuredReceipt();
  const batch = buildBehaviorEvidenceBatch({
    profileId: "profile_tech_analyst",
    authorization: { ...receipt, profile_ids: ["profile_tech_analyst"] },
    now: NOW,
    sources: {
      favorites: [{ bvid: "BV_FAV", title: "Agent 架构访谈", up_name: "公开UP", category: "科技" }]
    }
  });
  const profiles = JSON.parse(await readFile(new URL("../data/user-profiles.json", import.meta.url), "utf8"));
  const profile = profiles.find((item) => item.profile_id === "profile_tech_analyst");
  const request = buildProfileCuratorRequest({
    profile,
    evidenceSummaries: [],
    behaviorEvidenceBatch: batch,
    allowedSceneIds: ["commute"],
    requestId: "req_task014_profile",
    now: NOW
  });
  assert.equal(validateProfileCuratorRequest(request).length, 0);
  assert.equal(request.hermes_input.behavior_evidence_batch.batch_id, batch.batch_id);
  assert.equal(request.hermes_input.behavior_evidence_batch.evidence.length, 1);
  assert.match(request.instructions, /规则精选/);
  assert.equal(validateHermesPayloadSafety(request.hermes_input).length, 0);
  const summary = toProfileEvidenceSummary(batch);
  assert.match(summary.summary, /弱信号仅被丢弃，不推断为不喜欢/);
});

test("证据存储为 0600，按画像删除必须先预览并确认", async () => {
  const receipt = await configuredReceipt();
  const batch = buildBehaviorEvidenceBatch({
    profileId: PROFILE_ID,
    authorization: receipt,
    now: NOW,
    sources: {
      favorites: [{ bvid: "BV_FAV", title: "收藏内容", up_name: "公开UP", category: "知识" }]
    }
  });
  const directory = await mkdtemp(join(tmpdir(), "task014-evidence-"));
  const store = new BehaviorEvidenceStore(join(directory, "evidence"));
  const saved = await store.write(batch);
  assert.equal((await stat(saved.path)).mode & 0o777, 0o600);
  assert.equal((await store.inspectPermissions()).passed, true);
  const preview = await store.deletionPreview(PROFILE_ID);
  assert.deepEqual(preview.batch_ids, [batch.batch_id]);
  await assert.rejects(
    store.deleteForProfile(PROFILE_ID),
    (error) => error.code === "EVIDENCE_DELETE_CONFIRMATION_REQUIRED"
  );
  const deleted = await store.deleteForProfile(PROFILE_ID, {
    confirm: DELETE_PROFILE_EVIDENCE_CONFIRMATION
  });
  assert.equal(deleted.deleted, true);
  assert.deepEqual((await store.list()), []);
});

test("授权范围外的画像或来源不能生成证据", async () => {
  const receipt = await configuredReceipt();
  assert.throws(
    () => buildBehaviorEvidenceBatch({
      profileId: "other_profile",
      authorization: receipt,
      now: NOW,
      sources: { favorites: [{ title: "越权" }] }
    }),
    (error) => error.code === "PROFILE_OUTSIDE_AUTHORIZATION"
  );
  const limited = { ...receipt, enabled_sources: ["favorites"] };
  assert.throws(
    () => buildBehaviorEvidenceBatch({
      profileId: PROFILE_ID,
      authorization: limited,
      now: NOW,
      sources: { watch_history: [history("BV_X", "越权来源", 1, NOW)] }
    }),
    (error) => error.code === "SOURCE_OUTSIDE_AUTHORIZATION"
  );
});

test("新画像从中性基线生成 Hermes 影子预览且不写正式画像", async () => {
  const receipt = await configuredReceipt();
  const batch = buildBehaviorEvidenceBatch({
    profileId: PROFILE_ID,
    authorization: receipt,
    now: NOW,
    sources: {
      favorites: [{ bvid: "BV_BOOT", title: "AI Agent 工程实践", up_name: "公开UP", category: "科技" }]
    }
  });
  const { profile, request } = buildInitialProfilePreviewRequest({
    behaviorEvidenceBatch: batch,
    sceneCards: [{ scene_id: "commute" }],
    requestId: "req_task014_bootstrap",
    now: NOW
  });
  assert.equal(profile.profile_id, PROFILE_ID);
  assert.deepEqual(request.allowed_creator_keys, ["公开UP"]);
  assert.deepEqual(profile.interest_weights, {
    topics: {},
    content_types: {},
    creator_styles: {}
  });
  const evidenceRef = request.evidence_refs.find((item) => item.kind === "aggregated_behavior");
  const patch = {
    schema_version: "1.0",
    contract_type: "ProfilePatch",
    generated_by: {
      runtime: "hermes",
      role: "profile_curator",
      prompt_version: request.prompt_version
    },
    evidence_refs: structuredClone(request.evidence_refs),
    field_confidence: [{
      field: "op_ai",
      status: "known",
      score: 0.9,
      evidence_ref_ids: [evidenceRef.ref_id]
    }],
    generated_at: request.created_at,
    valid_until: request.result_valid_until,
    fallback_reasons: [],
    review_reasons: [],
    profile_id: request.profile_id,
    base_profile_version: request.base_profile_version,
    operations: [{
      operation_id: "op_ai",
      operation: "adjust_interest_weight",
      scope: "global",
      scene_id: null,
      group: "topics",
      key: "AI",
      numeric_value: 0.09,
      level_value: null,
      effective_until: null,
      explanation: "精选行为证据持续出现 AI 主题。",
      evidence_ref_ids: [evidenceRef.ref_id]
    }],
    patch_explanation: "根据精选强信号建立首个可撤销画像预览。"
  };
  const prompt = buildHermesProfilePreviewPrompt(request);
  assert.match(prompt, /不得调用任何工具/);
  assert.match(prompt, /task-014-initial-profile-preview-v1/);
  assert.match(prompt, /generated_at 必须逐字复制/);
  assert.match(prompt, /不得填写 behavior_evidence_batch 内单条 evidence_id/);
  const parsed = parseHermesProfilePreviewOutput(`\`\`\`json\n${JSON.stringify(patch)}\n\`\`\``);
  const preview = resolveInitialProfilePreview({
    profile,
    request,
    hermesOutput: parsed,
    behaviorEvidenceBatch: batch,
    now: NOW
  });
  assert.equal(preview.status, "awaiting_product_review");
  assert.equal(preview.writes_formal_profile, false);
  assert.equal(preview.resolution.profile.interest_weights.topics.AI, 0.09);
  const directory = await mkdtemp(join(tmpdir(), "task014-profile-preview-"));
  const saved = await new ProfilePreviewStore(directory).write(preview);
  assert.equal((await stat(saved.path)).mode & 0o777, 0o600);
  assert.deepEqual(summarizeProfilePreview(preview).top_weights.topics, [
    { key: "AI", weight: 0.09 }
  ]);
  const store = new ProfilePreviewStore(directory);
  assert.equal((await store.deletionPreview(PROFILE_ID)).preview_count, 1);
  await assert.rejects(
    store.deleteForProfile(PROFILE_ID),
    (error) => error.code === "PROFILE_PREVIEW_DELETE_CONFIRMATION_REQUIRED"
  );
  assert.equal((await store.deleteForProfile(PROFILE_ID, {
    confirm: DELETE_PROFILE_PREVIEW_CONFIRMATION
  })).deleted, true);
  assert.equal((await store.deletionPreview(PROFILE_ID)).preview_count, 0);
});

async function configuredReceipt() {
  const directory = await mkdtemp(join(tmpdir(), "task014-receipt-"));
  return configureDataAuthorization(
    join(directory, "authorization.json"),
    validAuthorization(),
    { confirm: DATA_AUTHORIZATION_CONFIRMATION, now: NOW }
  );
}

function validAuthorization() {
  return {
    schema_version: "1.0",
    profile_ids: [PROFILE_ID],
    enabled_sources: ["watch_history", "favorites", "follows", "likes", "project_feedback"],
    hermes_fields: [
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
    ],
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
    granted_at: NOW,
    expires_at: "2027-07-25T08:00:00.000Z",
    purpose: "测试真实画像启动边界"
  };
}

function history(videoId, title, completion, watchedAt) {
  return {
    bvid: videoId,
    title,
    author_name: "公开UP",
    tag_name: "知识",
    view_at: watchedAt,
    duration: 1000,
    progress: Math.round(1000 * completion)
  };
}
