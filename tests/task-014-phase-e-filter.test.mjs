import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  BehaviorEvidenceStore,
  DATA_AUTHORIZATION_CONFIRMATION,
  DELETE_PROFILE_EVIDENCE_CONFIRMATION,
  FilterLedgerStore,
  HERMES_PROFILE_PREVIEW_CONFIRMATION,
  applyFilterDraftToLedger,
  applyFilterLedger,
  buildBehaviorEvidenceBatch,
  buildEvidenceFilterPrompt,
  buildFilterInputSlices,
  buildFilteredProfilePreviewRequest,
  buildHermesProfilePreviewPrompt,
  configureDataAuthorization,
  createFilterLedger,
  createFilterRunDescriptor,
  materializeInitialProfileInsight,
  resolveInitialProfilePreview,
  validateEvidenceFilterDraft,
  validateFilterLedger,
  validateInitialProfileInsight
} from "../src/data-readiness/index.mjs";

const NOW = "2026-07-28T08:00:00.000Z";
const PROFILE_ID = "profile_phase_e";
const execFileAsync = promisify(execFile);

test("Phase E 切片按时间升序、优先会话边界且 row_key 可确定性对齐", async () => {
  const batch = await buildPhaseEBatch();
  const slices = buildFilterInputSlices(batch, {
    targetSize: 3,
    maxSize: 4,
    sessionGapSeconds: 1800
  });
  const rows = slices.flatMap((slice) => slice.rows);

  assert.equal(rows.length, batch.evidence.length);
  assert.ok(slices.every((slice) => slice.count <= 4));
  assert.equal(new Set(rows.map((row) => row.row_key)).size, rows.length);
  assert.deepEqual(
    rows.map((row) => row.watched_at),
    [...rows].map((row) => row.watched_at).sort()
  );
  assert.ok(slices.length >= 2);
  assert.ok(slices[1].previous_context.length > 0);
  assert.ok(slices[0].next_context.length > 0);

  const draft = draftForSlice(slices[0]);
  assert.equal(validateEvidenceFilterDraft(draft, slices[0]).length, 0);
  const shifted = structuredClone(draft);
  [shifted.decisions[0][0], shifted.decisions[1][0]] = [
    shifted.decisions[1][0],
    shifted.decisions[0][0]
  ];
  assert.ok(validateEvidenceFilterDraft(shifted, slices[0]).some(
    (item) => item.code === "row_key_order_mismatch"
  ));

  const unsupportedSequenceDiscard = structuredClone(draft);
  unsupportedSequenceDiscard.decisions[0] = [
    slices[0].rows[0].row_key,
    "D",
    "C"
  ];
  assert.ok(validateEvidenceFilterDraft(
    unsupportedSequenceDiscard,
    slices[0]
  ).some((item) => item.code === "sequence_discard_missing_observable_fields"));

  const prompt = buildEvidenceFilterPrompt(slices[0], {
    sourceWindow: batch.source_window,
    analysisTimezone: batch.analysis_timezone
  });
  assert.match(prompt, /row_key 是请求内对齐键/);
  assert.match(prompt, /不得把这些原因写成事实/);
  assert.match(prompt, /20260718T1559Z/);
  assert.doesNotMatch(prompt, /evidence_[a-f0-9]{24}/);
});

test("Phase E 账本绑定输入和模型，支持私有断点续跑与并发冲突检测", async () => {
  const batch = await buildPhaseEBatch();
  const slices = buildFilterInputSlices(batch, {
    targetSize: 3,
    maxSize: 4,
    sessionGapSeconds: 1800
  });
  const descriptor = createFilterRunDescriptor(batch, slices, {
    model: "test-model-v1",
    provider: "test-provider"
  });
  const changedModel = createFilterRunDescriptor(batch, slices, {
    model: "test-model-v2",
    provider: "test-provider"
  });
  assert.notEqual(descriptor.request_hash, changedModel.request_hash);

  let ledger = createFilterLedger(batch, slices, descriptor, { now: NOW });
  assert.equal(validateFilterLedger(ledger, batch, { allowPartial: true }).length, 0);
  const directory = await mkdtemp(join(tmpdir(), "task014-phase-e-ledger-"));
  const store = new FilterLedgerStore(join(directory, "filter-ledgers"));
  const initial = await store.write(ledger, batch);
  assert.equal((await stat(initial.path)).mode & 0o777, 0o600);
  assert.equal((await stat(store.rootDirectory)).mode & 0o777, 0o700);

  const originalUpdatedAt = ledger.updated_at;
  ledger = applyFilterDraftToLedger(
    ledger,
    draftForSlice(slices[0]),
    slices[0],
    batch,
    { now: "2026-07-28T08:01:00.000Z", attempts: 1 }
  );
  await store.write(ledger, batch, { expectedUpdatedAt: originalUpdatedAt });
  await assert.rejects(
    store.write(ledger, batch, { expectedUpdatedAt: originalUpdatedAt }),
    (error) => error.code === "FILTER_LEDGER_CONFLICT"
  );

  for (let index = 1; index < slices.length; index += 1) {
    const expectedUpdatedAt = ledger.updated_at;
    ledger = applyFilterDraftToLedger(
      ledger,
      draftForSlice(slices[index]),
      slices[index],
      batch,
      {
        now: new Date(Date.parse(NOW) + (index + 1) * 60_000).toISOString(),
        attempts: 1
      }
    );
    await store.write(ledger, batch, { expectedUpdatedAt });
  }
  assert.equal(ledger.status, "complete");
  assert.equal(ledger.decisions.length, batch.evidence.length);
  assert.equal(validateFilterLedger(ledger, batch).length, 0);
  assert.equal((await store.findLatestComplete(batch)).ledger_id, ledger.ledger_id);
  await store.withRunLock(ledger, async () => {
    await assert.rejects(
      store.withRunLock(ledger, async () => {}),
      (error) => error.code === "FILTER_RUN_LOCKED"
    );
  });

  const deletionPreview = await store.deletionPreview(PROFILE_ID);
  assert.equal(deletionPreview.ledger_count, 1);
  await assert.rejects(
    store.deleteForProfile(PROFILE_ID),
    (error) => error.code === "FILTER_LEDGER_DELETE_CONFIRMATION_REQUIRED"
  );
  const deleted = await store.deleteForProfile(PROFILE_ID, {
    confirm: DELETE_PROFILE_EVIDENCE_CONFIRMATION
  });
  assert.equal(deleted.deleted, true);
  assert.equal((await store.deletionPreview(PROFILE_ID)).ledger_count, 0);
});

test("Phase E 过滤后画像使用双口径统计，被排除内容不会从源统计绕回语义输入", async () => {
  const batch = await buildPhaseEBatch();
  const slices = buildFilterInputSlices(batch, {
    targetSize: 3,
    maxSize: 4,
    sessionGapSeconds: 1800
  });
  const descriptor = createFilterRunDescriptor(batch, slices, {
    model: "test-model-v1",
    provider: "test-provider"
  });
  let ledger = createFilterLedger(batch, slices, descriptor, { now: NOW });
  for (let index = 0; index < slices.length; index += 1) {
    ledger = applyFilterDraftToLedger(
      ledger,
      draftForSlice(slices[index]),
      slices[index],
      batch,
      { now: new Date(Date.parse(NOW) + (index + 1) * 60_000).toISOString() }
    );
  }
  const filtered = applyFilterLedger(batch, ledger);
  assert.equal(filtered.discarded_evidence_ids.length, 1);
  assert.equal(filtered.uncertain_evidence.length, 1);
  assert.equal(filtered.transient_evidence.length, 1);
  assert.equal(filtered.retained_evidence.length, batch.evidence.length - 1);
  assert.equal(
    filtered.analysis_population_summary.valid_event_count,
    batch.evidence.length - 1
  );
  assert.equal(filtered.core_population_summary.valid_event_count, batch.evidence.length - 3);
  assert.equal(
    filtered.analysis_population_summary.creator_statistics.some(
      (item) => item.creator_name === "仅噪声创作者"
    ),
    false
  );

  const { request } = buildFilteredProfilePreviewRequest({
    behaviorEvidenceBatch: batch,
    filterLedger: ledger,
    sceneCards: [],
    now: NOW
  });
  assert.equal(request.analysis_input.analysis_mode, "filtered-population-single-pass-v1");
  assert.equal(
    request.analysis_input.source_population_summary.valid_event_count,
    batch.evidence.length
  );
  assert.equal(
    request.analysis_input.population_summary.valid_event_count,
    batch.evidence.length - 1
  );
  assert.equal(request.analysis_input.semantic_evidence.length, batch.evidence.length - 1);

  const prompt = buildHermesProfilePreviewPrompt(request);
  assert.match(prompt, /source_population_summary 只证明全量覆盖和时间边界/);
  assert.match(prompt, /filter_code/);
  assert.match(prompt, /20260718T1600Z/);
  assert.doesNotMatch(prompt, /应被排除的纯噪声记录/);
  assert.doesNotMatch(prompt, /仅噪声创作者/);

  const draft = {
    limitations: ["当前只依据授权窗口内的保留观看事实。"],
    dimensions: {
      stable_interests: [],
      emerging_interests: [],
      content_form_preferences: [],
      scene_preferences: [],
      exploration_tendencies: [],
      creator_observations: []
    },
    overall_summary: "优先推荐：暂无足够证据。近期可试：保守探索。不要据此推荐：已排除的低参与记录。数据边界：当前只覆盖授权窗口。",
    uncertainty_notes: ["不确定记录仍被保守保留，但不能单独支撑稳定兴趣。"]
  };
  const insight = materializeInitialProfileInsight(draft, request);
  assert.equal(validateInitialProfileInsight(insight, request).length, 0);
  const preview = resolveInitialProfilePreview({
    request,
    hermesOutput: insight,
    behaviorEvidenceBatch: batch,
    now: NOW
  });
  assert.equal(preview.status, "ready");
  assert.equal(preview.writes_formal_profile, false);
  assert.equal(preview.insight.coverage.population_event_count, batch.evidence.length);
  assert.equal(
    preview.analysis_trace.filtering.analysis_population_event_count,
    batch.evidence.length - 1
  );
  assert.equal(
    preview.analysis_trace.filtering.core_population_event_count,
    batch.evidence.length - 3
  );
});

test("Phase E CLI 可在隔离 Hermes 进程中完成过滤账本和影子画像", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task014-phase-e-cli-"));
  const runtimeDirectory = join(directory, "runtime");
  const authorization = authorizationInput();
  const receipt = await configureDataAuthorization(
    join(runtimeDirectory, "data-authorization.json"),
    authorization,
    { confirm: DATA_AUTHORIZATION_CONFIRMATION, now: NOW }
  );
  const batch = buildBehaviorEvidenceBatch({
    profileId: PROFILE_ID,
    authorization: receipt,
    now: NOW,
    timeZone: "Asia/Shanghai",
    sources: {
      watch_history: [
        history("BV_CLI_1", "CLI 核心一", "CLI 创作者甲", 0.8, "2026-07-18T08:00:00.000Z"),
        history("BV_CLI_2", "CLI 核心二", "CLI 创作者乙", 0.7, "2026-07-18T08:02:00.000Z"),
        history("BV_CLI_3", "CLI 核心三", "CLI 创作者甲", 0.9, "2026-07-19T08:00:00.000Z")
      ]
    }
  });
  await new BehaviorEvidenceStore(join(runtimeDirectory, "evidence")).write(batch);

  const binDirectory = join(directory, "bin");
  const fakeHermesPath = join(binDirectory, "hermes");
  await mkdir(binDirectory, { recursive: true });
  await writeFile(fakeHermesPath, fakeHermesSource(), {
    encoding: "utf8",
    mode: 0o700
  });
  await chmod(fakeHermesPath, 0o700);
  const cliPath = new URL("../tools/profile-preview-cli.mjs", import.meta.url).pathname;
  const environment = {
    ...process.env,
    PATH: `${binDirectory}:${process.env.PATH}`,
    BILIBILI_CURATOR_RUNTIME_DIR: runtimeDirectory,
    FAKE_HERMES_CALL_LOG: join(directory, "hermes-calls.jsonl")
  };

  const filterRun = await execFileAsync(process.execPath, [
    cliPath,
    "filter",
    "--batch-id",
    batch.batch_id,
    "--slice-size",
    "1",
    "--max-slice-size",
    "1",
    "--concurrency",
    "3",
    "--model",
    "fake-model",
    "--provider",
    "fake-provider",
    "--resume",
    "true",
    "--confirm",
    HERMES_PROFILE_PREVIEW_CONFIRMATION
  ], { env: environment, maxBuffer: 2 * 1024 * 1024 });
  const filterOutput = JSON.parse(filterRun.stdout);
  assert.equal(filterOutput.ok, true);
  assert.equal(filterOutput.filter_ledger.status, "complete");
  assert.equal(filterOutput.filter_ledger.counts.keep_core, 3);
  assert.equal(filterOutput.filter_ledger.writes_formal_profile, false);
  assert.equal(filterOutput.concurrency, 3);
  const callEvents = (await readFile(environment.FAKE_HERMES_CALL_LOG, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const starts = callEvents.filter((item) => item.event === "start");
  const endsByCall = new Map(
    callEvents
      .filter((item) => item.event === "end")
      .map((item) => [item.call_id, item.at])
  );
  assert.equal(starts.length, 3);
  assert.ok(starts.some((left, index) =>
    starts.slice(index + 1).some((right) =>
      right.at < endsByCall.get(left.call_id)
      && left.at < endsByCall.get(right.call_id)
    )
  ), "至少两个过滤切片应在时间上重叠执行");

  const profileRun = await execFileAsync(process.execPath, [
    cliPath,
    "run-filtered",
    "--batch-id",
    batch.batch_id,
    "--model",
    "fake-model",
    "--provider",
    "fake-provider",
    "--confirm",
    HERMES_PROFILE_PREVIEW_CONFIRMATION
  ], { env: environment, maxBuffer: 2 * 1024 * 1024 });
  const profileOutput = JSON.parse(profileRun.stdout);
  assert.equal(profileOutput.ok, true);
  assert.equal(profileOutput.preview.status, "ready");
  assert.equal(profileOutput.preview.writes_formal_profile, false);
  assert.equal(profileOutput.run.writes_formal_profile, false);
});

async function buildPhaseEBatch() {
  const directory = await mkdtemp(join(tmpdir(), "task014-phase-e-auth-"));
  const receipt = await configureDataAuthorization(
    join(directory, "authorization.json"),
    authorizationInput(),
    { confirm: DATA_AUTHORIZATION_CONFIRMATION, now: NOW }
  );
  const sourceRows = [
    history("BV_CORE_4", "核心内容四", "核心创作者乙", 0.85, "2026-07-20T08:00:00.000Z"),
    history("BV_NOISE", "应被排除的纯噪声记录", "仅噪声创作者", 0.01, "2026-07-18T15:59:50.000Z"),
    history("BV_UNCERTAIN", "证据不足记录", "不确定创作者", 0.25, "2026-07-18T16:00:05.000Z"),
    history("BV_CORE_1", "核心内容一", "核心创作者甲", 0.9, "2026-07-18T16:00:20.000Z"),
    history("BV_TRANSIENT", "短期任务记录", "任务创作者", 0.6, "2026-07-19T02:00:00.000Z"),
    history("BV_CORE_2", "核心内容二", "核心创作者甲", 0.95, "2026-07-19T02:02:00.000Z"),
    history("BV_CORE_3", "核心内容三", "核心创作者乙", 0.8, "2026-07-19T08:00:00.000Z"),
    history("BV_CORE_5", "核心内容五", "核心创作者丙", 0.75, "2026-07-21T08:00:00.000Z")
  ];
  return buildBehaviorEvidenceBatch({
    profileId: PROFILE_ID,
    authorization: receipt,
    now: NOW,
    timeZone: "Asia/Shanghai",
    sources: { watch_history: sourceRows }
  });
}

function authorizationInput() {
  return {
    schema_version: "1.0",
    profile_ids: [PROFILE_ID],
    enabled_sources: ["watch_history"],
    hermes_fields: [
      "evidence_id",
      "source",
      "public_content_id",
      "title",
      "creator_name",
      "category",
      "watched_at",
      "watched_date",
      "duration_seconds",
      "watched_duration_seconds",
      "completion_ratio",
      "repeat_count",
      "explicit_project_feedback",
      "analysis_timezone",
      "temporal_distribution",
      "relationship_id",
      "relation",
      "public_titles"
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
    expires_at: "2027-07-28T08:00:00.000Z",
    purpose: "TASK-014 Phase E 自动化测试"
  };
}

function history(videoId, title, creator, completion, watchedAt) {
  return {
    bvid: videoId,
    title,
    author_name: creator,
    tag_name: "知识",
    view_at: watchedAt,
    duration: 1000,
    progress: Math.round(1000 * completion)
  };
}

function draftForSlice(slice) {
  return {
    slice_id: slice.slice_id,
    decisions: slice.rows.map((row) => {
      if (row.title === "应被排除的纯噪声记录") {
        return [row.row_key, "D", "S"];
      }
      if (row.title === "证据不足记录") return [row.row_key, "U", "M"];
      if (row.title === "短期任务记录") return [row.row_key, "R", "Q"];
      return [row.row_key, "K", "P"];
    }),
    limitations: []
  };
}

function fakeHermesSource() {
  return `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "sessions") process.exit(0);
const usageIndex = args.indexOf("--usage-file");
if (usageIndex >= 0) {
  fs.writeFileSync(args[usageIndex + 1], JSON.stringify({
    session_id: "20260728_080000_phase_e_fake"
  }));
}
const prompt = args.at(-1) || "";
if (prompt.startsWith("判断一批 B站观看事实")) {
  const callId = String(process.pid);
  if (process.env.FAKE_HERMES_CALL_LOG) {
    fs.appendFileSync(process.env.FAKE_HERMES_CALL_LOG, JSON.stringify({
      event: "start",
      call_id: callId,
      at: Date.now()
    }) + "\\n");
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  const payload = JSON.parse(prompt.slice(prompt.lastIndexOf("\\n{") + 1));
  process.stdout.write(JSON.stringify({
    slice_id: payload.slice.slice_id,
    decisions: payload.slice.rows.map((row) => [row[0], "K", "P"]),
    limitations: []
  }));
  if (process.env.FAKE_HERMES_CALL_LOG) {
    fs.appendFileSync(process.env.FAKE_HERMES_CALL_LOG, JSON.stringify({
      event: "end",
      call_id: callId,
      at: Date.now()
    }) + "\\n");
  }
  process.exit(0);
}
process.stdout.write(JSON.stringify({
  limitations: ["隔离 CLI 测试，不代表真实画像质量。"],
  dimensions: {
    stable_interests: [],
    emerging_interests: [],
    content_form_preferences: [],
    scene_preferences: [],
    exploration_tendencies: [],
    creator_observations: []
  },
  overall_summary: "优先推荐：暂无。近期可试：保守探索。不要据此推荐：测试夹具。数据边界：隔离测试。",
  uncertainty_notes: ["本结果只验证 CLI 编排。"]
}));
`;
}
