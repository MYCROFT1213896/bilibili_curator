import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyJointCurationOutcome,
  buildJointCurationRequest,
  buildJointRecallSnapshot,
  createJointCurationRunRecord,
  evaluateJointCurationMetrics,
  JOINT_RECALL_CHANNELS,
  resolveJointCuration,
  validateJointCurationOutput,
  validateJointCurationRequest
} from "../src/joint-curation/index.mjs";
import { buildControlledJointCurationInput } from "../tools/support/joint-curation-controlled-fixture.mjs";

const NOW = "2026-07-25T08:00:00.000Z";
const RESOLVE_AT = "2026-07-25T08:05:00.000Z";

test("六路联合召回从实时硬约束合法集去重输出默认 24 条", () => {
  const snapshot = makeSnapshot();

  assert.equal(snapshot.eligibility_policy, "realtime-hard-v2");
  assert.equal(snapshot.eligible_count, 36);
  assert.equal(snapshot.candidate_count, 24);
  assert.equal(new Set(snapshot.candidate_ids).size, 24);
  assert.equal(snapshot.hard_constraint_violation_count, 0);
  assert.equal(snapshot.candidate_coverage_rate, 0.6667);
  for (const channel of JOINT_RECALL_CHANNELS) {
    assert.ok(snapshot.channel_coverage[channel].eligible_count > 0, channel);
    assert.ok(snapshot.channel_coverage[channel].selected_count > 0, channel);
    assert.ok(snapshot.channel_coverage[channel].protected_count > 0, channel);
  }
});

test("六路召回不能带回被统一实时硬约束排除的内容", () => {
  const input = buildControlledJointCurationInput({ now: NOW });
  const forbidden = input.content_pool.items[0];
  forbidden.video_id = "stage6-forbidden";
  forbidden.ai_tags.topics = ["搞笑"];
  forbidden.title = "即使其他通道高分也必须排除";
  const snapshot = buildJointRecallSnapshot(mapInput(input));

  assert.equal(snapshot.eligible_count, 35);
  assert.equal(snapshot.candidate_count, 24);
  assert.equal(snapshot.candidate_ids.includes("stage6-forbidden"), false);
  assert.equal(snapshot.hard_constraint_violation_count, 0);
});

test("联合终选请求只暴露最小场景、画像摘要、公开候选与证据引用", () => {
  const request = makeRequest();
  assert.deepEqual(validateJointCurationRequest(request), []);
  assert.equal(request.candidate_snapshot.count, 24);
  assert.equal(request.candidate_snapshot.hard_constraint_violation_count, 0);
  assert.equal(request.hermes_input.candidates.length, 24);
  assert.ok(request.hermes_input.profile_summary.length >= 200);
  assert.ok(request.hermes_input.profile_summary.length <= 400);
  assert.ok(request.evidence_refs.some((item) => item.kind === "candidate_snapshot"));
  assert.equal(JSON.stringify(request).includes("watch_history"), false);
  assert.equal(JSON.stringify(request).includes("SESSDATA"), false);
});

test("合法 Hermes FinalSelection 绑定请求、候选快照、证据与有效期", () => {
  const request = makeRequest();
  const output = makeFinalSelection(
    request,
    request.hermes_input.candidates.slice(0, 3).map((item) => item.video_id)
  );

  assert.deepEqual(validateJointCurationOutput(output, request), []);
  const resolution = resolveJointCuration({
    request,
    currentSnapshot: makeSnapshot(),
    hermesOutput: output,
    now: RESOLVE_AT,
    latencyMs: 1250,
    costUsd: 0.0032
  });
  assert.equal(resolution.accepted, true);
  assert.equal(resolution.source, "hermes");
  assert.equal(resolution.final_selection.selections.length, 3);
  assert.equal(resolution.telemetry.hard_constraint_violation_count, 0);
  assert.equal(resolution.writes_feedback_state, false);
  assert.equal(resolution.writes_harness_ledger, false);
});

test("候选越界、请求串线、错误哈希与缺证据都会被拒绝", () => {
  const request = makeRequest();
  const cases = [];

  const outside = makeFinalSelection(request);
  outside.selections[0].video_id = "outside-stage6";
  cases.push(["candidate_outside_snapshot", outside]);

  const crossed = makeFinalSelection(request);
  crossed.request_id = "req_crossed";
  cases.push(["request_mismatch", crossed]);

  const wrongHash = makeFinalSelection(request);
  wrongHash.candidate_snapshot_hash = "0".repeat(64);
  cases.push(["snapshot_mismatch", wrongHash]);

  const missingEvidence = makeFinalSelection(request);
  const selectedRef = candidateRef(request, missingEvidence.selections[0].video_id);
  missingEvidence.evidence_refs = missingEvidence.evidence_refs.filter((item) => item.ref_id !== selectedRef);
  cases.push(["candidate_evidence_required", missingEvidence]);

  for (const [expectedCode, output] of cases) {
    assert.ok(
      validateJointCurationOutput(output, request).some((item) => item.code === expectedCode),
      expectedCode
    );
  }
});

test("Hermes 不可用或输出非法时，100% 回退到当前合法快照内候选", () => {
  const request = makeRequest();
  const snapshot = makeSnapshot();
  for (const hermesOutput of [null, { schema_version: "broken" }]) {
    const resolution = resolveJointCuration({
      request,
      currentSnapshot: snapshot,
      hermesOutput,
      now: RESOLVE_AT
    });
    assert.equal(resolution.accepted, false);
    assert.equal(resolution.source, "deterministic_fallback");
    assert.equal(resolution.fallback_action, "use_current_eligible_candidate");
    assert.equal(resolution.telemetry.fallback_succeeded, true);
    assert.ok(snapshot.candidate_ids.includes(resolution.final_selection.selections[0].video_id));
    assert.equal(resolution.telemetry.hard_constraint_violation_count, 0);
  }
});

test("候选或输入版本漂移后拒绝旧终选，并只使用重新计算的当前候选", () => {
  const request = makeRequest();
  const output = makeFinalSelection(request);
  const removedId = output.selections[0].video_id;
  const changedInput = buildControlledJointCurationInput({ now: NOW });
  changedInput.content_pool.items.find((item) => item.video_id === removedId).availability = "unavailable";
  const currentSnapshot = buildJointRecallSnapshot(mapInput(changedInput));
  const resolution = resolveJointCuration({
    request,
    currentSnapshot,
    hermesOutput: output,
    now: RESOLVE_AT
  });

  assert.equal(resolution.accepted, false);
  assert.ok(resolution.validation_errors.some((item) => item.code === "candidate_snapshot_changed"));
  assert.equal(resolution.telemetry.fallback_succeeded, true);
  assert.equal(resolution.final_selection.selections.some((item) => item.video_id === removedId), false);
  assert.ok(currentSnapshot.candidate_ids.includes(resolution.final_selection.selections[0].video_id));
});

test("请求超时或当前已无合法候选时安全降级，不跨候选边界猜测", () => {
  const request = makeRequest();
  const expired = resolveJointCuration({
    request,
    currentSnapshot: makeSnapshot(),
    hermesOutput: makeFinalSelection(request),
    now: "2026-07-25T08:31:00.000Z"
  });
  assert.equal(expired.accepted, false);
  assert.ok(expired.validation_errors.some((item) => item.code === "request_expired"));

  const emptyInput = buildControlledJointCurationInput({ now: NOW });
  for (const item of emptyInput.content_pool.items) item.availability = "unavailable";
  const emptySnapshot = buildJointRecallSnapshot(mapInput(emptyInput));
  const empty = resolveJointCuration({
    request,
    currentSnapshot: emptySnapshot,
    hermesOutput: makeFinalSelection(request),
    now: RESOLVE_AT
  });
  assert.equal(empty.final_selection.decision, "no_selection");
  assert.equal(empty.fallback_action, "no_recommendation");
  assert.equal(empty.telemetry.fallback_succeeded, true);
  assert.equal(empty.selected_candidates.length, 0);

  const missingCurrent = resolveJointCuration({
    request,
    hermesOutput: makeFinalSelection(request),
    now: RESOLVE_AT
  });
  assert.equal(missingCurrent.final_selection.decision, "no_selection");
  assert.ok(missingCurrent.validation_errors.some((item) => item.code === "current_snapshot_required"));
});

test("请求文件中的候选公开字段被篡改时，即使 ID 哈希不变也会拒绝", () => {
  const request = makeRequest();
  request.hermes_input.candidates[0].title = "被篡改的候选标题";
  const resolution = resolveJointCuration({
    request,
    currentSnapshot: makeSnapshot(),
    hermesOutput: makeFinalSelection(request),
    now: RESOLVE_AT
  });
  assert.equal(resolution.accepted, false);
  assert.ok(resolution.validation_errors.some((item) => item.code === "candidate_payload_changed"));
});

test("阶段 6 指标记录覆盖接受、切换、播放、延迟、成本和回退成功率", () => {
  const request = makeRequest();
  const acceptedResolution = resolveJointCuration({
    request,
    currentSnapshot: makeSnapshot(),
    hermesOutput: makeFinalSelection(request),
    now: RESOLVE_AT,
    latencyMs: 800,
    costUsd: 0.002
  });
  const fallbackResolution = resolveJointCuration({
    request,
    currentSnapshot: makeSnapshot(),
    hermesOutput: null,
    now: RESOLVE_AT,
    latencyMs: 1000,
    costUsd: 0
  });
  let first = createJointCurationRunRecord(acceptedResolution);
  first = applyJointCurationOutcome(first, event("evt_shown_1", "shown"));
  first = applyJointCurationOutcome(first, event("evt_accept_1", "accepted"));
  first = applyJointCurationOutcome(first, event("evt_play_1", "played"));
  assert.deepEqual(applyJointCurationOutcome(first, event("evt_play_1", "played")), first);
  assert.deepEqual(applyJointCurationOutcome(first, {
    event_id: "evt_play_1",
    type: "played"
  }), first);

  let second = createJointCurationRunRecord(fallbackResolution);
  second = applyJointCurationOutcome(second, event("evt_shown_2", "shown"));
  second = applyJointCurationOutcome(second, event("evt_switch_2", "switch_requested"));
  const metrics = evaluateJointCurationMetrics([first, second]);

  assert.equal(metrics.runs, 2);
  assert.equal(metrics.final_selection_acceptance_rate, 0.5);
  assert.equal(metrics.switch_request_rate, 0.5);
  assert.equal(metrics.playback_rate, 0.5);
  assert.equal(metrics.selection_latency_complete_rate, 1);
  assert.equal(metrics.model_cost_complete_rate, 1);
  assert.equal(metrics.fallback_success_rate, 1);
  assert.equal(metrics.hard_constraint_violation_count, 0);

  const corrupted = structuredClone(first);
  corrupted.candidate_coverage_rate = 2;
  assert.throws(() => evaluateJointCurationMetrics([corrupted]), /candidate_coverage_rate/);
});

test("阶段 6 CLI 可完成受控 prepare、resolve 和 report", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task012-stage6-test-"));
  const inputPath = join(directory, "input.json");
  const requestPath = join(directory, "request.json");
  const recordsPath = join(directory, "records.json");
  await writeFile(inputPath, JSON.stringify(buildControlledJointCurationInput({ now: NOW })));

  const prepared = runCli(["prepare", "--input-file", inputPath]);
  assert.equal(prepared.status, 0, prepared.stderr);
  const request = JSON.parse(prepared.stdout);
  await writeFile(requestPath, JSON.stringify(request));
  const resolved = runCli([
    "resolve",
    "--request-file", requestPath,
    "--input-file", inputPath,
    "--unavailable",
    "--now", RESOLVE_AT,
    "--latency-ms", "900",
    "--cost-usd", "0"
  ]);
  assert.equal(resolved.status, 0, resolved.stderr);
  const resolution = JSON.parse(resolved.stdout);
  assert.equal(resolution.telemetry.fallback_succeeded, true);
  await writeFile(recordsPath, JSON.stringify({ records: [resolution.run_record] }));

  const reported = runCli(["report", "--records-file", recordsPath]);
  assert.equal(reported.status, 0, reported.stderr);
  assert.equal(JSON.parse(reported.stdout).fallback_success_rate, 1);
  assert.equal((await readFile(requestPath, "utf8")).includes("req_stage6_acceptance"), true);
});

function makeRequest() {
  return buildJointCurationRequest(mapInput(buildControlledJointCurationInput({ now: NOW })));
}

function makeSnapshot() {
  return buildJointRecallSnapshot(mapInput(buildControlledJointCurationInput({ now: NOW })));
}

function makeFinalSelection(request, selectedIds = [request.hermes_input.candidates[0].video_id]) {
  const snapshotRef = request.evidence_refs.find((item) => item.kind === "candidate_snapshot").ref_id;
  return {
    schema_version: "1.0",
    contract_type: "FinalSelection",
    generated_by: {
      runtime: "hermes",
      role: "final_curator",
      prompt_version: request.prompt_version
    },
    evidence_refs: structuredClone(request.evidence_refs),
    field_confidence: selectedIds.map((videoId) => ({
      field: `selection:${videoId}`,
      status: "known",
      score: 0.9,
      evidence_ref_ids: [snapshotRef, candidateRef(request, videoId)]
    })),
    generated_at: NOW,
    valid_until: "2026-07-25T08:30:00.000Z",
    fallback_reasons: [],
    review_reasons: [],
    request_id: request.request_id,
    candidate_snapshot_hash: request.candidate_snapshot.hash,
    decision: "selected",
    selections: selectedIds.map((videoId, index) => ({
      rank: index + 1,
      video_id: videoId,
      reason: "在合法候选中最符合当前场景和本轮明确要求。",
      evidence_ref_ids: [snapshotRef, candidateRef(request, videoId)]
    })),
    decision_reason: `默认推荐一个；本次选择 ${selectedIds.length} 个合法候选。`
  };
}

function candidateRef(request, videoId) {
  return request.hermes_input.candidates.find((item) => item.video_id === videoId)?.evidence_ref_id;
}

function event(eventId, type) {
  return { event_id: eventId, type, occurred_at: RESOLVE_AT };
}

function mapInput(input) {
  return {
    sceneCards: input.scene_cards,
    contentPool: input.content_pool,
    sceneId: input.scene_id,
    profile: input.profile,
    feedbackState: input.feedback_state,
    explicitRequest: input.explicit_request,
    targetSize: input.target_size,
    requestId: input.request_id,
    now: input.now,
    responseDueAt: input.response_due_at,
    resultValidUntil: input.result_valid_until,
    referenceTime: input.reference_time
  };
}

function runCli(args) {
  return spawnSync(process.execPath, ["tools/joint-curation-cli.mjs", ...args], {
    cwd: new URL("..", import.meta.url),
    encoding: "utf8"
  });
}
