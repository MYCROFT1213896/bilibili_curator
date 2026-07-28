import test from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  createEmptyFeedbackState,
  calculateFreshnessScore,
  calculateQualityScore,
  calculateSceneFitScore,
  ELIGIBILITY_MODES,
  recordRecommendation
} from "../src/recommendation-core/recommender.mjs";
import { prepareRecommendation } from "../src/harness/harness-service.mjs";
import { countCharacters, generateProfileSummary } from "../src/harness/profile-summary.mjs";
import { simplifiedSort } from "../src/shadow-comparison/path-b-pipeline.mjs";
import { RequestLedger } from "../src/harness/request-ledger.mjs";
import { buildDeliveryEvent, buildFeedbackEvent, recordSelectionEvent } from "../src/harness/event-service.mjs";
import { cleanupRawDataAfterDecision, generateExperimentReport, writeAggregateReport } from "../src/harness/experiment-report.mjs";
import { applyHarnessStateEventOnce } from "../src/harness/state-store.mjs";

const sceneCards = await readJson("data/scene-cards.json");
const contentPool = await readJson("data/content-pool.json");
const profiles = await readJson("data/user-profiles.json");
const techProfile = profiles.find((profile) => profile.profile_id === "profile_tech_analyst");
const radioScene = sceneCards.find((scene) => scene.scene_id === "scene_radio_talk");
const REFERENCE_TIME = "2026-07-10T10:00:00.000Z";

test("旧式画像摘要对三种真实画像均为 200～800 字且保留高权重主题顺序", () => {
  for (const profile of profiles) {
    const summary = generateProfileSummary(profile);
    assert.ok(countCharacters(summary) >= 200, profile.profile_id);
    assert.ok(countCharacters(summary) <= 800, profile.profile_id);
    const topTopics = Object.entries(profile.interest_weights.topics).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([topic]) => topic);
    assert.ok(topTopics.every((topic) => summary.includes(topic)), profile.profile_id);
  }
  const summaryWithTaste = generateProfileSummary({
    ...techProfile,
    taste_profiles: [{ taste_id: "serious_learning", label: "严肃学习", weight: 0.9 }]
  });
  assert.match(summaryWithTaste, /交叉口味更接近严肃学习/);
  assert.doesNotMatch(summaryWithTaste, /serious_learning/);
});

test("prepare 的 A/B 使用同一 eligible snapshot，Path B 子分复用 Path A 函数与同一时间", () => {
  const prepared = prepareLegacyRecommendation({
    sceneCards,
    contentPool,
    sceneId: radioScene.scene_id,
    userProfile: techProfile,
    referenceTime: REFERENCE_TIME,
    createdAt: "2026-07-22T10:00:00.000Z"
  });
  assert.equal(prepared.response.shared_eligible.count, prepared.sharedEligibleIds.length);
  assert.ok(prepared.response.path_b.top_10.every((candidate) => prepared.sharedEligibleIds.includes(candidate.video_id)));
  const privateCandidate = prepared.ledgerSnapshot.candidate_video_index[prepared.response.path_b.top_10[0].video_id];
  assert.deepEqual(Object.keys(privateCandidate).sort(), ["ai_tags", "up_name", "video_id"]);
  assert.deepEqual(Object.keys(privateCandidate.ai_tags).sort(), ["content_types", "creator_styles", "tagging_metadata", "topics"]);
  const first = prepared.response.path_b.top_10[0];
  const video = contentPool.items.find((item) => item.video_id === first.video_id);
  assert.deepEqual(first.score_breakdown, {
    scene_fit: round(calculateSceneFitScore(video, radioScene).score),
    quality: round(calculateQualityScore(video)),
    freshness: round(calculateFreshnessScore(video, REFERENCE_TIME))
  });
  assert.equal(first.simple_score, round(
    calculateSceneFitScore(video, radioScene).score * 0.6
    + calculateQualityScore(video) * 0.3
    + calculateFreshnessScore(video, REFERENCE_TIME) * 0.1
  ));
});

test("Path B Top-10 独立生成，不强制注入 Path A Top-1，并记录自然覆盖率", () => {
  const prepared = prepareLegacyRecommendation({
    sceneCards,
    contentPool,
    sceneId: "scene_radio_talk",
    userProfile: techProfile,
    referenceTime: REFERENCE_TIME
  }).response;
  assert.equal(prepared.path_a.baseline_top_1.video_id, "BV1z2Kv6JECB");
  assert.equal(prepared.baseline_in_path_b_top10, false);
  assert.equal(prepared.baseline_natural_path_b_rank, null);
  assert.ok(!prepared.path_b.top_10.some((candidate) => candidate.video_id === prepared.path_a.baseline_top_1.video_id));
});

test("Path B 排序不使用固定新鲜度", () => {
  const base = contentPool.items[0];
  const oldVideo = { ...structuredClone(base), video_id: "fresh-old", published_at: "2026-06-01T00:00:00.000Z" };
  const newVideo = { ...structuredClone(base), video_id: "fresh-new", published_at: "2026-07-10T09:00:00.000Z" };
  const sorted = simplifiedSort([oldVideo, newVideo], radioScene, { referenceTime: REFERENCE_TIME });
  assert.equal(sorted[0].video.video_id, "fresh-new");
  assert.notEqual(sorted[0].breakdown.freshness, sorted[1].breakdown.freshness);
});

test("请求账本使用 wx/0600、JSONL 追加、event_id 幂等并拒绝冲突终态", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task008-ledger-"));
  const ledger = new RequestLedger(directory);
  const prepared = prepareLegacyRecommendation({
    sceneCards,
    contentPool,
    sceneId: "scene_radio_talk",
    userProfile: techProfile,
    experimentMode: "blind-choice",
    referenceTime: REFERENCE_TIME,
    createdAt: "2026-07-22T10:00:00.000Z",
    requestId: "req_ledger-test"
  });
  await ledger.createRequest(prepared.ledgerSnapshot);
  assert.equal((await stat(ledger.requestPath("req_ledger-test"))).mode & 0o777, 0o600);
  await assert.rejects(() => ledger.createRequest(prepared.ledgerSnapshot), /已存在/);

  const invalid = await recordSelectionEvent(ledger, {
    request_id: "req_ledger-test", event_id: "event_invalid", video_id: "outside", reason: "测试非法候选", occurred_at: "2026-07-22T10:01:00.000Z"
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.fallback.video_id, prepared.response.path_a.baseline_top_1.video_id);

  const selected = prepared.response.path_b.top_10[0];
  const selectionInput = {
    request_id: "req_ledger-test", event_id: "event_select", video_id: selected.video_id, reason: "符合当前收听场景", latency_ms: 1200,
    occurred_at: "2026-07-22T10:02:00.000Z"
  };
  const selection = await recordSelectionEvent(ledger, selectionInput, { randomIndex: 0 });
  assert.equal(selection.presentation.mode, "blind-choice");
  assert.deepEqual(Object.keys(selection.presentation.options[0]).sort(), ["duration_seconds", "label", "title", "up_name", "url", "video_id"].sort());
  assert.equal(JSON.stringify(selection.presentation).includes("simple_score"), false);
  assert.equal((await recordSelectionEvent(ledger, selectionInput)).status, "duplicate");
  await assert.rejects(() => recordSelectionEvent(ledger, { ...selectionInput, video_id: prepared.response.path_b.top_10[1].video_id }), /内容不同/);

  let deliveryMutations = 0;
  const deliveryInput = { request_id: "req_ledger-test", event_id: "event_delivery", blind_choice: "乙", occurred_at: "2026-07-22T10:05:00.000Z" };
  const delivery = await buildDeliveryEvent(ledger, deliveryInput, { beforeAppend: async () => { deliveryMutations += 1; } });
  assert.equal(delivery.event.status, "shown");
  assert.equal(delivery.event.accepted, false);
  await buildDeliveryEvent(ledger, deliveryInput, { beforeAppend: async () => { deliveryMutations += 1; } });
  assert.equal(deliveryMutations, 1);
  await assert.rejects(() => buildDeliveryEvent(ledger, { ...deliveryInput, event_id: "event_delivery_conflict" }), /已经记录最终展示/);
  await assert.rejects(() => buildFeedbackEvent(ledger, {
    request_id: "req_ledger-test", event_id: "event_unknown_early", action: "unknown", occurred_at: "2026-07-22T10:06:00.000Z"
  }), /未满 24 小时/);
  const opened = await buildFeedbackEvent(ledger, {
    request_id: "req_ledger-test", event_id: "event_opened", action: "opened", occurred_at: "2026-07-22T10:06:00.000Z"
  });
  assert.equal(opened.event.accepted, true);
  assert.equal(opened.event.preference_signal, false);
  let rejectedFeedbackMutations = 0;
  await assert.rejects(() => buildFeedbackEvent(ledger, {
    request_id: "req_ledger-test", event_id: "event_feedback_late", action: "like", occurred_at: "2026-07-30T10:06:00.000Z"
  }, { beforeAppend: async () => { rejectedFeedbackMutations += 1; } }), /7 天反馈补录期已过/);
  assert.equal(rejectedFeedbackMutations, 0);
  await assert.rejects(() => recordSelectionEvent(ledger, {
    request_id: "req_ledger-test", event_id: "event_selection_late", video_id: selected.video_id, reason: "过期测试", occurred_at: "2026-07-22T10:31:00.000Z"
  }), /30 分钟选择有效期已过/);

  const events = await ledger.readEvents("req_ledger-test");
  assert.equal(events.length, 4);
  assert.ok((await readFile(ledger.eventPath("req_ledger-test"), "utf8")).endsWith("\n"));
  const report = await generateExperimentReport(ledger, { now: "2026-07-22T11:00:00.000Z" });
  assert.equal(report.blind_choice.valid_rounds, 1);
  assert.equal(report.blind_choice.divergence_rounds, 1);
  assert.equal(report.reliability.hermes_legal_selection_rate, 0.5);
  assert.equal(report.reliability.candidate_outside_intercept_rate, 1);
  assert.equal(report.reliability.failure_fallback_success_rate, 0);
  assert.equal(report.reliability.hard_constraint_violations, 0);
  assert.equal(report.reliability.thresholds_met, false);
});

test("非法选择后的 Path A 回退必须真实 delivery 才计成功，展示后不能补写合法终选", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task008-fallback-"));
  const ledger = new RequestLedger(directory);
  const prepared = prepareLegacyRecommendation({
    sceneCards, contentPool, sceneId: "scene_focus", userProfile: techProfile,
    experimentMode: "technical-shadow", createdAt: "2026-07-22T10:00:00.000Z", requestId: "req_fallback-test"
  });
  await ledger.createRequest(prepared.ledgerSnapshot);
  const invalid = await recordSelectionEvent(ledger, {
    request_id: "req_fallback-test",
    event_id: "fallback_invalid",
    video_id: "outside-top10",
    reason: "候选外故障注入",
    latency_ms: 1_000,
    occurred_at: "2026-07-22T10:01:00.000Z"
  });
  let report = await generateExperimentReport(ledger);
  assert.equal(report.reliability.failure_fallback_success_rate, 0);

  const fallbackVideoId = invalid.fallback.video_id;
  const delivery = await buildDeliveryEvent(ledger, {
    request_id: "req_fallback-test",
    event_id: "fallback_delivery",
    video_id: fallbackVideoId,
    occurred_at: "2026-07-22T10:02:00.000Z"
  });
  assert.equal(delivery.event.fallback_for_selection_event_id, "fallback_invalid");
  assert.equal(delivery.event.chosen_path, "A");
  report = await generateExperimentReport(ledger);
  assert.equal(report.reliability.failure_fallback_success_rate, 1);
  assert.equal(report.technical_shadow.successful_fallbacks, 1);
  assert.equal(report.blind_choice.valid_rounds, 0);
  await assert.rejects(() => recordSelectionEvent(ledger, {
    request_id: "req_fallback-test",
    event_id: "late_valid_selection",
    video_id: prepared.response.path_b.top_10[0].video_id,
    reason: "不应允许",
    latency_ms: 1_000,
    occurred_at: "2026-07-22T10:03:00.000Z"
  }), /已经记录最终展示/);
});

test("状态副作用按 event_id 幂等，账本追加失败后的重试不重复增加推荐次数", () => {
  const video = { video_id: "BVSTATE00001", up_name: "测试UP", ai_tags: { topics: ["AI"], content_types: ["教程"], creator_styles: ["严谨理性"] } };
  const initial = createEmptyFeedbackState("profile_test");
  const first = applyHarnessStateEventOnce(initial, "delivery_once", (state) =>
    recordRecommendation(state, { profileId: "profile_test", sceneId: "scene_focus", video })
  );
  const retry = applyHarnessStateEventOnce(first.state, "delivery_once", (state) =>
    recordRecommendation(state, { profileId: "profile_test", sceneId: "scene_focus", video })
  );
  assert.equal(first.applied, true);
  assert.equal(retry.applied, false);
  assert.equal(retry.state.recommendation_round, 1);
  assert.equal(retry.state.videos[video.video_id].recommendation_count, 1);
});

test("20 轮分歧率低于 30% 时报告自动暂停，40 轮/4 周上限可被识别", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task008-report-"));
  const ledger = new RequestLedger(directory);
  for (let index = 0; index < 20; index += 1) {
    const requestId = `req_report-${index}`;
    const createdAt = `2026-07-${String(index + 1).padStart(2, "0")}T10:00:00.000Z`;
    const baselineId = `baseline-${index}`;
    const selectedId = index < 5 ? `path-b-${index}` : baselineId;
    await ledger.createRequest({
      request_id: requestId,
      created_at: createdAt,
      expires_at: new Date(new Date(createdAt).getTime() + 30 * 60 * 1000).toISOString(),
      experiment_mode: "blind-choice",
      scene: { scene_id: `scene_${index % 4}` },
      path_a: { baseline_top_1: { video_id: baselineId } },
      path_b: { top_10: [{ video_id: selectedId }] },
      baseline_in_path_b_top10: selectedId === baselineId,
      candidate_video_index: {}
    });
    await ledger.appendEvent(requestId, {
      event_id: `select_${index}`,
      type: "selection",
      occurred_at: new Date(new Date(createdAt).getTime() + 60_000).toISOString(),
      valid: true,
      video_id: selectedId,
      same_as_baseline: selectedId === baselineId,
      latency_ms: 1000
    });
    await ledger.appendEvent(requestId, {
      event_id: `deliver_${index}`,
      type: "delivery",
      occurred_at: new Date(new Date(createdAt).getTime() + 120_000).toISOString(),
      status: "shown",
      video_id: selectedId,
      chosen_path: selectedId === baselineId ? "same" : "B",
      accepted: false
    });
  }
  const report = await generateExperimentReport(ledger, { now: "2026-08-01T10:00:00.000Z" });
  assert.equal(report.blind_choice.valid_rounds, 20);
  assert.equal(report.blind_choice.divergence_rate, 0.25);
  assert.equal(report.blind_choice.pause_for_low_divergence, true);
  assert.equal(report.recommendation, "pause-and-owner-review-low-divergence");
  assert.equal(report.blind_choice.four_week_window_exhausted, true);
  assert.equal(report.blind_choice.stop_required, true);

  const environment = {
    ...process.env,
    BILIBILI_CURATOR_HARNESS_DIR: directory,
    BILIBILI_CURATOR_STATE_DIR: join(directory, "state")
  };
  const paused = runCli(["prepare", "--profile", "tech", "--scene", "focus", "--mode", "blind-choice"], environment);
  assert.notEqual(paused.status, 0);
  assert.match(paused.stderr, /实验已暂停|硬上限/);
});

test("退役建议必须同时满足 B1、四场景样本、故障注入、延迟和可靠性证据", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task008-evidence-"));
  const ledger = new RequestLedger(directory);
  const scenes = ["scene_commute", "scene_sleep", "scene_focus", "scene_radio_talk"];
  for (let index = 0; index < 5; index += 1) {
    await appendSyntheticRound(ledger, {
      requestId: `req_tech-${index}`,
      mode: "technical-shadow",
      sceneId: scenes[index % scenes.length],
      createdAt: `2026-07-2${index}T08:00:00.000Z`,
      baselineId: `tech-a-${index}`,
      selectedId: `tech-b-${index}`,
      deliveryPath: "A"
    });
  }
  for (let index = 0; index < 20; index += 1) {
    await appendSyntheticRound(ledger, {
      requestId: `req_blind-${index}`,
      mode: "blind-choice",
      sceneId: scenes[index % scenes.length],
      createdAt: `2026-07-${String(index + 1).padStart(2, "0")}T10:00:00.000Z`,
      baselineId: `blind-a-${index}`,
      selectedId: `blind-b-${index}`,
      deliveryPath: "B"
    });
  }
  await appendSyntheticFallback(ledger, {
    requestId: "req_fault-injection",
    sceneId: "scene_focus",
    createdAt: "2026-07-23T12:00:00.000Z"
  });
  const report = await generateExperimentReport(ledger, { now: "2026-07-23T13:00:00.000Z" });
  assert.equal(report.technical_shadow.completed, 5);
  assert.equal(report.technical_shadow.scene_coverage, 4);
  assert.ok(Object.values(report.blind_choice.scenario_counts).every((count) => count === 5));
  assert.equal(report.reliability.candidate_outside_intercept_rate, 1);
  assert.equal(report.reliability.failure_fallback_success_rate, 1);
  assert.equal(report.reliability.selection_latency_complete_rate, 1);
  assert.equal(report.reliability.thresholds_met, true);
  assert.equal(report.evidence.complete, true);
  assert.equal(report.recommendation, "suggest-retire-path-a-after-approval");

  const missingEvidenceDirectory = await mkdtemp(join(tmpdir(), "task008-missing-evidence-"));
  const missingLedger = new RequestLedger(missingEvidenceDirectory);
  for (let index = 0; index < 20; index += 1) {
    await appendSyntheticRound(missingLedger, {
      requestId: `req_focus-only-${index}`,
      mode: "blind-choice",
      sceneId: "scene_focus",
      createdAt: `2026-07-${String(index + 1).padStart(2, "0")}T10:00:00.000Z`,
      baselineId: `focus-a-${index}`,
      selectedId: `focus-b-${index}`,
      deliveryPath: "B",
      latencyMs: null
    });
  }
  const incomplete = await generateExperimentReport(missingLedger, { now: "2026-07-23T13:00:00.000Z" });
  assert.equal(incomplete.evidence.complete, false);
  assert.equal(incomplete.recommendation, "insufficient-evidence");
});

test("沉默满 24 小时后才能记录 unknown，且 unknown 不等于 accepted", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task008-unknown-"));
  const ledger = new RequestLedger(directory);
  const prepared = prepareLegacyRecommendation({
    sceneCards, contentPool, sceneId: "scene_focus", userProfile: techProfile,
    experimentMode: "production", createdAt: "2026-07-22T10:00:00.000Z", requestId: "req_unknown-test"
  });
  await ledger.createRequest(prepared.ledgerSnapshot);
  const selected = prepared.response.path_b.top_10[0];
  await recordSelectionEvent(ledger, {
    request_id: "req_unknown-test", event_id: "unknown_select", video_id: selected.video_id,
    reason: "场景适配", latency_ms: 1_000, occurred_at: "2026-07-22T10:01:00.000Z"
  });
  await buildDeliveryEvent(ledger, {
    request_id: "req_unknown-test", event_id: "unknown_delivery", video_id: selected.video_id,
    occurred_at: "2026-07-22T10:02:00.000Z"
  });
  const unknown = await buildFeedbackEvent(ledger, {
    request_id: "req_unknown-test", event_id: "unknown_feedback", action: "unknown",
    occurred_at: "2026-07-23T10:03:00.000Z"
  });
  assert.equal(unknown.event.accepted, false);
  assert.equal(unknown.event.preference_signal, false);
  await assert.rejects(() => buildFeedbackEvent(ledger, {
    request_id: "req_unknown-test", event_id: "accepted_after_unknown", action: "opened",
    occurred_at: "2026-07-23T10:04:00.000Z"
  }), /冲突的 accepted/);
});

test("cleanup 只在最终裁决 30 天后删除原始账本，去标识报告仍保留", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task008-cleanup-"));
  const ledger = new RequestLedger(directory);
  const prepared = prepareLegacyRecommendation({
    sceneCards, contentPool, sceneId: "scene_focus", userProfile: techProfile,
    createdAt: "2026-07-01T00:00:00.000Z", requestId: "req_cleanup-test"
  });
  await ledger.createRequest(prepared.ledgerSnapshot);
  const reportPath = join(directory, "reports", "experiment-summary.json");
  await writeAggregateReport(reportPath, await generateExperimentReport(ledger, { now: "2026-09-01T00:00:00.000Z" }));
  await assert.rejects(() => cleanupRawDataAfterDecision(ledger, { decisionAt: "2026-08-01T00:00:00.000Z", now: "2026-08-20T00:00:00.000Z" }), /尚未结束/);
  const result = await cleanupRawDataAfterDecision(ledger, { decisionAt: "2026-08-01T00:00:00.000Z", now: "2026-09-01T00:00:01.000Z" });
  assert.equal(result.removed_count, 1);
  assert.equal((await ledger.listRequestIds()).length, 0);
  assert.equal(JSON.parse(await readFile(reportPath, "utf8")).data_scope, "deidentified-aggregate");
  const retained = parseSingleJsonLine(runCli(["report"], {
    ...process.env,
    BILIBILI_CURATOR_HARNESS_DIR: directory,
    BILIBILI_CURATOR_STATE_DIR: join(directory, "state")
  }).stdout);
  assert.equal(retained.retained_after_cleanup, true);
  assert.equal(retained.report.prepared_requests, 1);
});

test("CLI stdout 仅 JSON；prepare/selection/delivery/feedback 状态边界正确且测试日志隔离", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task008-cli-"));
  const stateDirectory = join(directory, "state");
  const harnessDirectory = join(directory, "harness");
  const profileCopy = join(directory, "profiles.json");
  await copyFile(resolve("data/user-profiles.json"), profileCopy);
  const environment = {
    ...process.env,
    BILIBILI_CURATOR_ELIGIBILITY_MODE: ELIGIBILITY_MODES.LEGACY,
    BILIBILI_CURATOR_STATE_DIR: stateDirectory,
    BILIBILI_CURATOR_HARNESS_DIR: harnessDirectory,
    BILIBILI_CURATOR_PROFILE_PATH: profileCopy
  };
  const preparedRun = runCli(["prepare", "--profile", "tech", "--scene", "radio", "--mode", "blind-choice"], environment);
  assert.equal(preparedRun.status, 0, preparedRun.stderr);
  const prepared = parseSingleJsonLine(preparedRun.stdout);
  assert.equal(prepared.ok, true);
  assert.ok(countCharacters(prepared.profile_summary) >= 200);
  assert.equal(prepared.path_b.top_10.length, 10);

  const statePath = join(stateDirectory, ".feedback-state.profile_tech_analyst.json");
  const selectionRun = runCli(["record-selection"], environment, {
    request_id: prepared.request_id,
    event_id: "cli_selection",
    video_id: prepared.path_b.top_10[0].video_id,
    reason: "结合当前场景更合适",
    latency_ms: 800
  });
  assert.equal(selectionRun.status, 0, selectionRun.stderr);
  const selection = parseSingleJsonLine(selectionRun.stdout);
  assert.equal(selection.ok, true);
  await assert.rejects(() => readFile(statePath, "utf8"), /ENOENT/);

  const choice = selection.presentation.mode === "blind-choice" ? "甲" : null;
  const deliveryPayload = choice
    ? { request_id: prepared.request_id, event_id: "cli_delivery", blind_choice: choice }
    : { request_id: prepared.request_id, event_id: "cli_delivery", video_id: selection.selected.video_id };
  const delivery = parseSingleJsonLine(runCli(["record-delivery"], environment, deliveryPayload).stdout);
  assert.equal(delivery.delivery_status, "shown");
  assert.equal(delivery.accepted, false);
  const afterDelivery = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(afterDelivery.videos[delivery.video_id].recommendation_count, 1);
  assert.deepEqual(Object.keys(afterDelivery.videos), [delivery.video_id]);

  const opened = parseSingleJsonLine(runCli(["record-feedback"], environment, {
    request_id: prepared.request_id, event_id: "cli_opened", action: "opened"
  }).stdout);
  assert.equal(opened.accepted, true);
  assert.equal(opened.preference_signal, false);
  const afterOpened = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(afterOpened.videos[delivery.video_id].content_feedback, null);

  const liked = parseSingleJsonLine(runCli(["record-feedback"], environment, {
    request_id: prepared.request_id, event_id: "cli_like", action: "like"
  }).stdout);
  assert.equal(liked.accepted, false);
  assert.equal(liked.preference_signal, true);
  const afterLike = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(afterLike.videos[delivery.video_id].content_feedback, "like");

  const report = parseSingleJsonLine(runCli(["report"], environment).stdout);
  assert.equal(report.ok, true);
  assert.ok(report.report_path.startsWith(harnessDirectory));
});

test("CLI 对空池和损坏画像降级，并以非零退出码拦截候选外选择", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task008-cli-degraded-"));
  const emptyPoolPath = join(directory, "empty-pool.json");
  const brokenProfilePath = join(directory, "broken-profile.json");
  await writeFile(emptyPoolPath, JSON.stringify({ schema_version: "4.0", pool_id: "empty", generated_at: "2026-07-22T10:00:00.000Z", items: [] }));
  await writeFile(brokenProfilePath, "{broken");
  const environment = {
    ...process.env,
    BILIBILI_CURATOR_HARNESS_DIR: join(directory, "harness"),
    BILIBILI_CURATOR_STATE_DIR: join(directory, "state"),
    BILIBILI_CURATOR_POOL_PATH: emptyPoolPath,
    BILIBILI_CURATOR_PROFILE_PATH: brokenProfilePath
  };
  const empty = parseSingleJsonLine(runCli(["prepare", "--profile", "tech", "--scene", "focus", "--mode", "technical-shadow"], environment).stdout);
  assert.equal(empty.degraded.profile, true);
  assert.equal(empty.path_b.top_10.length, 0);
  assert.equal(empty.path_a.baseline_top_1, null);
  assert.ok(empty.warnings.some((warning) => warning.includes("画像文件不可用")));
  assert.ok(empty.warnings.some((warning) => warning.includes("内容池为空")));

  const invalidRun = runCli(["record-selection"], environment, {
    request_id: empty.request_id, event_id: "outside_event", video_id: "not-in-pool", reason: "非法测试", latency_ms: 100
  });
  assert.equal(invalidRun.status, 2);
  assert.equal(parseSingleJsonLine(invalidRun.stdout).ok, false);
  const spoofedTime = runCli(["record-selection"], environment, {
    request_id: empty.request_id, event_id: "spoofed_time", video_id: "not-in-pool",
    reason: "伪造时间", latency_ms: 100, occurred_at: "2026-07-22T10:01:00.000Z"
  });
  assert.notEqual(spoofedTime.status, 0);
  assert.match(spoofedTime.stderr, /不接受外部 occurred_at/);
});

function runCli(args, environment, input) {
  return spawnSync(process.execPath, [resolve("tools/harness-cli.mjs"), ...args], {
    cwd: resolve("."),
    env: environment,
    input: input === undefined ? undefined : JSON.stringify(input),
    encoding: "utf8"
  });
}

function parseSingleJsonLine(value) {
  const lines = value.trim().split("\n");
  assert.equal(lines.length, 1, value);
  return JSON.parse(lines[0]);
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}

async function readJson(path) {
  return JSON.parse(await readFile(new URL(`../${path}`, import.meta.url), "utf8"));
}

function prepareLegacyRecommendation(input) {
  return prepareRecommendation({ ...input, eligibilityMode: ELIGIBILITY_MODES.LEGACY });
}

async function appendSyntheticRound(ledger, input) {
  const selectedId = input.selectedId;
  const baselineId = input.baselineId;
  const selectedAt = new Date(new Date(input.createdAt).getTime() + 60_000).toISOString();
  const deliveredAt = new Date(new Date(input.createdAt).getTime() + 120_000).toISOString();
  await ledger.createRequest({
    request_id: input.requestId,
    created_at: input.createdAt,
    expires_at: new Date(new Date(input.createdAt).getTime() + 30 * 60_000).toISOString(),
    experiment_mode: input.mode,
    scene: { scene_id: input.sceneId },
    path_a: { baseline_top_1: { video_id: baselineId } },
    path_b: { top_10: [{ video_id: selectedId }] },
    baseline_in_path_b_top10: false,
    candidate_video_index: {}
  });
  await ledger.appendEvent(input.requestId, {
    event_id: `select_${input.requestId}`,
    type: "selection",
    occurred_at: selectedAt,
    valid: true,
    video_id: selectedId,
    same_as_baseline: false,
    latency_ms: input.latencyMs === undefined ? 1_000 : input.latencyMs
  });
  await ledger.appendEvent(input.requestId, {
    event_id: `deliver_${input.requestId}`,
    type: "delivery",
    occurred_at: deliveredAt,
    status: "shown",
    video_id: input.deliveryPath === "A" ? baselineId : selectedId,
    chosen_path: input.deliveryPath,
    fallback_for_selection_event_id: null,
    accepted: false
  });
}

async function appendSyntheticFallback(ledger, input) {
  const baselineId = "fault-baseline";
  await ledger.createRequest({
    request_id: input.requestId,
    created_at: input.createdAt,
    expires_at: new Date(new Date(input.createdAt).getTime() + 30 * 60_000).toISOString(),
    experiment_mode: "technical-shadow",
    scene: { scene_id: input.sceneId },
    path_a: { baseline_top_1: { video_id: baselineId } },
    path_b: { top_10: [{ video_id: "legal-candidate" }] },
    baseline_in_path_b_top10: false,
    candidate_video_index: {}
  });
  await ledger.appendEvent(input.requestId, {
    event_id: "fault_selection",
    type: "selection",
    occurred_at: new Date(new Date(input.createdAt).getTime() + 60_000).toISOString(),
    valid: false,
    video_id: "outside-candidate",
    failure_type: "candidate_outside_top10",
    fallback_video_id: baselineId,
    latency_ms: 1_000
  });
  await ledger.appendEvent(input.requestId, {
    event_id: "fault_delivery",
    type: "delivery",
    occurred_at: new Date(new Date(input.createdAt).getTime() + 120_000).toISOString(),
    status: "shown",
    video_id: baselineId,
    chosen_path: "A",
    fallback_for_selection_event_id: "fault_selection",
    accepted: false
  });
}
