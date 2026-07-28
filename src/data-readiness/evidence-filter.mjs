import {
  chmod,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  utimes,
  writeFile
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import {
  FILTER_SLICE_POLICY_VERSION,
  buildEvidencePopulationSummary,
  buildFilterInputSlices,
  validateBehaviorEvidenceBatch
} from "./behavior-evidence.mjs";
import { DELETE_PROFILE_EVIDENCE_CONFIRMATION } from "./evidence-store.mjs";

export const FILTER_LEDGER_SCHEMA_VERSION = "1.0";
export const PROFILE_PREVIEW_FILTER_PROMPT_VERSION =
  "task-014-phase-e-evidence-filter-v2";
export const DELETE_PROFILE_FILTER_LEDGERS_CONFIRMATION =
  "DELETE_CURATOR_PROFILE_FILTER_LEDGERS";

export const FILTER_ACTIONS = Object.freeze({
  K: "keep_core",
  U: "keep_uncertain",
  R: "keep_transient",
  D: "discard_high_confidence"
});

export const FILTER_REASONS = Object.freeze({
  P: "positive_or_relevant",
  M: "insufficient_or_ambiguous_evidence",
  Q: "likely_transient_need",
  C: "observed_low_engagement_sequence",
  S: "observed_shallow_engagement",
  L: "observed_long_low_completion"
});

const VALID_ACTION_REASONS = Object.freeze({
  K: new Set(["P"]),
  U: new Set(["M"]),
  R: new Set(["Q"]),
  D: new Set(["C", "S", "L"])
});

export function buildEvidenceFilterPrompt(slice, context = {}) {
  validateFilterSlice(slice);
  const rows = slice.rows.map((row) => [
    row.row_key,
    row.title,
    row.creator_name,
    row.category,
    compactTimestamp(row.watched_at ?? row.watched_date ?? null),
    row.duration_seconds,
    row.watched_duration_seconds,
    row.completion_ratio,
    row.creator_total_events,
    row.creator_active_days,
    row.title_total_events,
    row.seconds_since_previous,
    row.previous_watched_duration_seconds,
    row.previous_completion_ratio
  ]);
  return [
    "判断一批 B站观看事实是否值得进入长期画像分析；本轮不生成画像、不归纳偏好。",
    `过滤提示版本：${PROFILE_PREVIEW_FILTER_PROMPT_VERSION}。`,
    "不得调用工具、读写文件、访问网络或补充未提供的事实。",
    "只能描述可观察行为。输入没有自动播放来源、搜索记录、后台播放或助眠场景字段；不得把这些原因写成事实。",
    "每行必须返回且只返回一次。row_key 是请求内对齐键，必须逐字复制，不能使用行号代替。",
    "动作与原因码：K/P=保留为核心证据；U/M=证据不足或矛盾，保守保留；R/Q=疑似短期任务，保留但不得单独支撑稳定兴趣；D/C=当前与上一条都低参与且间隔不超过本切片 session_gap_seconds；D/S=观看不超过30秒或完成度不超过3%；D/L=时长至少1小时且完成度不超过15%。",
    "D 只用于字段直接支持且你高度确定不应进入正向画像的记录。任何因果解释不确定、字段缺失、系列关系不清或证据冲突的记录必须 U，不能 D。",
    "时长与完成度同时缺失时必须 U/M。创作者跨多日反复出现时不得仅因本批只出现一次而判为短期任务。",
    "R 不是丢弃；它会进入画像输入，但只能作为近期或不确定上下文。",
    '严格返回单个 JSON：{"slice_id":"...","decisions":[["row_key","K|U|R|D","P|M|Q|C|S|L"]],"limitations":[]}。不要 Markdown、代码围栏或说明前后缀。',
    "",
    JSON.stringify({
      slice: {
        slice_id: slice.slice_id,
        offset: slice.offset,
        count: slice.count,
        total_count: slice.total_count,
        source_window: context.sourceWindow ?? null,
        analysis_timezone: context.analysisTimezone ?? null,
        boundary_context: compactBoundaryContext(slice),
        columns: [
          "row_key",
          "title",
          "creator_name",
          "category",
          "watched_at_or_date",
          "duration_seconds",
          "watched_duration_seconds",
          "completion_ratio",
          "creator_total_events",
          "creator_active_days",
          "title_total_events",
          "seconds_since_previous",
          "previous_watched_duration_seconds",
          "previous_completion_ratio"
        ],
        rows
      }
    })
  ].join("\n");
}

export function validateEvidenceFilterDraft(value, slice) {
  const errors = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return [finding("", "invalid_object")];
  }
  for (const key of Object.keys(value)) {
    if (!["slice_id", "decisions", "limitations"].includes(key)) {
      errors.push(finding(key, "unexpected_field"));
    }
  }
  if (value.slice_id !== slice?.slice_id) {
    errors.push(finding("slice_id", "request_mismatch"));
  }
  if (!Array.isArray(value.decisions)
    || value.decisions.length !== (slice?.rows?.length ?? -1)) {
    errors.push(finding("decisions", "row_count_mismatch"));
  }
  if (!Array.isArray(value.limitations)
    || value.limitations.length > 10
    || value.limitations.some((item) =>
      typeof item !== "string" || !item.trim() || Array.from(item).length > 200
    )) {
    errors.push(finding("limitations", "invalid_array"));
  }
  const seen = new Set();
  for (let index = 0; index < (value.decisions ?? []).length; index += 1) {
    const tuple = value.decisions[index];
    const path = `decisions.${index}`;
    if (!Array.isArray(tuple) || tuple.length !== 3) {
      errors.push(finding(path, "invalid_tuple"));
      continue;
    }
    const [rowKey, action, reason] = tuple;
    const row = slice?.rows?.[index];
    if (rowKey !== row?.row_key) {
      errors.push(finding(`${path}.0`, "row_key_order_mismatch"));
    }
    if (seen.has(rowKey)) errors.push(finding(`${path}.0`, "duplicate_row_key"));
    seen.add(rowKey);
    if (!Object.hasOwn(FILTER_ACTIONS, action)) {
      errors.push(finding(`${path}.1`, "invalid_action"));
      continue;
    }
    if (!Object.hasOwn(FILTER_REASONS, reason)
      || !VALID_ACTION_REASONS[action].has(reason)) {
      errors.push(finding(`${path}.2`, "invalid_action_reason_pair"));
      continue;
    }
    validateObservableDiscard(row, action, reason, path, errors, slice);
  }
  return uniqueFindings(errors);
}

export function createFilterRunDescriptor(batch, slices, options = {}) {
  assertBatch(batch);
  if (!Array.isArray(slices) || slices.length === 0) {
    throw filterError("FILTER_SLICES_REQUIRED", "过滤运行至少需要一个切片");
  }
  const projection = slices.map((slice) => ({
    slice_id: slice.slice_id,
    offset: slice.offset,
    count: slice.count,
    previous_context: slice.previous_context,
    next_context: slice.next_context,
    rows: slice.rows
  }));
  const inputHash = sha256(stableJson(projection));
  const descriptor = {
    prompt_version: clean(options.promptVersion, 160)
      || PROFILE_PREVIEW_FILTER_PROMPT_VERSION,
    slice_policy_version: FILTER_SLICE_POLICY_VERSION,
    target_size: slices[0].target_size,
    max_size: slices[0].max_size,
    session_gap_seconds: slices[0].session_gap_seconds,
    model: clean(options.model, 160) || null,
    provider: clean(options.provider, 160) || null,
    input_hash: inputHash
  };
  return {
    ...descriptor,
    request_hash: sha256(stableJson({
      batch_id: batch.batch_id,
      consent_receipt_id: batch.consent_receipt_id,
      ...descriptor
    })),
    slice_count: slices.length,
    evidence_count: batch.evidence.length
  };
}

export function createFilterLedger(batch, slices, descriptor, options = {}) {
  assertBatch(batch);
  return {
    schema_version: FILTER_LEDGER_SCHEMA_VERSION,
    ledger_id: `filter_${descriptor.request_hash.slice(0, 24)}`,
    profile_id: batch.profile_id,
    batch_id: batch.batch_id,
    consent_receipt_id: batch.consent_receipt_id,
    generated_at: toIso(options.now ?? new Date()),
    updated_at: toIso(options.now ?? new Date()),
    status: "partial",
    request: structuredClone(descriptor),
    slice_results: [],
    decisions: [],
    counts: emptyCounts(),
    completed_slice_ids: [],
    writes_formal_profile: false
  };
}

export function applyFilterDraftToLedger(
  ledger,
  draft,
  slice,
  batch,
  runMetadata = {}
) {
  const ledgerErrors = validateFilterLedger(ledger, batch, { allowPartial: true });
  if (ledgerErrors.length > 0) {
    throw filterError(
      "INVALID_FILTER_LEDGER",
      `过滤账本无效：${ledgerErrors[0].path}/${ledgerErrors[0].code}`
    );
  }
  const draftErrors = validateEvidenceFilterDraft(draft, slice);
  if (draftErrors.length > 0) {
    throw filterError(
      "INVALID_EVIDENCE_FILTER_DRAFT",
      `过滤结果无效：${draftErrors[0].path}/${draftErrors[0].code}`
    );
  }
  if (ledger.completed_slice_ids.includes(slice.slice_id)) {
    return structuredClone(ledger);
  }
  const next = structuredClone(ledger);
  const decisions = draft.decisions.map(([rowKey, actionCode, reasonCode], index) => ({
    evidence_id: slice.rows[index].evidence_id,
    row_key: rowKey,
    slice_id: slice.slice_id,
    action: FILTER_ACTIONS[actionCode],
    reason: FILTER_REASONS[reasonCode],
    observed_support: observedSupport(slice.rows[index])
  }));
  next.slice_results.push({
    slice_id: slice.slice_id,
    offset: slice.offset,
    count: slice.count,
    prompt_chars: Number(runMetadata.prompt_chars ?? 0),
    attempts: Number(runMetadata.attempts ?? 1),
    elapsed_ms: Number(runMetadata.elapsed_ms ?? 0),
    model: clean(runMetadata.model, 160) || ledger.request.model,
    provider: clean(runMetadata.provider, 160) || ledger.request.provider,
    limitation_count: draft.limitations.length
  });
  next.decisions.push(...decisions);
  next.completed_slice_ids.push(slice.slice_id);
  next.counts = countDecisions(next.decisions);
  next.updated_at = monotonicIso(
    runMetadata.now ?? new Date(),
    ledger.updated_at
  );
  if (next.completed_slice_ids.length === next.request.slice_count) {
    next.status = "complete";
  }
  const nextErrors = validateFilterLedger(next, batch, {
    allowPartial: next.status !== "complete"
  });
  if (nextErrors.length > 0) {
    throw filterError(
      "INVALID_FILTER_LEDGER",
      `过滤账本更新无效：${nextErrors[0].path}/${nextErrors[0].code}`
    );
  }
  return next;
}

export function validateFilterLedger(value, batch, options = {}) {
  const errors = [];
  if (value?.schema_version !== FILTER_LEDGER_SCHEMA_VERSION) {
    errors.push(finding("schema_version", "invalid"));
  }
  if (!/^filter_[a-f0-9]{24}$/.test(value?.ledger_id ?? "")) {
    errors.push(finding("ledger_id", "invalid"));
  }
  if (batch) {
    if (value?.profile_id !== batch.profile_id) errors.push(finding("profile_id", "scope_mismatch"));
    if (value?.batch_id !== batch.batch_id) errors.push(finding("batch_id", "scope_mismatch"));
    if (value?.consent_receipt_id !== batch.consent_receipt_id) {
      errors.push(finding("consent_receipt_id", "scope_mismatch"));
    }
  }
  if (!["partial", "complete"].includes(value?.status)) {
    errors.push(finding("status", "invalid"));
  }
  if (!value?.request || typeof value.request !== "object") {
    errors.push(finding("request", "missing"));
  } else {
    const expectedLedgerId = `filter_${String(value.request.request_hash ?? "").slice(0, 24)}`;
    if (value.ledger_id !== expectedLedgerId) errors.push(finding("ledger_id", "request_hash_mismatch"));
    if (!/^[a-f0-9]{64}$/.test(value.request.request_hash ?? "")) {
      errors.push(finding("request.request_hash", "invalid"));
    }
    if (![
      "task-014-phase-e-evidence-filter-v1",
      PROFILE_PREVIEW_FILTER_PROMPT_VERSION
    ].includes(value.request.prompt_version)) {
      errors.push(finding("request.prompt_version", "unsupported"));
    }
    if (value.request.slice_policy_version !== FILTER_SLICE_POLICY_VERSION) {
      errors.push(finding("request.slice_policy_version", "unsupported"));
    }
    for (const key of ["target_size", "max_size", "session_gap_seconds", "slice_count"]) {
      if (!Number.isInteger(value.request[key]) || value.request[key] < 1) {
        errors.push(finding(`request.${key}`, "invalid"));
      }
    }
    if (!/^[a-f0-9]{64}$/.test(value.request.input_hash ?? "")) {
      errors.push(finding("request.input_hash", "invalid"));
    }
    if (batch
      && Number.isInteger(value.request.target_size)
      && Number.isInteger(value.request.max_size)
      && Number.isInteger(value.request.session_gap_seconds)) {
      try {
        const expectedSlices = buildFilterInputSlices(batch, {
          targetSize: value.request.target_size,
          maxSize: value.request.max_size,
          sessionGapSeconds: value.request.session_gap_seconds
        });
        const expectedRequest = createFilterRunDescriptor(batch, expectedSlices, {
          model: value.request.model,
          provider: value.request.provider,
          promptVersion: value.request.prompt_version
        });
        if (stableJson(expectedRequest) !== stableJson(value.request)) {
          errors.push(finding("request", "descriptor_mismatch"));
        }
      } catch {
        errors.push(finding("request", "descriptor_invalid"));
      }
    }
  }
  if (!Array.isArray(value?.decisions)
    || !Array.isArray(value?.completed_slice_ids)
    || !Array.isArray(value?.slice_results)) {
    errors.push(finding("decisions", "invalid_array"));
    return uniqueFindings(errors);
  }
  if (new Set(value.completed_slice_ids).size !== value.completed_slice_ids.length) {
    errors.push(finding("completed_slice_ids", "duplicate"));
  }
  if (value.slice_results.length !== value.completed_slice_ids.length) {
    errors.push(finding("slice_results", "count_mismatch"));
  }
  if (!isIso(value?.generated_at) || !isIso(value?.updated_at)) {
    errors.push(finding("updated_at", "invalid_datetime"));
  }
  const allowedEvidenceIds = new Set((batch?.evidence ?? []).map((item) => item.evidence_id));
  const evidenceIds = new Set();
  for (let index = 0; index < value.decisions.length; index += 1) {
    const item = value.decisions[index];
    const path = `decisions.${index}`;
    if (!allowedEvidenceIds.has(item?.evidence_id)) {
      errors.push(finding(`${path}.evidence_id`, "outside_batch"));
    }
    if (evidenceIds.has(item?.evidence_id)) {
      errors.push(finding(`${path}.evidence_id`, "duplicate"));
    }
    evidenceIds.add(item?.evidence_id);
    if (!Object.values(FILTER_ACTIONS).includes(item?.action)) {
      errors.push(finding(`${path}.action`, "invalid"));
    }
    if (!Object.values(FILTER_REASONS).includes(item?.reason)) {
      errors.push(finding(`${path}.reason`, "invalid"));
    }
  }
  if (value.status === "complete" && options.allowPartial !== true) {
    if (batch && evidenceIds.size !== batch.evidence.length) {
      errors.push(finding("decisions", "incomplete_coverage"));
    }
    if (value.completed_slice_ids.length !== value.request?.slice_count) {
      errors.push(finding("completed_slice_ids", "incomplete_coverage"));
    }
  }
  const counts = countDecisions(value.decisions);
  if (JSON.stringify(counts) !== JSON.stringify(value.counts)) {
    errors.push(finding("counts", "count_mismatch"));
  }
  if (value?.writes_formal_profile !== false) {
    errors.push(finding("writes_formal_profile", "must_be_false"));
  }
  return uniqueFindings(errors);
}

export function applyFilterLedger(batch, ledger) {
  const errors = validateFilterLedger(ledger, batch);
  if (errors.length > 0) {
    throw filterError(
      "INVALID_FILTER_LEDGER",
      `过滤账本无效：${errors[0].path}/${errors[0].code}`
    );
  }
  if (ledger.status !== "complete") {
    throw filterError("FILTER_LEDGER_INCOMPLETE", "过滤账本尚未覆盖全部证据");
  }
  const decisionByEvidenceId = new Map(
    ledger.decisions.map((item) => [item.evidence_id, item])
  );
  const chronological = [...batch.evidence].sort((left, right) =>
    evidenceTimestamp(left) - evidenceTimestamp(right)
      || left.evidence_id.localeCompare(right.evidence_id)
  );
  const retainedEvidence = [];
  const coreEvidence = [];
  const uncertainEvidence = [];
  const transientEvidence = [];
  const discardedEvidenceIds = [];
  for (const item of chronological) {
    const decision = decisionByEvidenceId.get(item.evidence_id);
    if (decision.action === "discard_high_confidence") {
      discardedEvidenceIds.push(item.evidence_id);
      continue;
    }
    const projected = {
      ...structuredClone(item),
      filter_action: decision.action,
      filter_reason: decision.reason
    };
    retainedEvidence.push(projected);
    if (decision.action === "keep_core") coreEvidence.push(projected);
    if (decision.action === "keep_uncertain") uncertainEvidence.push(projected);
    if (decision.action === "keep_transient") transientEvidence.push(projected);
  }
  const includeTemporalDistribution = batch.summary.population.temporal_distribution !== undefined;
  const summaryOptions = {
    timeZone: batch.analysis_timezone,
    includeTemporalDistribution
  };
  return {
    retained_evidence: retainedEvidence,
    core_evidence: coreEvidence,
    uncertain_evidence: uncertainEvidence,
    transient_evidence: transientEvidence,
    discarded_evidence_ids: discardedEvidenceIds,
    analysis_population_summary: buildEvidencePopulationSummary(
      retainedEvidence,
      summaryOptions
    ),
    core_population_summary: buildEvidencePopulationSummary(
      coreEvidence,
      summaryOptions
    ),
    filter_summary: {
      ledger_id: ledger.ledger_id,
      prompt_version: ledger.request.prompt_version,
      source_evidence_count: batch.evidence.length,
      retained_evidence_count: retainedEvidence.length,
      discarded_evidence_count: discardedEvidenceIds.length,
      counts: structuredClone(ledger.counts),
      slice_policy_version: ledger.request.slice_policy_version
    }
  };
}

export class FilterLedgerStore {
  constructor(rootDirectory) {
    this.rootDirectory = resolve(rootDirectory);
    this.locksDirectory = join(this.rootDirectory, "locks");
  }

  async initialize() {
    await mkdir(this.rootDirectory, { recursive: true, mode: 0o700 });
    await mkdir(this.locksDirectory, { recursive: true, mode: 0o700 });
    await chmod(this.rootDirectory, 0o700);
    await chmod(this.locksDirectory, 0o700);
  }

  async write(ledger, batch, options = {}) {
    const errors = validateFilterLedger(ledger, batch, {
      allowPartial: ledger?.status !== "complete"
    });
    if (errors.length > 0) {
      throw filterError(
        "INVALID_FILTER_LEDGER",
        `过滤账本无效：${errors[0].path}/${errors[0].code}`
      );
    }
    await this.initialize();
    const path = this.pathFor(ledger.profile_id, ledger.batch_id, ledger.ledger_id);
    if (options.expectedUpdatedAt !== undefined) {
      const existing = await this.readPath(path, { optional: true });
      if ((existing?.updated_at ?? null) !== options.expectedUpdatedAt) {
        throw filterError("FILTER_LEDGER_CONFLICT", "过滤账本已被其他进程更新");
      }
    }
    await atomicPrivateJson(path, ledger);
    return { path, ledger: structuredClone(ledger) };
  }

  async read(profileId, batchId, ledgerId, batch) {
    const path = this.pathFor(profileId, batchId, ledgerId);
    const ledger = await this.readPath(path);
    const errors = validateFilterLedger(ledger, batch, {
      allowPartial: ledger?.status !== "complete"
    });
    if (errors.length > 0) {
      throw filterError(
        "FILTER_LEDGER_CORRUPT",
        `过滤账本不可用：${errors[0].path}/${errors[0].code}`
      );
    }
    return structuredClone(ledger);
  }

  async findByRequest(batch, requestHash) {
    const ledgerId = `filter_${String(requestHash).slice(0, 24)}`;
    return this.read(batch.profile_id, batch.batch_id, ledgerId, batch);
  }

  async findLatestComplete(batch) {
    await this.initialize();
    const prefix = `${safeIdentifier(batch.profile_id)}.${batch.batch_id}.filter_`;
    const candidates = [];
    for (const name of await readdir(this.rootDirectory)) {
      if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
      const ledger = await this.readPath(join(this.rootDirectory, name), { optional: true });
      if (ledger?.status === "complete"
        && ledger.consent_receipt_id === batch.consent_receipt_id
        && validateFilterLedger(ledger, batch).length === 0) {
        candidates.push(ledger);
      }
    }
    candidates.sort((left, right) =>
      String(right.updated_at).localeCompare(String(left.updated_at))
    );
    if (candidates.length === 0) {
      throw filterError("FILTER_LEDGER_NOT_FOUND", "找不到完整且匹配当前授权的过滤账本");
    }
    return structuredClone(candidates[0]);
  }

  async withRunLock(ledger, callback) {
    await this.initialize();
    const lockPath = join(this.locksDirectory, `${ledger.ledger_id}.lock`);
    await removeStaleLock(lockPath);
    let handle;
    try {
      handle = await open(lockPath, "wx", 0o600);
    } catch (error) {
      if (error.code === "EEXIST") {
        throw filterError("FILTER_RUN_LOCKED", "同一过滤运行正在由其他进程执行");
      }
      throw error;
    }
    const heartbeat = setInterval(() => {
      const now = new Date();
      void utimes(lockPath, now, now).catch(() => {});
    }, 30_000);
    heartbeat.unref();
    try {
      return await callback();
    } finally {
      clearInterval(heartbeat);
      await handle?.close().catch(() => {});
      await unlink(lockPath).catch(() => {});
    }
  }

  async deletionPreview(profileId) {
    await this.initialize();
    const prefix = `${safeIdentifier(profileId)}.`;
    const files = (await readdir(this.rootDirectory))
      .filter((name) => name.startsWith(prefix) && name.endsWith(".json"))
      .map((name) => join(this.rootDirectory, name));
    return { profile_id: profileId, files, ledger_count: files.length };
  }

  async deleteForProfile(profileId, options = {}) {
    const preview = await this.deletionPreview(profileId);
    if (![
      DELETE_PROFILE_FILTER_LEDGERS_CONFIRMATION,
      DELETE_PROFILE_EVIDENCE_CONFIRMATION
    ].includes(options.confirm)) {
      throw filterError(
        "FILTER_LEDGER_DELETE_CONFIRMATION_REQUIRED",
        `删除过滤账本必须提供确认词 ${DELETE_PROFILE_FILTER_LEDGERS_CONFIRMATION}`
      );
    }
    for (const path of preview.files) {
      await unlink(path).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    return { ...preview, deleted: true };
  }

  pathFor(profileId, batchId, ledgerId) {
    if (!/^behavior_[a-f0-9]{24}$/.test(batchId ?? "")) {
      throw new TypeError("batchId 格式无效");
    }
    if (!/^filter_[a-f0-9]{24}$/.test(ledgerId ?? "")) {
      throw new TypeError("ledgerId 格式无效");
    }
    return join(
      this.rootDirectory,
      `${safeIdentifier(profileId)}.${batchId}.${ledgerId}.json`
    );
  }

  async readPath(path, options = {}) {
    try {
      return JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT" && options.optional) return null;
      if (error.code === "ENOENT") {
        throw filterError("FILTER_LEDGER_NOT_FOUND", "找不到过滤账本");
      }
      throw filterError("FILTER_LEDGER_CORRUPT", "过滤账本不可读");
    }
  }
}

function validateObservableDiscard(row, action, reason, path, errors, slice) {
  if (action !== "D") return;
  if (reason === "C") {
    const currentLow = isLowEngagement(row);
    const previousLow = isLowEngagement({
      watched_duration_seconds: row?.previous_watched_duration_seconds,
      completion_ratio: row?.previous_completion_ratio
    });
    const hasShortSequence = Number.isFinite(row?.seconds_since_previous)
      && row.seconds_since_previous <= slice.session_gap_seconds;
    if (!currentLow || !previousLow || !hasShortSequence) {
      errors.push(finding(path, "sequence_discard_missing_observable_fields"));
    }
  }
  if (reason === "S"
    && !(
      (Number.isFinite(row?.watched_duration_seconds)
        && row.watched_duration_seconds <= 30)
      || (Number.isFinite(row?.completion_ratio)
        && row.completion_ratio <= 0.03)
    )) {
    errors.push(finding(path, "shallow_discard_missing_watched_duration"));
  }
  if (reason === "L"
    && !(Number.isFinite(row?.duration_seconds)
      && row.duration_seconds >= 3600
      && Number.isFinite(row?.completion_ratio)
      && row.completion_ratio <= 0.15)) {
    errors.push(finding(path, "long_low_completion_missing_fields"));
  }
}

function isLowEngagement(row) {
  return (Number.isFinite(row?.watched_duration_seconds)
      && row.watched_duration_seconds <= 60)
    || (Number.isFinite(row?.completion_ratio)
      && row.completion_ratio <= 0.15);
}

function observedSupport(row) {
  return {
    has_exact_time: typeof row.watched_at === "string",
    has_duration: Number.isFinite(row.duration_seconds),
    has_watched_duration: Number.isFinite(row.watched_duration_seconds),
    has_completion: Number.isFinite(row.completion_ratio),
    creator_total_events: row.creator_total_events,
    creator_active_days: row.creator_active_days,
    title_total_events: row.title_total_events,
    seconds_since_previous: row.seconds_since_previous
  };
}

function countDecisions(decisions) {
  const counts = emptyCounts();
  for (const item of decisions ?? []) {
    if (Object.hasOwn(counts, item.action)) counts[item.action] += 1;
  }
  return counts;
}

function emptyCounts() {
  return {
    keep_core: 0,
    keep_uncertain: 0,
    keep_transient: 0,
    discard_high_confidence: 0
  };
}

function validateFilterSlice(slice) {
  if (!/^slice_[a-f0-9]{20}$/.test(slice?.slice_id ?? "")
    || !Array.isArray(slice?.rows)
    || slice.rows.length !== slice.count) {
    throw filterError("INVALID_FILTER_SLICE", "过滤切片无效");
  }
}

function assertBatch(batch) {
  const errors = validateBehaviorEvidenceBatch(batch);
  if (errors.length > 0) {
    throw filterError(
      "INVALID_BEHAVIOR_EVIDENCE_BATCH",
      `行为证据包无效：${errors[0].path}/${errors[0].code}`
    );
  }
}

async function atomicPrivateJson(path, value) {
  const absolutePath = resolve(path);
  const temporaryPath = `${absolutePath}.${process.pid}.${Date.now()}.tmp`;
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

async function removeStaleLock(path) {
  try {
    const value = await stat(path);
    if (Date.now() - value.mtimeMs > 2 * 60_000) {
      await unlink(path);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function evidenceTimestamp(item) {
  const exact = Date.parse(item?.watched_at ?? "");
  if (Number.isFinite(exact)) return exact;
  const dateOnly = Date.parse(`${item?.watched_date ?? "1970-01-01"}T00:00:00.000Z`);
  return Number.isFinite(dateOnly) ? dateOnly : 0;
}

function safeIdentifier(value) {
  const normalized = clean(value, 160);
  if (!/^[0-9A-Za-z_-]+$/.test(normalized)) {
    throw new TypeError("标识符格式无效");
  }
  return normalized;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${stableJson(value[key])}`
    ).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function clean(value, maximum) {
  return typeof value === "string" ? value.trim().slice(0, maximum) : "";
}

function toIso(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间无效");
  return date.toISOString();
}

function isIso(value) {
  if (typeof value !== "string") return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

function finding(path, code, detail) {
  return detail ? { path, code, detail } : { path, code };
}

function uniqueFindings(values) {
  const seen = new Set();
  return values.filter((item) => {
    const key = `${item.path}|${item.code}|${item.detail ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function filterError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function compactTimestamp(value) {
  if (!value || typeof value !== "string") return null;
  // 保留年份和 UTC 标识，避免跨年窗口碰撞或把 UTC 误读为本地时间。
  // "2026-07-08T04:18:37.000Z" → "20260708T0418Z"
  // "2026-07-08" → "20260708"
  const iso = value.trim();
  if (iso.length >= 16 && iso[4] === "-" && iso[7] === "-") {
    const date = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
    if (iso.length >= 13 && iso[10] === "T") {
      const zone = iso.endsWith("Z") ? "Z" : "";
      return `${date}T${iso.slice(11, 13)}${iso.slice(14, 16)}${zone}`;
    }
    return date;
  }
  return value;
}

function compactBoundaryContext(slice) {
  const columns = [
    "row_key",
    "title",
    "creator_name",
    "category",
    "watched_at_or_date",
    "watched_duration_seconds",
    "completion_ratio"
  ];
  const project = (row) => [
    row.row_key,
    row.title,
    row.creator_name,
    row.category,
    compactTimestamp(row.watched_at ?? row.watched_date ?? null),
    row.watched_duration_seconds,
    row.completion_ratio
  ];
  return {
    columns,
    previous_rows: slice.previous_context.map(project),
    next_rows: slice.next_context.map(project)
  };
}

function monotonicIso(value, previousValue) {
  const candidate = new Date(value);
  if (Number.isNaN(candidate.getTime())) {
    throw new TypeError("时间无效");
  }
  const previous = Date.parse(previousValue ?? "");
  if (Number.isFinite(previous) && candidate.getTime() <= previous) {
    return new Date(previous + 1).toISOString();
  }
  return candidate.toISOString();
}
