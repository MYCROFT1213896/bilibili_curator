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
  buildBehaviorEvidenceBatch,
  configureDataAuthorization,
  createAuthorizationTemplate,
  loadDataAuthorization,
  revokeDataAuthorization,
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
