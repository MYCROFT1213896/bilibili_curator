#!/usr/bin/env node
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BehaviorEvidenceStore,
  DELETE_PROFILE_FILTER_LEDGERS_CONFIRMATION,
  DELETE_PROFILE_PREVIEW_CONFIRMATION,
  FilterLedgerStore,
  applyFilterDraftToLedger,
  buildEvidenceFilterPrompt,
  buildFilterInputSlices,
  buildFilteredProfilePreviewRequest,
  createFilterLedger,
  createFilterRunDescriptor,
  buildHermesProfilePreviewPrompt,
  buildInitialProfilePreviewRequest,
  HERMES_PROFILE_PREVIEW_CONFIRMATION,
  loadDataAuthorization,
  materializeInitialProfileInsight,
  NORMALIZE_PROFILE_PREVIEW_CONFIRMATION,
  parseHermesProfilePreviewOutput,
  ProfilePreviewStore,
  REJECT_PROFILE_PREVIEW_CONFIRMATION,
  REJECT_PROFILE_PREVIEW_QA_CONFIRMATION,
  resolveInitialProfilePreview,
  summarizeProfilePreview,
  validateInitialProfileInsightDraft,
  validateEvidenceFilterDraft
} from "../src/data-readiness/index.mjs";
import { mkdir, readFile, unlink } from "node:fs/promises";

const rootDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runtimeDirectory = resolve(
  process.env.BILIBILI_CURATOR_RUNTIME_DIR
    ?? join(rootDirectory, ".runtime/production")
);
const authorizationPath = join(runtimeDirectory, "data-authorization.json");
const evidenceStore = new BehaviorEvidenceStore(join(runtimeDirectory, "evidence"));
const previewStore = new ProfilePreviewStore(join(runtimeDirectory, "profile-previews"));
const filterLedgerStore = new FilterLedgerStore(join(runtimeDirectory, "filter-ledgers"));
let hermesUsageSequence = 0;

try {
  const result = await main(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({
    ok: false,
    code: error.code ?? "PROFILE_PREVIEW_ERROR",
    error: error.message
  })}\n`);
  process.exitCode = 1;
}

async function main(argv) {
  const [command = "help", ...rest] = argv;
  const args = parseArgs(rest);
  if (["help", "--help", "-h"].includes(command)) {
    return {
      commands: {
        filter: `filter --batch-id <id> --model <model> --provider <provider> [--slice-size <n> --max-slice-size <n>] [--concurrency <1-4，默认3>] [--resume true] --confirm ${HERMES_PROFILE_PREVIEW_CONFIRMATION}`,
        "run-filtered": `run-filtered --batch-id <id> [--ledger-id <id>] --model <model> --provider <provider> --confirm ${HERMES_PROFILE_PREVIEW_CONFIRMATION}`,
        "filter-inspect": "filter-inspect --batch-id <id> [--ledger-id <id>]",
        "delete-filter-ledgers": `delete-filter-ledgers --profile-id <id> --confirm ${DELETE_PROFILE_FILTER_LEDGERS_CONFIRMATION}`,
        inspect: "inspect --profile-id <id> --batch-id <id>",
        reject: `reject --profile-id <id> --batch-id <id> --confirm ${REJECT_PROFILE_PREVIEW_CONFIRMATION}`,
        "qa-reject": `qa-reject --profile-id <id> --batch-id <id> --confirm ${REJECT_PROFILE_PREVIEW_QA_CONFIRMATION}`,
        normalize: `normalize --profile-id <id> --batch-id <id> --confirm ${NORMALIZE_PROFILE_PREVIEW_CONFIRMATION}`,
        "delete-preview": "delete-preview --profile-id <id>",
        delete: `delete --profile-id <id> --confirm ${DELETE_PROFILE_PREVIEW_CONFIRMATION}`
      },
      note: "filter 只生成私有决策账本；run-filtered 只生成影子预览。失败时保留上一份有效画像，所有入口都不写正式画像。"
    };
  }
  if (command === "inspect") {
    const preview = await previewStore.read(
      requiredArg(args, "profile-id"),
      requiredArg(args, "batch-id")
    );
    return { preview: summarizeProfilePreview(preview) };
  }
  if (command === "delete-preview") {
    return previewStore.deletionPreview(requiredArg(args, "profile-id"));
  }
  if (command === "delete-filter-ledgers") {
    return filterLedgerStore.deleteForProfile(requiredArg(args, "profile-id"), {
      confirm: requiredArg(args, "confirm")
    });
  }
  if (command === "reject") {
    const result = await previewStore.markProductRejected(
      requiredArg(args, "profile-id"),
      requiredArg(args, "batch-id"),
      { confirm: requiredArg(args, "confirm") }
    );
    return { path: result.path, preview: summarizeProfilePreview(result.preview) };
  }
  if (command === "qa-reject") {
    const result = await previewStore.markQaRejected(
      requiredArg(args, "profile-id"),
      requiredArg(args, "batch-id"),
      { confirm: requiredArg(args, "confirm") }
    );
    return { path: result.path, preview: summarizeProfilePreview(result.preview) };
  }
  if (command === "normalize") {
    if (requiredArg(args, "confirm") !== NORMALIZE_PROFILE_PREVIEW_CONFIRMATION) {
      throw cliError(
        "PROFILE_PREVIEW_NORMALIZE_CONFIRMATION_REQUIRED",
        `规范化 QA 判废预览必须提供确认词 ${NORMALIZE_PROFILE_PREVIEW_CONFIRMATION}`
      );
    }
    const profileId = requiredArg(args, "profile-id");
    const batchId = requiredArg(args, "batch-id");
    const authorization = await loadDataAuthorization(authorizationPath);
    if (!authorization.active) {
      throw cliError("DATA_AUTHORIZATION_INACTIVE", "没有有效的真实数据授权");
    }
    const batch = await evidenceStore.read(batchId);
    if (batch.profile_id !== profileId
      || batch.consent_receipt_id !== authorization.receipt.consent_receipt_id) {
      throw cliError("PROFILE_PREVIEW_NORMALIZE_SCOPE_MISMATCH", "预览、证据包与当前授权不一致");
    }
    const previous = await previewStore.read(profileId, batchId);
    if (previous.status !== "rejected_by_qa") {
      throw cliError("PROFILE_PREVIEW_NOT_QA_REJECTED", "只允许规范化已被 QA 判废的预览");
    }
    const { request } = buildInitialProfilePreviewRequest({
      behaviorEvidenceBatch: batch,
      now: previous.insight.generated_at
    });
    const draft = {
      limitations: previous.insight.coverage.limitations,
      dimensions: previous.insight.dimensions,
      overall_summary: previous.insight.overall_summary,
      uncertainty_notes: previous.insight.uncertainty_notes
    };
    const insight = materializeInitialProfileInsight(draft, request);
    const preview = resolveInitialProfilePreview({
      request,
      hermesOutput: insight,
      behaviorEvidenceBatch: batch
    });
    if (!["ready", "awaiting_product_review"].includes(preview.status)) {
      throw cliError(
        "NORMALIZED_PROFILE_PREVIEW_INVALID",
        `规范化结果仍不合法：${preview.validation_errors[0]?.path}/${preview.validation_errors[0]?.code}`
      );
    }
    preview.normalization = {
      source_status: previous.status,
      policy: "conservative-semantic-normalization-v1",
      creates_new_claims: false
    };
    const saved = await previewStore.write(preview);
    return { path: saved.path, preview: summarizeProfilePreview(preview) };
  }
  if (command === "delete") {
    return previewStore.deleteForProfile(requiredArg(args, "profile-id"), {
      confirm: requiredArg(args, "confirm")
    });
  }
  if (!["filter", "run-filtered", "filter-inspect"].includes(command)) {
    throw new TypeError(`未知命令：${command}`);
  }
  if (command === "filter-inspect") {
    const authorization = await loadDataAuthorization(authorizationPath);
    if (!authorization.active) {
      throw cliError("DATA_AUTHORIZATION_INACTIVE", "没有有效的真实数据授权");
    }
    const batch = await evidenceStore.read(requiredArg(args, "batch-id"));
    if (batch.consent_receipt_id !== authorization.receipt.consent_receipt_id) {
      throw cliError("CONSENT_RECEIPT_MISMATCH", "证据包与当前授权回执不一致");
    }
    const ledger = args["ledger-id"]
      ? await filterLedgerStore.read(
          batch.profile_id,
          batch.batch_id,
          requiredArg(args, "ledger-id"),
          batch
        )
      : await filterLedgerStore.findLatestComplete(batch);
    return { filter_ledger: summarizeFilterLedger(ledger) };
  }
  if (requiredArg(args, "confirm") !== HERMES_PROFILE_PREVIEW_CONFIRMATION) {
    throw cliError(
      "HERMES_PROFILE_PREVIEW_CONFIRMATION_REQUIRED",
      `发送精选证据给 Hermes 必须提供确认词 ${HERMES_PROFILE_PREVIEW_CONFIRMATION}`
    );
  }
  const authorization = await loadDataAuthorization(authorizationPath);
  if (!authorization.active) {
    throw cliError("DATA_AUTHORIZATION_INACTIVE", "没有有效的真实数据授权");
  }
  const batch = await evidenceStore.read(requiredArg(args, "batch-id"));
  if (batch.consent_receipt_id !== authorization.receipt.consent_receipt_id) {
    throw cliError("CONSENT_RECEIPT_MISMATCH", "证据包与当前授权回执不一致");
  }
  const sceneCards = JSON.parse(await readFile(join(rootDirectory, "data/scene-cards.json"), "utf8"));
  if (command === "filter") {
    return runEvidenceFilter({
      batch,
      targetSize: optionalPositiveIntegerArg(args, "slice-size", 200),
      maxSize: optionalPositiveIntegerArg(args, "max-slice-size", 240),
      sessionGapSeconds: optionalPositiveIntegerArg(args, "session-gap-seconds", 1800),
      model: requiredModelArg(args, "model"),
      provider: requiredProviderArg(args, "provider"),
      concurrency: optionalBoundedPositiveIntegerArg(args, "concurrency", 3, 4),
      resume: optionalBooleanArg(args, "resume", true)
    });
  }
  if (command === "run-filtered") {
    return runFilteredProfilePreview({
      batch,
      sceneCards,
      ledgerId: args["ledger-id"] ? requiredArg(args, "ledger-id") : null,
      model: requiredModelArg(args, "model"),
      provider: requiredProviderArg(args, "provider")
    });
  }
}

async function runEvidenceFilter({
  batch,
  targetSize,
  maxSize,
  sessionGapSeconds,
  model,
  provider,
  concurrency,
  resume
}) {
  const slices = buildFilterInputSlices(batch, {
    targetSize,
    maxSize,
    sessionGapSeconds
  });
  const descriptor = createFilterRunDescriptor(batch, slices, { model, provider });
  let ledger;
  try {
    ledger = await filterLedgerStore.findByRequest(batch, descriptor.request_hash);
    if (!resume) {
      throw cliError(
        "FILTER_LEDGER_ALREADY_EXISTS",
        "相同输入、模型和提示版本的过滤账本已存在；使用 --resume true 安全续跑"
      );
    }
  } catch (error) {
    if (error.code !== "FILTER_LEDGER_NOT_FOUND") throw error;
    ledger = createFilterLedger(batch, slices, descriptor);
    await filterLedgerStore.write(ledger, batch);
  }
  if (ledger.status === "complete") {
    return {
      filter_ledger: summarizeFilterLedger(ledger),
      resumed: true,
      hermes_calls: 0,
      concurrency
    };
  }
  return filterLedgerStore.withRunLock(ledger, async () => {
    let current = await filterLedgerStore.read(
      ledger.profile_id,
      ledger.batch_id,
      ledger.ledger_id,
      batch
    );
    const pendingSlices = slices.filter(
      (slice) => !current.completed_slice_ids.includes(slice.slice_id)
    );
    let nextSliceIndex = 0;
    let hermesCalls = 0;
    let firstError = null;
    let commitTail = Promise.resolve();
    const enqueueCommit = (task) => {
      const run = commitTail.then(task);
      commitTail = run.catch(() => {});
      return run;
    };
    const runWorker = async () => {
      while (nextSliceIndex < pendingSlices.length) {
        const slice = pendingSlices[nextSliceIndex];
        nextSliceIndex += 1;
        const prompt = buildEvidenceFilterPrompt(slice, {
          sourceWindow: batch.source_window,
          analysisTimezone: batch.analysis_timezone ?? null
        });
        process.stderr.write(
          `[profile-preview] 并发语义过滤 offset=${slice.offset}, count=${slice.count}/${batch.evidence.length}, concurrency=${concurrency}\n`
        );
        const startedAt = Date.now();
        try {
          const generation = await runValidatedHermesJson(
            prompt,
            (value) => validateEvidenceFilterDraft(value, slice),
            "INVALID_HERMES_EVIDENCE_FILTER",
            {
              model,
              provider,
              sessionCleanupMode: concurrency > 1 ? "usage_only" : "workspace_diff"
            }
          );
          hermesCalls += generation.attempts;
          await enqueueCommit(async () => {
            const previousUpdatedAt = current.updated_at;
            const next = applyFilterDraftToLedger(
              current,
              generation.value,
              slice,
              batch,
              {
                prompt_chars: Array.from(prompt).length,
                attempts: generation.attempts,
                elapsed_ms: Date.now() - startedAt,
                model,
                provider
              }
            );
            await filterLedgerStore.write(next, batch, {
              expectedUpdatedAt: previousUpdatedAt
            });
            current = next;
          });
        } catch (error) {
          hermesCalls += Number(error.generation_attempts ?? 0);
          firstError ??= error;
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(concurrency, pendingSlices.length) },
        () => runWorker()
      )
    );
    await commitTail;
    if (firstError) throw firstError;
    return {
      filter_ledger: summarizeFilterLedger(current),
      resumed: ledger.completed_slice_ids.length > 0,
      hermes_calls: hermesCalls,
      concurrency
    };
  });
}

async function runFilteredProfilePreview({
  batch,
  sceneCards,
  ledgerId,
  model,
  provider
}) {
  const ledger = ledgerId
    ? await filterLedgerStore.read(
        batch.profile_id,
        batch.batch_id,
        ledgerId,
        batch
      )
    : await filterLedgerStore.findLatestComplete(batch);
  const { request, filtered } = buildFilteredProfilePreviewRequest({
    behaviorEvidenceBatch: batch,
    filterLedger: ledger,
    sceneCards
  });
  const prompt = buildHermesProfilePreviewPrompt(request);
  process.stderr.write(
    `[profile-preview] 过滤后单次画像 retained=${filtered.retained_evidence.length}/${batch.evidence.length}\n`
  );
  const startedAt = Date.now();
  const generation = await runValidatedHermesJson(
    prompt,
    (value) => validateInitialProfileInsightDraft(value, request),
    "INVALID_HERMES_FILTERED_PROFILE_INSIGHT",
    { model, provider }
  );
  const insight = materializeInitialProfileInsight(generation.value, request);
  const preview = resolveInitialProfilePreview({
    request,
    hermesOutput: insight,
    behaviorEvidenceBatch: batch
  });
  preview.analysis_trace.semantic_deduplication = {
    applied: false,
    runtime: null,
    prompt_version: null,
    skip_reason: "phase_e_filtered_single_pass"
  };
  preview.analysis_trace.filtered_profile_run = {
    prompt_chars: Array.from(prompt).length,
    model: model ?? null,
    provider: provider ?? null,
    generation_attempts: generation.attempts,
    elapsed_ms: Date.now() - startedAt,
    writes_formal_profile: false
  };
  const saved = await previewStore.write(preview);
  return {
    path: saved.path,
    preview: summarizeProfilePreview(preview),
    filter_ledger: summarizeFilterLedger(ledger),
    run: structuredClone(preview.analysis_trace.filtered_profile_run)
  };
}

async function runValidatedHermesJson(prompt, validate, errorCode, runOptions = {}) {
  const maxAttempts = runOptions.maxAttempts ?? 2;
  let validationErrors = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const correction = attempt === 1
      ? ""
      : `\n\n上次输出未通过确定性契约：${JSON.stringify(validationErrors.slice(0, 20))}。请重新完整输出修正后的 JSON。`;
    const rawOutput = await runHermes(`${prompt}${correction}`, runOptions);
    let value;
    try {
      value = parseHermesProfilePreviewOutput(rawOutput);
    } catch (error) {
      const normalizedOutput = String(rawOutput ?? "").trim();
      validationErrors = [{
        path: "output",
        code: error.code ?? "INVALID_HERMES_JSON",
        detail: [
          String(error.message ?? error).slice(0, 200),
          `length=${Array.from(normalizedOutput).length}`,
          `starts_with_json=${normalizedOutput.startsWith("{")}`,
          `starts_with_fence=${normalizedOutput.startsWith("```")}`,
          `ends_with_json=${normalizedOutput.endsWith("}")}`,
          `ends_with_fence=${normalizedOutput.endsWith("```")}`
        ].join(";")
      }];
      continue;
    }
    validationErrors = validate(value);
    if (validationErrors.length === 0) return { value, attempts: attempt };
  }
  const firstError = validationErrors[0];
  const detail = firstError?.detail ? `（${firstError.detail}）` : "";
  const error = cliError(
    errorCode,
    `Hermes ${maxAttempts} 次输出均未通过契约：${firstError?.path}/${firstError?.code}${detail}`
  );
  error.validation_errors = validationErrors;
  error.generation_attempts = maxAttempts;
  throw error;
}

async function runHermes(prompt, options = {}) {
  const usageOnlyCleanup = options.sessionCleanupMode === "usage_only";
  const sessionsBefore = usageOnlyCleanup
    ? null
    : await listHermesWorkspaceSessionIds();
  const temporaryDirectory = join(runtimeDirectory, "tmp");
  hermesUsageSequence += 1;
  const usagePath = join(
    temporaryDirectory,
    `hermes-profile-preview-usage.${process.pid}.${Date.now()}.${hermesUsageSequence}.json`
  );
  await mkdir(temporaryDirectory, { recursive: true, mode: 0o700 });
  let output = "";
  let runError = null;
  try {
    try {
      const hermesArgs = [
        "--ignore-rules",
        // 画像生成不调用工具；使用 Hermes 的合法空工具集，避免发送无关工具 Schema。
        // 不使用 --safe-mode，因为它会忽略用户 provider 配置。
        "--toolsets",
        "context_engine",
        ...(options.model ? ["--model", options.model] : []),
        ...(options.provider ? ["--provider", options.provider] : []),
        "--usage-file",
        usagePath,
        "--oneshot",
        prompt
      ];
      output = await runProcess("hermes", hermesArgs, {
        // 全量真实证据包含逐条秒级时间与全部时间分布，允许较长的一次性分析；
        // 这只是进程超时，不参与任何画像语义判断。
        timeoutMs: 600_000,
        stdoutLimit: 1_048_576,
        stderrLimit: 64 * 1024
      });
    } catch (error) {
      runError = error;
    }
    const usage = await readUsage(usagePath);
    let sessionId = usage?.session_id ?? "";
    if (!sessionId && !usageOnlyCleanup) {
      const sessionsAfter = await listHermesWorkspaceSessionIds();
      const newSessionIds = [...sessionsAfter].filter((id) => !sessionsBefore.has(id));
      if (newSessionIds.length === 1) {
        [sessionId] = newSessionIds;
      } else if (newSessionIds.length > 1) {
        throw cliError(
          "HERMES_SESSION_CLEANUP_AMBIGUOUS",
          "本次调用期间出现多条新 Hermes 会话，拒绝猜测删除目标"
        );
      }
    }
    if (sessionId) {
      if (!/^[0-9A-Za-z_-]{1,120}$/.test(sessionId)) {
        throw cliError("INVALID_HERMES_SESSION_ID", "Hermes 返回了非法的本次会话 ID");
      }
      await runProcess("hermes", ["sessions", "delete", "--yes", sessionId], {
        timeoutMs: 30_000,
        stdoutLimit: 64 * 1024,
        stderrLimit: 64 * 1024
      });
    } else if (!runError) {
      throw cliError(
        "HERMES_SESSION_CLEANUP_UNVERIFIED",
        "Hermes 未返回可验证的本次会话 ID，拒绝保留本次预览"
      );
    }
    if (runError) throw runError;
    return output;
  } finally {
    await unlink(usagePath).catch(() => {});
  }
}

async function listHermesWorkspaceSessionIds() {
  const output = await runProcess("hermes", [
    "sessions",
    "list",
    "--source",
    "cli",
    "--workspace",
    "bilibili-curator-agent-next",
    "--limit",
    "50"
  ], {
    timeoutMs: 30_000,
    stdoutLimit: 256 * 1024,
    stderrLimit: 64 * 1024
  });
  const ids = new Set();
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/\s([0-9]{8}_[0-9]{6}_[0-9A-Za-z_-]+)\s*$/);
    if (match) ids.add(match[1]);
  }
  return ids;
}

async function readUsage(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw cliError("INVALID_HERMES_USAGE_REPORT", `Hermes 用量回执不可读：${error.message}`);
  }
}

function runProcess(command, args, options) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: rootDirectory,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      rejectPromise(cliError("PROCESS_TIMEOUT", `${command} 执行超时`));
    }, options.timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (Buffer.byteLength(stdout, "utf8") > options.stdoutLimit) child.kill("SIGTERM");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (Buffer.byteLength(stderr, "utf8") > options.stderrLimit) child.kill("SIGTERM");
    });
    child.on("error", (error) => {
      clearTimeout(timeout);
      rejectPromise(cliError("PROCESS_START_FAILED", error.message));
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      if (code !== 0) {
        rejectPromise(cliError(
          "PROCESS_FAILED",
          `${command} 执行失败（${code}）：${stderr.trim().slice(0, 500)}`
        ));
        return;
      }
      resolvePromise(stdout);
    });
  });
}

function parseArgs(items) {
  const output = {};
  for (let index = 0; index < items.length; index += 2) {
    const key = items[index];
    const value = items[index + 1];
    if (!key?.startsWith("--") || value === undefined || value.startsWith("--")) {
      throw new TypeError(`参数格式无效：${key ?? "<空>"}`);
    }
    output[key.slice(2)] = value;
  }
  return output;
}

function requiredArg(args, key) {
  const value = String(args[key] ?? "").trim();
  if (!value) throw new TypeError(`缺少参数：--${key}`);
  return value;
}

function optionalPositiveIntegerArg(args, key, fallback) {
  if (args[key] === undefined) return fallback;
  const value = Number(args[key]);
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`--${key} 必须是正整数`);
  }
  return value;
}

function optionalBoundedPositiveIntegerArg(args, key, fallback, maximum) {
  const value = optionalPositiveIntegerArg(args, key, fallback);
  if (value > maximum) {
    throw new TypeError(`--${key} 不能大于 ${maximum}`);
  }
  return value;
}

function optionalModelArg(args, key) {
  if (args[key] === undefined) return null;
  const value = String(args[key]).trim();
  if (!/^[A-Za-z0-9._:/-]{1,160}$/.test(value)) {
    throw new TypeError(`--${key} 不是合法模型名`);
  }
  return value;
}

function optionalProviderArg(args, key) {
  if (args[key] === undefined) return null;
  const value = String(args[key]).trim();
  if (!/^[A-Za-z0-9._:/-]{1,160}$/.test(value)) {
    throw new TypeError(`--${key} 不是合法 provider 名`);
  }
  return value;
}

function requiredModelArg(args, key) {
  const value = optionalModelArg(args, key);
  if (!value) throw new TypeError(`缺少参数：--${key}`);
  return value;
}

function requiredProviderArg(args, key) {
  const value = optionalProviderArg(args, key);
  if (!value) throw new TypeError(`缺少参数：--${key}`);
  return value;
}

function optionalBooleanArg(args, key, fallback) {
  if (args[key] === undefined) return fallback;
  if (!["true", "false"].includes(args[key])) {
    throw new TypeError(`--${key} 必须是 true 或 false`);
  }
  return args[key] === "true";
}

function summarizeFilterLedger(ledger) {
  return {
    ledger_id: ledger.ledger_id,
    profile_id: ledger.profile_id,
    batch_id: ledger.batch_id,
    status: ledger.status,
    updated_at: ledger.updated_at,
    prompt_version: ledger.request.prompt_version,
    slice_policy_version: ledger.request.slice_policy_version,
    slice_count: ledger.request.slice_count,
    completed_slice_count: ledger.completed_slice_ids.length,
    evidence_count: ledger.request.evidence_count,
    counts: structuredClone(ledger.counts),
    model: ledger.request.model,
    provider: ledger.request.provider,
    writes_formal_profile: false
  };
}

function cliError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
