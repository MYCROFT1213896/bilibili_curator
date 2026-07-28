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
  REJECT_PROFILE_PREVIEW_CONFIRMATION,
  attachFollowRelationships,
  buildAdjudicatedInsight,
  buildAdjudicationReview,
  buildBehaviorEvidenceBatch,
  buildHermesProfilePreviewPrompt,
  buildHermesProfileRevisionPrompt,
  buildInitialProfilePreviewRequest,
  buildProfileRevisionRequest,
  configureDataAuthorization,
  createAuthorizationTemplate,
  formatDateInTimeZone,
  loadDataAuthorization,
  materializeInitialProfileInsight,
  parseHermesProfilePreviewOutput,
  resolveInitialProfilePreview,
  revokeDataAuthorization,
  summarizeProfilePreview,
  toProfileEvidenceSummary,
  validateBehaviorEvidenceBatch,
  validateDataAuthorization,
  validateInitialProfileInsight,
  validateInitialProfileInsightDraft,
  validateProfileRevisionDraft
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

test("数据管道只做白名单提取，全量事实交给 Hermes", async () => {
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
  assert.equal(batch.calibration, undefined);
  assert.equal(batch.summary.strong_count, undefined);
  assert.equal(batch.summary.population.signal_strengths, undefined);
  assert.ok(batch.evidence.some((item) =>
    item.public_content_id === "BV_REPEAT"
      && item.repeat_count === 2
  ));
  assert.equal(batch.evidence.filter((item) => item.public_content_id === "BV_REPEAT").length, 2);
  assert.equal(batch.summary.aggregated_repeat_events, 1);
  assert.ok(batch.evidence.some((item) =>
    item.public_content_id === "BV_SCENE"
      && item.explicit_project_feedback === "not_fit_scene"
  ));
  assert.ok(batch.evidence.some((item) =>
    item.public_content_id === "BV_WEAK"
      && item.completion_ratio === 0.02
  ));
  for (const item of batch.evidence) {
    assert.equal(Object.hasOwn(item, "watched_at"), true);
    assert.match(item.watched_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/);
    assert.match(item.watched_date, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(Object.hasOwn(item, "evidence_strength"), false);
    assert.equal(Object.hasOwn(item, "rule_confidence"), false);
    assert.equal(Object.hasOwn(item, "selection_reasons"), false);
    assert.equal(Object.hasOwn(item, "url"), false);
  }
  assert.equal(JSON.stringify(batch).includes("cookie"), false);
  assert.equal(JSON.stringify(batch).includes("UID"), false);
});

test("精确观看时间按声明时区生成本地日期，且事实分布不含代码判断", async () => {
  const receipt = await configuredReceipt();
  const batch = buildBehaviorEvidenceBatch({
    profileId: PROFILE_ID,
    authorization: receipt,
    now: NOW,
    timeZone: "Asia/Shanghai",
    sources: {
      watch_history: [
        {
          ...history("BV_MIDNIGHT_1", "跨本地午夜前", 0.5, "2026-07-18T15:59:59.000Z"),
          author_name: "创作者甲",
          tag_name: "科技"
        },
        {
          ...history("BV_MIDNIGHT_2", "跨本地午夜后", 0.5, "2026-07-18T16:00:01.000Z"),
          author_name: "创作者甲",
          tag_name: "科技"
        },
        {
          ...history("BV_UTC_CROSS", "UTC 日期与本地日期不同", 0.5, "2026-07-18T20:55:01.000Z"),
          author_name: "创作者乙",
          tag_name: "知识"
        }
      ]
    }
  });

  assert.equal(formatDateInTimeZone("2026-07-18T20:55:01.000Z", "Asia/Shanghai"), "2026-07-19");
  assert.equal(batch.analysis_timezone, "Asia/Shanghai");
  assert.deepEqual(
    batch.evidence.map((item) => [item.watched_at, item.watched_date]),
    [
      ["2026-07-18T15:59:59.000Z", "2026-07-18"],
      ["2026-07-18T16:00:01.000Z", "2026-07-19"],
      ["2026-07-18T20:55:01.000Z", "2026-07-19"]
    ]
  );
  assert.deepEqual(batch.summary.population.temporal_distribution, {
    timezone: "Asia/Shanghai",
    first_watched_at: "2026-07-18T15:59:59.000Z",
    last_watched_at: "2026-07-18T20:55:01.000Z",
    active_day_count: 2,
    events_by_local_date: [
      { date: "2026-07-18", event_count: 1 },
      { date: "2026-07-19", event_count: 2 }
    ]
  });
  assert.equal(batch.summary.population.category_statistics.length, 2);
  assert.equal(batch.summary.population.creator_statistics.length, 2);
  const serialized = JSON.stringify(batch.summary.population);
  for (const forbidden of [
    "burst_score",
    "stability_score",
    "preference_score",
    "peak_day_share",
    "is_burst"
  ]) {
    assert.equal(serialized.includes(forbidden), false);
  }
  assert.equal(validateBehaviorEvidenceBatch(batch).length, 0);

  const mismatch = structuredClone(batch);
  mismatch.evidence[2].watched_date = "2026-07-18";
  assert.ok(validateBehaviorEvidenceBatch(mismatch).some((item) =>
    item.code === "watched_at_date_mismatch"
  ));

  const dateOnly = structuredClone(batch);
  delete dateOnly.analysis_timezone;
  for (const item of dateOnly.evidence) delete item.watched_at;
  delete dateOnly.summary.population.temporal_distribution;
  for (const item of dateOnly.summary.population.category_statistics) {
    delete item.temporal_distribution;
  }
  for (const item of dateOnly.summary.population.creator_statistics) {
    delete item.temporal_distribution;
  }
  assert.equal(validateBehaviorEvidenceBatch(dateOnly).length, 0);
  assert.equal(dateOnly.evidence.some((item) => Object.hasOwn(item, "watched_at")), false);
  const dateOnlyRequest = buildInitialProfilePreviewRequest({
    behaviorEvidenceBatch: dateOnly,
    sceneCards: [],
    requestId: "req_date_only_compatibility",
    now: NOW
  }).request;
  assert.equal(dateOnlyRequest.analysis_input.precise_time_available, false);
  assert.match(buildHermesProfilePreviewPrompt(dateOnlyRequest), /precise_time_unavailable/);

  const missingTime = structuredClone(dateOnly);
  delete missingTime.evidence[0].watched_date;
  assert.ok(validateBehaviorEvidenceBatch(missingTime).some((item) =>
    item.code === "watch_time_required"
  ));
});

test("旧日期授权继续生成 watched_date，不会静默扩大为精确时间", async () => {
  const currentReceipt = await configuredReceipt();
  const dateOnlyReceipt = {
    ...currentReceipt,
    hermes_fields: currentReceipt.hermes_fields.filter((field) =>
      !["watched_at", "analysis_timezone", "temporal_distribution"].includes(field)
    )
  };
  const batch = buildBehaviorEvidenceBatch({
    profileId: PROFILE_ID,
    authorization: dateOnlyReceipt,
    now: NOW,
    sources: {
      watch_history: [
        history("BV_OLD_AUTH", "旧授权日期证据", 0.5, "2026-07-18T20:55:01.000Z")
      ]
    }
  });
  assert.equal(batch.evidence[0].watched_date, "2026-07-19");
  assert.equal(Object.hasOwn(batch.evidence[0], "watched_at"), false);
  assert.equal(Object.hasOwn(batch, "analysis_timezone"), false);
  assert.equal(Object.hasOwn(batch.summary.population, "temporal_distribution"), false);
  assert.equal(validateBehaviorEvidenceBatch(batch).length, 0);
});

test("同夜、三天集中和跨三个月样本只生成可供 Hermes 判断的计数事实", async () => {
  const receipt = await configuredReceipt();
  const sameNight = Array.from({ length: 17 }, (_, index) => ({
    ...history(
      `BV_FOOTBALL_${index}`,
      `足球赛事 ${index}`,
      0.05,
      new Date(Date.parse("2026-07-18T12:00:00.000Z") + index * 600_000).toISOString()
    ),
    author_name: "达芬奇矩阵",
    tag_name: "体育"
  }));
  const threeDayBurst = Array.from({ length: 22 }, (_, index) => ({
    ...history(
      `BV_ORANGE_${index}`,
      `橙飞内容 ${index}`,
      0.4,
      new Date(Date.parse("2026-07-08T08:00:00.000Z") + (index % 3) * 86_400_000 + index * 60_000).toISOString()
    ),
    author_name: "橙飞一下",
    tag_name: "生活"
  }));
  const threeMonths = [
    "2026-04-20T12:00:00.000Z",
    "2026-05-20T12:00:00.000Z",
    "2026-06-20T12:00:00.000Z",
    "2026-07-20T12:00:00.000Z"
  ].map((watchedAt, index) => ({
    ...history(`BV_SPREAD_${index}`, `跨月主题 ${index}`, 0.7, watchedAt),
    author_name: "跨月创作者",
    tag_name: "知识"
  }));
  const batch = buildBehaviorEvidenceBatch({
    profileId: PROFILE_ID,
    authorization: receipt,
    now: NOW,
    sources: { watch_history: [...sameNight, ...threeDayBurst, ...threeMonths] }
  });
  const creators = new Map(
    batch.summary.population.creator_statistics.map((item) => [item.creator_name, item])
  );
  assert.equal(creators.get("达芬奇矩阵").event_count, 17);
  assert.equal(creators.get("达芬奇矩阵").temporal_distribution.active_day_count, 1);
  assert.equal(creators.get("橙飞一下").event_count, 22);
  assert.equal(creators.get("橙飞一下").temporal_distribution.active_day_count, 3);
  assert.equal(creators.get("跨月创作者").temporal_distribution.active_day_count, 4);
  assert.deepEqual(
    creators.get("跨月创作者").temporal_distribution.events_by_local_date.map((item) => item.date),
    ["2026-04-20", "2026-05-20", "2026-06-20", "2026-07-20"]
  );
  assert.equal(validateBehaviorEvidenceBatch(batch).length, 0);
});

test("画像策展请求携带全量白名单事实并保持契约与隐私校验通过", async () => {
  const receipt = await configuredReceipt();
  const batch = buildBehaviorEvidenceBatch({
    profileId: "profile_tech_analyst",
    authorization: { ...receipt, profile_ids: ["profile_tech_analyst"] },
    now: NOW,
    sources: {
      watch_history: [
        history("BV_WATCH", "Agent 架构访谈", 0.9, "2026-07-20T08:00:00.000Z")
      ],
      favorites: [
        { bvid: "BV_FAV", title: "收藏的 Agent 视频", up_name: "公开UP", category: "科技" }
      ],
      follows: [{ name: "关注的公开UP", video_titles: ["代表作"] }],
      likes: [{ bvid: "BV_LIKE", title: "点赞的视频", up_name: "公开UP" }]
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
  assert.equal(
    request.hermes_input.behavior_evidence_batch.evidence.some(
      (item) => ["BV_FAV", "BV_LIKE"].includes(item.public_content_id)
    ),
    false,
    "收藏列表只用于来源完整性统计，不能伪造成偏好事件"
  );
  assert.equal(batch.creator_relationships[0].creator_name, "关注的公开UP");
  assert.equal(batch.creator_relationships[0].recency_band, "unknown");
  assert.match(request.instructions, /没有代码信号分级/);
  assert.equal(validateHermesPayloadSafety(request.hermes_input).length, 0);
  const summary = toProfileEvidenceSummary(batch);
  assert.match(summary.summary, /全部交给 Hermes/);
  assert.match(summary.summary, /未做信号分级、偏好打分或抽样/);
});

test("全量白名单证据送入 Hermes，不设置抽样或条数上限", async () => {
  const receipt = await configuredReceipt();
  const watchHistory = Array.from({ length: 300 }, (_, index) => ({
    ...history(
      `BV_SAMPLE_${index}`,
      `代表性内容 ${index}`,
      index % 3 === 0 ? 0.9 : index % 3 === 1 ? 0.4 : 0.05,
      new Date(Date.parse(NOW) - (index % 90) * 86_400_000).toISOString()
    ),
    author_name: `创作者${index % 70}`,
    tag_name: `分区${index % 30}`
  }));
  const batch = buildBehaviorEvidenceBatch({
    profileId: PROFILE_ID,
    authorization: receipt,
    now: NOW,
    sources: { watch_history: watchHistory }
  });
  assert.equal(batch.summary.valid_event_count, 300);
  assert.equal(batch.summary.population_content_count, 300);
  assert.equal(batch.summary.semantic_evidence_count, 300);
  assert.equal(batch.summary.truncated_note, null);
  // 全量证据覆盖所有分区
  assert.ok(batch.summary.population.category_statistics.length >= 25);
  assert.ok(batch.evidence.some((item) => item.completion_ratio === 0.05));
  assert.ok(batch.evidence.some((item) => item.watched_date.startsWith("2026-04")));
  // 无抽样诊断字段
  assert.equal(batch.summary.selected_count, undefined);
  assert.equal(batch.summary.unsampled_but_aggregated_count, undefined);
  assert.equal(batch.summary.sampling, undefined);
  // 契约校验通过
  assert.equal(validateBehaviorEvidenceBatch(batch).length, 0);
});

test("创作者统计只保留事实，不计算 affinity 准入门槛", async () => {
  const receipt = await configuredReceipt();
  const target = Array.from({ length: 12 }, (_, index) => ({
    ...history(
      `BV_TARGET_${index}`,
      `目标创作者内容 ${index}`,
      0.9,
      new Date(Date.parse(NOW) - index * 86_400_000).toISOString()
    ),
    author_name: "偶尔常看但未钟爱的创作者"
  }));
  const longTail = Array.from({ length: 500 }, (_, index) => ({
    ...history(
      `BV_TAIL_${index}`,
      `长尾内容 ${index}`,
      0.2,
      new Date(Date.parse(NOW) - (index % 60) * 86_400_000).toISOString()
    ),
    author_name: `长尾创作者${index}`
  }));
  const batch = buildBehaviorEvidenceBatch({
    profileId: PROFILE_ID,
    authorization: receipt,
    now: NOW,
    sources: { watch_history: [...target, ...longTail] }
  });
  const creator = batch.summary.population.creator_statistics.find(
    (item) => item.creator_name === "偶尔常看但未钟爱的创作者"
  );
  assert.equal(creator.event_count, 12);
  assert.equal(creator.unique_content_count, 12);
  assert.ok(creator.event_share < 0.03);
  assert.equal(Object.hasOwn(creator, "affinity_eligible"), false);
  assert.equal(Object.hasOwn(batch.summary.population, "creator_affinity_gate"), false);
  assert.equal(batch.summary.semantic_evidence_count, batch.summary.valid_event_count);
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

// Phase 2+3 验证：全量入 Hermes、规则只验事实、basis 标注纪律、分场景 + 三态创作者
test("Hermes 多维初始画像 v3：全量证据、basis 标注、分场景偏好、三态创作者亲和、产品复核关闭", async () => {
  const receipt = await configuredReceipt();
  const batch = buildBehaviorEvidenceBatch({
    profileId: PROFILE_ID,
    authorization: receipt,
    now: NOW,
    sources: {
      watch_history: [
        { ...history("BV_AI_1", "AI Agent 工程实践", 0.95, "2026-07-20T08:00:00.000Z"), author_name: "工程甲" },
        { ...history("BV_AI_2", "大模型应用复盘", 0.9, "2026-07-19T08:00:00.000Z"), author_name: "工程乙" },
        { ...history("BV_AI_3", "Agent 架构访谈", 0.85, "2026-06-18T08:00:00.000Z"), author_name: "工程甲" },
        { ...history("BV_AI_4", "提示工程案例", 0.8, "2026-06-17T08:00:00.000Z"), author_name: "工程乙" },
        { ...history("BV_FILM_1", "电影创作幕后", 0.7, "2026-07-16T08:00:00.000Z"), author_name: "电影甲", tag_name: "影视" },
        { ...history("BV_FOOD_1", "地方饮食纪录", 0.6, "2026-07-15T08:00:00.000Z"), author_name: "美食甲", tag_name: "美食" }
      ]
    }
  });

  // Phase 1：全量证据（6条）都送入 Hermes
  const { profile, request } = buildInitialProfilePreviewRequest({
    behaviorEvidenceBatch: batch,
    sceneCards: [{ scene_id: "commute" }],
    requestId: "req_task014_bootstrap",
    now: NOW
  });
  assert.equal(profile, null);
  assert.equal(request.request_type, "InitialProfileInsightRequest");
  assert.equal(request.analysis_input.analysis_mode, "full-population-single-pass-v1");
  assert.equal(request.analysis_input.population_summary.valid_event_count, 6);
  // 全量证据字段（而非 160-sample representative_evidence）
  assert.equal(request.analysis_input.semantic_evidence.length, 6);
  assert.equal(request.analysis_input.semantic_evidence_total_count, 6);
  assert.equal(request.analysis_input.semantic_evidence_window, null);
  assert.equal(request.analysis_input.representative_evidence, undefined);
  assert.equal(request.analysis_input.sampling_diagnostics, undefined);


  // Phase 2+3：新 Schema v3.0 — basis + 分场景 + 三态创作者亲和
  const evidenceRefs = request.analysis_input.semantic_evidence.map((_, index) => ({
    type: "evidence",
    index
  }));
  const insight = buildValidInsight(request, evidenceRefs);
  assert.equal(validateInitialProfileInsight(insight, request).length, 0, "有效画像应通过校验");

  // Prompt 使用新版本号、包含 basis 指令
  const prompt = buildHermesProfilePreviewPrompt(request);
  assert.match(prompt, /不得调用任何工具/);
  assert.match(prompt, /task-014-initial-profile-insight-v8/);
  assert.match(prompt, /basis/);
  assert.match(prompt, /1–3 天/);
  assert.match(prompt, /跨维语义去重/);
  assert.match(prompt, /scene_preferences 必须严格返回 \[\]/);
  assert.match(prompt, /优先推荐.*近期可试.*不要据此推荐.*数据边界/s);
  assert.match(prompt, /\{"type":"creator","name":"creator_statistics 中的创作者原名"\}/);
  const promptPayload = JSON.parse(prompt.slice(prompt.lastIndexOf("\n\n") + 2));
  assert.equal(
    promptPayload.request.analysis_input.semantic_evidence.rows.length,
    request.analysis_input.semantic_evidence.length,
    "紧凑投影仍须包含全部语义证据"
  );
  assert.equal(promptPayload.request.analysis_input.semantic_evidence.index_base, 0);
  assert.deepEqual(
    promptPayload.request.analysis_input.semantic_evidence.columns,
    [
      "title",
      "creator_name",
      "category",
      "watched_at_or_date",
      "duration_seconds",
      "watched_duration_seconds",
      "completion_ratio"
    ]
  );
  assert.equal(
    promptPayload.request.analysis_input.semantic_evidence.rows[0][0],
    request.analysis_input.semantic_evidence[0].title,
    "紧凑投影不能丢失标题"
  );
  assert.equal(
    promptPayload.request.analysis_input.population_summary.creator_statistics.rows.length,
    request.analysis_input.population_summary.creator_statistics.length,
    "紧凑投影仍须包含全部创作者统计"
  );
  assert.deepEqual(
    promptPayload.request.analysis_input.population_summary.creator_statistics.columns,
    [
      "creator_name",
      "event_count",
      "unique_content_count",
      "active_day_count",
      "event_share",
      "watched_hours",
      "first_watched_at",
      "last_watched_at"
    ],
    "创作者聚合保留终局判断所需的精确计数和自身时间跨度"
  );
  assert.equal(
    promptPayload.request.analysis_input.creator_relationships.rows.length,
    request.analysis_input.creator_relationships.length,
    "紧凑投影仍须包含全部关注关系"
  );
  assert.equal(prompt.includes(request.analysis_input.semantic_evidence[0].evidence_id), false,
    "Hermes 不需要复制不透明 evidence_id"
  );
  // Prompt 不再接受 slice insights（slice 模式已删除）
  assert.equal(buildHermesProfilePreviewPrompt.length, 1);

  // materializeInitialProfileInsight 只做封装，不降级或删除结论
  const draft = {
    limitations: structuredClone(insight.coverage.limitations),
    dimensions: structuredClone(insight.dimensions),
    overall_summary: insight.overall_summary,
    uncertainty_notes: structuredClone(insight.uncertainty_notes)
  };
  assert.equal(validateInitialProfileInsightDraft(draft, request).length, 0);
  const malformedDraft = {
    ...structuredClone(draft),
    limitations: { text: "错误类型" },
    uncertainty_notes: "错误类型"
  };
  assert.doesNotThrow(() => validateInitialProfileInsightDraft(malformedDraft, request));
  assert.ok(validateInitialProfileInsightDraft(malformedDraft, request).some((item) =>
    item.path === "limitations" && item.code === "invalid_array"
  ));
  const materialized = materializeInitialProfileInsight(draft, request);
  assert.equal(materialized.dimensions.stable_interests.length, 1, "materialize 不降级稳定兴趣");
  assert.equal(materialized.dimensions.stable_interests[0].label, "AI 工程与应用");
  assert.equal(
    materialized.dimensions.stable_interests[0].supporting_refs[0].evidence_id,
    request.analysis_input.semantic_evidence[0].evidence_id,
    "结构化证据下标应回填真实 evidence_id"
  );
  const indexedFactDraft = structuredClone(draft);
  indexedFactDraft.dimensions.stable_interests[0].supporting_refs = [
    { type: "creator", index: 0 },
    { type: "category", index: 0 }
  ];
  assert.equal(validateInitialProfileInsightDraft(indexedFactDraft, request).length, 0);
  const indexedFactInsight = materializeInitialProfileInsight(indexedFactDraft, request);
  assert.equal(
    indexedFactInsight.dimensions.stable_interests[0].supporting_refs[0].name,
    request.analysis_input.population_summary.creator_statistics[0].creator_name
  );
  assert.equal(
    indexedFactInsight.dimensions.stable_interests[0].supporting_refs[1].name,
    request.analysis_input.population_summary.category_statistics[0].category
  );
  const namedFactDraft = structuredClone(draft);
  namedFactDraft.dimensions.stable_interests[0].supporting_refs = [
    {
      type: "creator",
      name: request.analysis_input.population_summary.creator_statistics[0].creator_name
    },
    {
      type: "category",
      name: request.analysis_input.population_summary.category_statistics[0].category
    }
  ];
  assert.equal(validateInitialProfileInsightDraft(namedFactDraft, request).length, 0);
  const namedFactInsight = materializeInitialProfileInsight(namedFactDraft, request);
  assert.equal(
    namedFactInsight.dimensions.stable_interests[0].supporting_refs[0].fact_ref,
    request.analysis_input.population_summary.creator_statistics[0].fact_ref
  );
  assert.equal(
    namedFactInsight.dimensions.stable_interests[0].supporting_refs[1].fact_ref,
    request.analysis_input.population_summary.category_statistics[0].fact_ref
  );

  // 动机表述是否合理交给 Hermes 与产品负责人，本地不做关键词判断。
  const badMotive = structuredClone(insight);
  badMotive.dimensions.stable_interests[0].basis = "observed";
  badMotive.dimensions.stable_interests[0].explanation = "用户快速划走大量内容，没有深度兴趣。";
  assert.equal(validateInitialProfileInsight(badMotive, request).length, 0);

  const missingReference = structuredClone(insight);
  missingReference.dimensions.stable_interests[0].supporting_refs = [];
  assert.ok(validateInitialProfileInsight(missingReference, request).some((item) =>
    item.code === "non_empty_array_required"
  ), "空数组应拒绝");

  // v8 恢复真实存在性校验：自由文本和不存在的结构化引用都必须拒绝。
  const freeformReference = structuredClone(insight);
  freeformReference.dimensions.stable_interests[0].supporting_refs = [
    "创作者工程甲 4 天内集中出现 6 次"
  ];
  assert.ok(validateInitialProfileInsight(freeformReference, request).some((item) =>
    item.code === "invalid_reference_object"
  ), "自由文本引用应被拒绝");
  const missingStructuredReference = structuredClone(insight);
  missingStructuredReference.dimensions.stable_interests[0].supporting_refs = [{
    type: "creator",
    name: "不存在的创作者"
  }];
  assert.ok(validateInitialProfileInsight(missingStructuredReference, request).some((item) =>
    item.code === "creator_reference_not_found"
  ));
  const outOfRangeEvidence = structuredClone(insight);
  outOfRangeEvidence.dimensions.stable_interests[0].supporting_refs = [{
    type: "evidence",
    index: request.analysis_input.semantic_evidence.length
  }];
  assert.ok(validateInitialProfileInsight(outOfRangeEvidence, request).some((item) =>
    item.code === "evidence_index_out_of_range"
  ));
  const outOfRangeCreator = structuredClone(insight);
  outOfRangeCreator.dimensions.stable_interests[0].supporting_refs = [{
    type: "creator",
    index: request.analysis_input.population_summary.creator_statistics.length
  }];
  assert.ok(validateInitialProfileInsight(outOfRangeCreator, request).some((item) =>
    item.code === "creator_index_out_of_range"
  ));
  const mismatchedCreatorObservation = structuredClone(insight);
  mismatchedCreatorObservation.dimensions.creator_observations = [{
    creator_name: request.analysis_input.population_summary.creator_statistics[0].creator_name,
    affinity: "watch_only",
    confidence: 0.6,
    explanation: "测试创作者观察必须引用同一创作者。",
    supporting_refs: [{
      type: "creator",
      name: request.analysis_input.population_summary.creator_statistics[1].creator_name
    }]
  }];
  assert.ok(validateInitialProfileInsight(mismatchedCreatorObservation, request).some((item) =>
    item.code === "creator_observation_reference_mismatch"
  ));
  const mismatchedScope = structuredClone(insight);
  mismatchedScope.dimensions.stable_interests[0].temporal_scope = "recent";
  assert.ok(validateInitialProfileInsight(mismatchedScope, request).some((item) =>
    item.code === "stable_dimension_scope_mismatch"
  ));
  const unsupportedScene = structuredClone(insight);
  unsupportedScene.dimensions.scene_preferences = [{
    scene_id: "commute",
    basis: "inferred",
    confidence: 0.6,
    recommendation: "通勤时尝试声音主导内容。",
    explanation: "仅由内容适配推断。",
    supporting_refs: [evidenceRefs[0]]
  }];
  assert.ok(validateInitialProfileInsight(unsupportedScene, request).some((item) =>
    item.code === "direct_scene_evidence_unavailable"
  ), "没有直接场景事实时，即使 inferred 也必须留空");

  // confirmed 是否合理也不由本地硬门决定。
  const confirmedNoSignal = structuredClone(insight);
  confirmedNoSignal.dimensions.creator_observations = [{
    creator_name: "工程甲",
    affinity: "confirmed",
    confidence: 0.9,
    explanation: "多次出现，高完成度。",
    supporting_refs: [{ type: "creator", name: "工程甲" }, evidenceRefs[0]]
  }];
  assert.equal(validateInitialProfileInsight(confirmedNoSignal, request).length, 0);

  // Phase 3 验证：watch_only 不需要正向信号，合法
  const watchOnly = structuredClone(insight);
  watchOnly.dimensions.creator_observations = [{
    creator_name: "工程甲",
    affinity: "watch_only",
    confidence: 0.5,
    explanation: "反复出现但无明确正向互动；仅为观看频率观察。",
    supporting_refs: [
      { type: "creator", name: "工程甲" },
      evidenceRefs[0],
      evidenceRefs[2]
    ]
  }];
  assert.equal(validateInitialProfileInsight(watchOnly, request).length, 0, "watch_only 无需正向信号");

  // Phase 3 验证：creator_name 必须来自 fact sheet
  const unknownCreator = structuredClone(insight);
  unknownCreator.dimensions.creator_observations = [{
    creator_name: "不存在的创作者",
    affinity: "watch_only",
    confidence: 0.4,
    explanation: "测试越界创作者。",
    supporting_refs: [evidenceRefs[0]]
  }];
  assert.ok(validateInitialProfileInsight(unknownCreator, request).some((item) =>
    item.code === "creator_not_in_fact_sheet"
  ));

  // Phase 3 验证：scene_preferences 必须来自 allowed_scene_ids
  const wrongScene = structuredClone(insight);
  wrongScene.dimensions.scene_preferences = [{
    scene_id: "不存在的场景",
    basis: "inferred",
    confidence: 0.5,
    recommendation: "随便推荐",
    explanation: "测试越界场景。",
    supporting_refs: [evidenceRefs[0]]
  }];
  assert.ok(validateInitialProfileInsight(wrongScene, request).some((item) =>
    item.code === "outside_allowed_scenes"
  ));

  // 端到端：解析 Hermes 输出、保存预览、产品复核流程
  const parsed = parseHermesProfilePreviewOutput(`\`\`\`json\n${JSON.stringify(insight)}\n\`\`\``);
  assert.deepEqual(
    parseHermesProfilePreviewOutput(
      `已按要求修订如下：\n\`\`\`json\n${JSON.stringify(insight)}\n\`\`\``
    ),
    insight,
    "唯一 JSON 围栏前有说明文字时仍只提取围栏内容"
  );
  const preview = resolveInitialProfilePreview({
    request,
    hermesOutput: parsed,
    behaviorEvidenceBatch: batch,
    now: NOW
  });
  assert.equal(preview.status, "ready");
  assert.equal(preview.product_review.required, false);
  assert.equal(preview.writes_formal_profile, false);
  assert.equal(preview.insight.dimensions.stable_interests[0].label, "AI 工程与应用");
  assert.equal(preview.analysis_trace.method, "full-population-single-pass-v1");
  assert.equal(preview.analysis_trace.semantically_reviewed_evidence_count, 6);

  // 裁决闭环：partial 交给 Hermes 修订，代码不按标签删除，也不限制只能保留原标签。
  const review = buildAdjudicationReview(preview);
  const adjudication = {
    schema_version: review.schema_version,
    profile_id: preview.profile_id,
    batch_id: preview.batch_id,
    adjudicated_at: NOW,
    claim_verdicts: review.claims.map((claim, index) => ({
      claim_id: claim.claim_id,
      dimension: claim.dimension,
      label: claim.label,
      verdict: index === 0 ? "partial" : "accurate",
      comment: index === 0 ? "结论不完整，请结合全部事实修正范围" : ""
    })),
    coverage_check: {
      known_interests: [],
      known_scenes: [],
      missing_from_profile: []
    }
  };
  const revisionRequest = buildProfileRevisionRequest({
    behaviorEvidenceBatch: batch,
    preview,
    adjudication,
    sceneCards: [{ scene_id: "commute" }],
    now: NOW
  });
  const revisionPrompt = buildHermesProfileRevisionPrompt(revisionRequest);
  assert.match(revisionPrompt, /partial 不是错误/);
  assert.match(revisionPrompt, /关注只证明用户关注了该创作者/);
  const selectiveRevisionRequest = buildProfileRevisionRequest({
    behaviorEvidenceBatch: batch,
    preview,
    adjudication: {
      schema_version: review.schema_version,
      profile_id: preview.profile_id,
      batch_id: preview.batch_id,
      adjudicated_at: NOW,
      claim_verdicts: [{
        claim_id: review.claims[0].claim_id,
        dimension: review.claims[0].dimension,
        label: review.claims[0].label,
        verdict: "partial",
        comment: "只修正这一条；其他结论此次不审核"
      }],
      coverage_check: {
        known_interests: [],
        known_scenes: [],
        missing_from_profile: []
      }
    },
    sceneCards: [{ scene_id: "commute" }],
    now: NOW
  });
  assert.equal(selectiveRevisionRequest.adjudication.claim_verdicts.length, 1);
  assert.match(buildHermesProfileRevisionPrompt(selectiveRevisionRequest), /未出现在 adjudication 中的原结论不是 accurate/);
  assert.throws(
    () => buildAdjudicatedInsight(preview, adjudication),
    (error) => error.code === "PROFILE_REVISION_REQUIRED",
    "代码不能把 partial 删除后直接接受"
  );
  const revisedDraft = structuredClone(draft);
  revisedDraft.dimensions.stable_interests[0].label = "AI 工程、创作工具与工作流";
  assert.equal(
    validateProfileRevisionDraft(revisedDraft, revisionRequest).length,
    0,
    "本地校验只检查契约、值域和事实，不阻止 Hermes 修正 partial 标签"
  );

  const directory = await mkdtemp(join(tmpdir(), "task014-profile-preview-"));
  const store = new ProfilePreviewStore(directory);
  const saved = await store.write(preview);
  assert.equal((await stat(saved.path)).mode & 0o777, 0o600);
  assert.equal(summarizeProfilePreview(preview).stable_interests[0].label, "AI 工程与应用");

  await assert.rejects(
    store.markProductRejected(PROFILE_ID, batch.batch_id),
    (error) => error.code === "PROFILE_PREVIEW_REJECTION_CONFIRMATION_REQUIRED"
  );
  const rejected = await store.markProductRejected(PROFILE_ID, batch.batch_id, {
    confirm: REJECT_PROFILE_PREVIEW_CONFIRMATION,
    now: NOW,
    reasons: ["测试产品判废"]
  });
  assert.equal(rejected.preview.status, "rejected_by_product_owner");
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

test("关注动态快照只附加关注事实并剥离无关私有字段", async () => {
  const receipt = await configuredReceipt();
  const base = buildBehaviorEvidenceBatch({
    profileId: PROFILE_ID,
    authorization: receipt,
    now: NOW,
    sources: {
      watch_history: [history("BV_BASE", "基础观看", 0.8, NOW)]
    }
  });
  const augmented = attachFollowRelationships(base, {
    items: [{
      title: "关注动态中的公开视频",
      owner: { name: "关注的创作者", mid: 123456 },
      description: "不应进入证据包",
      stat: { likes: 999, favorites: 999 }
    }]
  }, { now: NOW });
  assert.equal(augmented.evidence.length, base.evidence.length);
  assert.equal(augmented.creator_relationships[0].creator_name, "关注的创作者");
  assert.deepEqual(
    augmented.creator_relationships[0].public_titles,
    ["关注动态中的公开视频"]
  );
  assert.equal(augmented.creator_relationships[0].recency_band, "unknown");
  assert.equal(JSON.stringify(augmented).includes("123456"), false);
  assert.equal(JSON.stringify(augmented).includes("不应进入证据包"), false);
  assert.equal(validateBehaviorEvidenceBatch(augmented).length, 0);
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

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

/**
 * 构造一个符合 v3.0 契约的合法 InitialProfileInsight，
 * 用于测试校验逻辑（不经过 Hermes，直接在测试里构造）。
 */
function buildValidInsight(request, evidenceRefs) {
  return {
    schema_version: "3.0",
    contract_type: "InitialProfileInsight",
    generated_by: {
      runtime: "hermes",
      role: "profile_curator",
      prompt_version: request.prompt_version
    },
    profile_id: request.profile_id,
    batch_id: request.batch_id,
    generated_at: request.created_at,
    valid_until: request.result_valid_until,
    evidence_ref: request.evidence_ref,
    coverage: {
      population_event_count: request.analysis_input.population_summary.valid_event_count,
      population_content_count: request.analysis_input.population_summary.unique_content_count,
      semantic_evidence_count: request.analysis_input.semantic_evidence.length,
      analysis_mode: request.analysis_input.analysis_mode,
      truncated_note: null,
      source_window: request.analysis_input.source_window,
      limitations: [
        "当前只有观看历史，没有关注等独立来源。",
        "三个月窗口不足以确认长期稳定偏好。"
      ]
    },
    dimensions: {
      stable_interests: [{
        label: "AI 工程与应用",
        confidence: 0.82,
        basis: "observed",
        strength: "strong",
        temporal_scope: "stable",
        explanation: "多个创作者的工程实践、架构和应用内容反复出现，跨越近30天和31至180天。",
        supporting_refs: evidenceRefs.slice(0, 4)
      }],
      emerging_interests: [{
        label: "创作幕后",
        confidence: 0.55,
        basis: "observed",
        strength: "tentative",
        temporal_scope: "recent",
        explanation: "近期出现电影创作幕后与相关制作内容。",
        supporting_refs: [evidenceRefs[0], evidenceRefs[4]]
      }],
      content_form_preferences: [{
        label: "案例复盘与访谈",
        confidence: 0.72,
        basis: "observed",
        strength: "moderate",
        temporal_scope: "stable",
        explanation: "多条高完成度内容采用实践复盘或访谈形式。",
        supporting_refs: evidenceRefs.slice(0, 3)
      }],
      scene_preferences: [],
      exploration_tendencies: [{
        label: "跨科技、影视和美食探索",
        confidence: 0.61,
        basis: "observed",
        strength: "moderate",
        temporal_scope: "stable",
        explanation: "总体分区分布显示并非单主题消费。",
        supporting_refs: [{ type: "category", name: "知识" }]
      }],
      creator_observations: []
    },
    overall_summary: "优先推荐：AI 工程与应用、案例复盘和访谈。近期可试：影视创作幕后与饮食纪录。不要据此推荐：一次性问题、短期刷屏或疑似自动播放涉及的主题和创作者。数据边界：当前没有直接场景事实，观察窗口也不足以确认终身偏好。",
    uncertainty_notes: ["缺少真实关注、收藏和点赞导出，不能把观看频次直接等同于钟爱。"]
  };
}
