#!/usr/bin/env node
/**
 * profile-adjudication-cli.mjs
 *
 * 用途：产品负责人对 Hermes 初始画像预览逐条裁决，
 * 并在确认后通过 initializeProfileFromInsight 初始化正式画像。
 *
 * 工作流：
 *   1. review   — 输出待裁决的画像结论（JSON，供 Hermes 或人工填写 verdict）
 *   2. submit   — 提交裁决 JSON，保存 adjudication 记录
 *   3. initialize — 以确认后的预览 + adjudication 初始化正式画像（需要部署闸门）
 *
 * 所有命令只向 stdout 输出一行 JSON；诊断写 stderr。
 */

import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACCEPT_PROFILE_PREVIEW_CONFIRMATION,
  BehaviorEvidenceStore,
  buildAdjudicatedInsight,
  buildAdjudicationReview,
  buildHermesProfileRevisionPrompt,
  buildProfileRevisionRequest,
  canonicalizeAdjudication,
  FORMAL_WRITE_CONFIRMATION,
  ProfilePreviewStore,
  PROFILE_ACCEPTANCE_CONFIRMATION,
  PROFILE_ADJUDICATION_CONFIRMATION,
  summarizeAdjudication,
  REJECT_PROFILE_PREVIEW_CONFIRMATION,
  initializeProfileFromInsight,
  materializeInitialProfileInsight,
  parseHermesProfilePreviewOutput,
  resolveProfileRevision,
  summarizeProfilePreview,
  validateProfileRevisionDraft
} from "../src/data-readiness/index.mjs";
import { loadDeploymentGate } from "../src/production-runtime/deployment-gate.mjs";

const rootDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runtimeDirectory = resolve(
  process.env.BILIBILI_CURATOR_RUNTIME_DIR
    ?? join(rootDirectory, ".runtime/production")
);
const previewStore = new ProfilePreviewStore(join(runtimeDirectory, "profile-previews"));
const evidenceStore = new BehaviorEvidenceStore(join(runtimeDirectory, "evidence"));
const adjudicationDirectory = join(runtimeDirectory, "adjudications");
const HERMES_PROFILE_REVISION_TIMEOUT_MS = 15 * 60_000;

const VALID_VERDICTS = new Set([
  "accurate",
  "partial",
  "wrong-induction",
  "overreach",
  "wrong-number",
  "not-actionable"
]);

try {
  const result = await main(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({
    ok: false,
    code: error.code ?? "ADJUDICATION_ERROR",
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
        review: "review --profile-id <id> --batch-id <id>  # 输出待裁决结论清单",
        submit: `submit --profile-id <id> --batch-id <旧预览批次> [--evidence-batch-id <最新证据批次>] --verdicts-file <path> --confirm ${PROFILE_ADJUDICATION_CONFIRMATION}  # 提交裁决；存在非 accurate 时自动让 Hermes 重写`,
        accept: `accept --profile-id <id> --batch-id <id> --verdicts-file <path> --confirm ${PROFILE_ACCEPTANCE_CONFIRMATION}  # 接受裁决后的预览`,
        inspect: "inspect --profile-id <id> --batch-id <id>  # 查看已保存裁决",
        initialize: [
          `initialize --profile-id <id> --batch-id <id>`,
          `  [--confirm ${FORMAL_WRITE_CONFIRMATION}]`,
          "  # 闸门开启时正式写入（否则只返回影子快照）"
        ].join(" "),
        "reject-preview": `reject-preview --profile-id <id> --batch-id <id> --confirm ${REJECT_PROFILE_PREVIEW_CONFIRMATION}`
      },
      verdicts: [...VALID_VERDICTS],
      note: "画像默认可用；逐条裁决是可选的高级修正。正式写入仍需 initialize 和部署闸门令牌。"
    };
  }

  // ── review：输出待裁决的所有结论 ───────────────────────────────────────────
  if (command === "review") {
    const profileId = requiredArg(args, "profile-id");
    const batchId = requiredArg(args, "batch-id");
    const preview = await previewStore.read(profileId, batchId);
    const review = buildAdjudicationReview(preview);
    const claims = review.claims;
    return {
      profile_id: profileId,
      batch_id: batchId,
      status: preview.status,
      overall_summary: preview?.insight?.overall_summary ?? "",
      uncertainty_notes: preview?.insight?.uncertainty_notes ?? [],
      claims_to_adjudicate: claims,
      verdict_options: [...VALID_VERDICTS],
      instructions: [
        "只需提交想修正的 claim；未提交的结论不会自动视为 accurate。",
        "对选中的 claim 填写 verdict（从 verdict_options 选一个）和 comment。",
        "可额外填写 coverage_check：列出你确认为真的核心兴趣或场景（≤5 条），用于检测画像遗漏。",
        "填写完成后调用 submit 命令提交。"
      ],
      adjudication_template: {
        profile_id: profileId,
        batch_id: batchId,
        adjudicated_at: new Date().toISOString(),
        claim_verdicts: claims.map((c) => ({
          claim_id: c.claim_id,
          dimension: c.dimension,
          label: c.label,
          basis: c.basis,
          verdict: "",  // 填写 verdict_options 之一
          comment: ""   // partial / overreach 等必须说明如何修正或为什么越界
        })),
        coverage_check: {
          known_interests: [],   // 你确认为真的核心兴趣
          known_scenes: [],      // 你确认为真的使用场景
          missing_from_profile: []  // 画像中明显遗漏的内容
        }
      }
    };
  }

  // ── submit：保存裁决记录 ──────────────────────────────────────────────────
  if (command === "submit") {
    const profileId = requiredArg(args, "profile-id");
    const batchId = requiredArg(args, "batch-id");
    const verdictsFile = requiredArg(args, "verdicts-file");
    const adjudication = JSON.parse(await readFile(resolve(verdictsFile), "utf8"));
    if (adjudication.profile_id !== profileId || adjudication.batch_id !== batchId) {
      throw cliError("ADJUDICATION_SCOPE_MISMATCH", "裁决文件的 profile_id / batch_id 与参数不一致");
    }
    if (requiredArg(args, "confirm") !== PROFILE_ADJUDICATION_CONFIRMATION) {
      throw cliError(
        "PROFILE_ADJUDICATION_CONFIRMATION_REQUIRED",
        `提交裁决必须提供确认词 ${PROFILE_ADJUDICATION_CONFIRMATION}`
      );
    }
    const preview = await previewStore.read(profileId, batchId);
    const canonical = canonicalizeAdjudication(adjudication, preview, {
      requireComplete: false,
      requireComments: true
    });
    canonical.submitted_at = new Date().toISOString();
    const adjudicationPath = adjudicationFilePath(profileId, batchId);
    await atomicPrivateJson(adjudicationPath, canonical);
    const summary = summarizeAdjudication(canonical);
    process.stderr.write(
      `[adjudication] 已保存裁决：${JSON.stringify(summary)}\n`
    );
    if (canonical.claim_verdicts.every((item) => item.verdict === "accurate")) {
      return { path: adjudicationPath, summary, revised: false };
    }
    const evidenceBatchId = args["evidence-batch-id"] ?? batchId;
    const batch = await evidenceStore.read(evidenceBatchId);
    if (batch.profile_id !== profileId) {
      throw cliError("PROFILE_REVISION_SCOPE_MISMATCH", "证据包与画像不一致");
    }
    const sceneCards = JSON.parse(
      await readFile(join(rootDirectory, "data/scene-cards.json"), "utf8")
    );
    const request = buildProfileRevisionRequest({
      behaviorEvidenceBatch: batch,
      preview,
      adjudication: canonical,
      sceneCards
    });
    const draft = await runValidatedHermesRevision(request);
    const hermesOutput = materializeInitialProfileInsight(draft, request.base_request);
    const revised = resolveProfileRevision({
      request,
      hermesOutput,
      behaviorEvidenceBatch: batch
    });
    const saved = await previewStore.write(revised);
    return {
      path: adjudicationPath,
      revised_preview_path: saved.path,
      summary,
      revised: true,
      preview: summarizeProfilePreview(revised)
    };
  }

  if (command === "accept") {
    const profileId = requiredArg(args, "profile-id");
    const batchId = requiredArg(args, "batch-id");
    if (requiredArg(args, "confirm") !== PROFILE_ACCEPTANCE_CONFIRMATION) {
      throw cliError(
        "PROFILE_ACCEPTANCE_CONFIRMATION_REQUIRED",
        `接受画像预览必须提供确认词 ${PROFILE_ACCEPTANCE_CONFIRMATION}`
      );
    }
    const preview = await previewStore.read(profileId, batchId);
    const adjudication = JSON.parse(await readFile(
      adjudicationFilePath(profileId, batchId),
      "utf8"
    ));
    const canonical = canonicalizeAdjudication(adjudication, preview, {
      requireComplete: true
    });
    const summary = summarizeAdjudication(canonical);
    if (canonical.claim_verdicts.some((item) => item.verdict !== "accurate")) {
      throw cliError(
        "PROFILE_REVISION_REQUIRED",
        "存在 partial 或被否决结论，必须先经 Hermes 修订，不能由代码删除后直接接受"
      );
    }
    const acceptedInsight = buildAdjudicatedInsight(preview, canonical);
    const result = await previewStore.markProductAccepted(profileId, batchId, {
      confirm: ACCEPT_PROFILE_PREVIEW_CONFIRMATION,
      adjudication: canonical,
      adjudicationSummary: summary,
      acceptedInsight
    });
    return { path: result.path, preview: summarizeProfilePreview(result.preview), summary };
  }

  // ── inspect：查看已保存裁决 ───────────────────────────────────────────────
  if (command === "inspect") {
    const profileId = requiredArg(args, "profile-id");
    const batchId = requiredArg(args, "batch-id");
    const adjudicationPath = adjudicationFilePath(profileId, batchId);
    const adjudication = JSON.parse(await readFile(adjudicationPath, "utf8"));
    return { adjudication, summary: buildAdjudicationSummaryReport(adjudication) };
  }

  // ── initialize：初始化正式画像（需要部署闸门令牌） ────────────────────────
  if (command === "initialize") {
    const profileId = requiredArg(args, "profile-id");
    const batchId = requiredArg(args, "batch-id");
    const preview = await previewStore.read(profileId, batchId);
    const behaviorEvidenceBatch = await evidenceStore.read(batchId);

    // 尝试加载裁决记录（可选）
    let adjudication = null;
    try {
      adjudication = JSON.parse(
        await readFile(adjudicationFilePath(profileId, batchId), "utf8")
      );
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      process.stderr.write("[adjudication] 未找到裁决记录，以无裁决模式初始化\n");
    }

    // 是否开启正式写入；gate 必须来自运行时文件，不能由确认词伪造。
    const confirm = args.confirm ?? "";
    const deploymentGate = (await loadDeploymentGate(
      join(runtimeDirectory, "deployment-gate.json")
    )).gate;

    if (confirm && confirm !== FORMAL_WRITE_CONFIRMATION) {
      throw cliError(
        "WRONG_INITIALIZATION_CONFIRMATION",
        `正式写入确认词不正确，应为 ${FORMAL_WRITE_CONFIRMATION}`
      );
    }

    const result = initializeProfileFromInsight({
      preview,
      adjudication,
      deploymentGate,
      confirm: confirm || undefined,
      behaviorEvidenceBatch
    });

    if (result.validation_errors.length > 0) {
      throw Object.assign(
        cliError("PROFILE_V3_VALIDATION_FAILED", "Profile v3 校验失败"),
        { validation_errors: result.validation_errors }
      );
    }

    const profileToReturn = result.shadow_profile;
    return {
      snapshot: result.snapshot,
      writes_formal_profile: result.writes_formal_profile,
      profile_version: result.snapshot.profile_version,
      initialized_from_batch: batchId,
      adjudication_provided: Boolean(adjudication),
      profile_id: profileId,
      // 只在正式写入时返回完整 profile（Hermes 在本地 runtime 接收）
      ...(result.writes_formal_profile
        ? { profile: profileToReturn }
        : { shadow_profile_available: true })
    };
  }

  // ── reject-preview：判废预览 ──────────────────────────────────────────────
  if (command === "reject-preview") {
    const result = await previewStore.markProductRejected(
      requiredArg(args, "profile-id"),
      requiredArg(args, "batch-id"),
      {
        confirm: requiredArg(args, "confirm"),
        reasons: args.reasons ? args.reasons.split(",") : undefined
      }
    );
    return { path: result.path, preview: summarizeProfilePreview(result.preview) };
  }

  throw new TypeError(`未知命令：${command}`);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function buildClaimsList(dims, aggregateRef) {
  const DIMENSION_LABELS = {
    stable_interests: "稳定兴趣",
    emerging_interests: "近期/临时兴趣",
    content_form_preferences: "内容形式偏好",
    scene_preferences: "分场景偏好",
    exploration_tendencies: "探索倾向",
    creator_observations: "创作者观察"
  };
  const claims = [];
  for (const [dimension, label] of Object.entries(DIMENSION_LABELS)) {
    for (const item of (dims[dimension] ?? [])) {
      const claimLabel = item.label ?? item.scene_id ?? item.creator_name ?? "(无标签)";
      claims.push({
        dimension,
        dimension_label: label,
        label: claimLabel,
        basis: item.basis ?? (dimension === "creator_observations" ? "observed" : "unknown"),
        confidence: item.confidence ?? null,
        explanation: item.explanation ?? item.recommendation ?? "",
        ref_count: (item.supporting_refs ?? []).length
      });
    }
  }
  return claims;
}

function validateAdjudication(adj) {
  const errors = [];
  if (!adj.profile_id || typeof adj.profile_id !== "string") {
    errors.push("profile_id 缺失或格式无效");
  }
  if (!adj.batch_id || typeof adj.batch_id !== "string") {
    errors.push("batch_id 缺失或格式无效");
  }
  if (!Array.isArray(adj.claim_verdicts)) {
    errors.push("claim_verdicts 必须是数组");
  } else {
    for (let index = 0; index < adj.claim_verdicts.length; index += 1) {
      const v = adj.claim_verdicts[index];
      if (!v.label || typeof v.label !== "string") {
        errors.push(`claim_verdicts[${index}].label 缺失`);
      }
      if (v.verdict && !VALID_VERDICTS.has(v.verdict)) {
        errors.push(`claim_verdicts[${index}].verdict "${v.verdict}" 不在允许范围`);
      }
    }
  }
  return errors;
}

function buildAdjudicationSummaryReport(adj) {
  const verdicts = (adj.claim_verdicts ?? []).filter((v) => v.verdict);
  const counts = {};
  for (const verdict of VALID_VERDICTS) counts[verdict] = 0;
  for (const v of verdicts) if (counts[v.verdict] !== undefined) counts[v.verdict] += 1;
  const total = (adj.claim_verdicts ?? []).length;
  const adjudicated = verdicts.length;
  const accuracy = adjudicated > 0
    ? Math.round(
        (counts.accurate + counts.partial * 0.5) / adjudicated * 100
      )
    : null;
  return {
    total_claims: total,
    adjudicated: adjudicated,
    pending: total - adjudicated,
    accurate: counts.accurate,
    partial: counts.partial,
    wrong: counts["wrong-induction"] + counts.overreach + counts["wrong-number"] + counts["not-actionable"],
    estimated_accuracy_pct: accuracy,
    coverage_check_provided: Boolean(
      (adj.coverage_check?.known_interests?.length ?? 0) > 0
        || (adj.coverage_check?.known_scenes?.length ?? 0) > 0
    )
  };
}

function adjudicationFilePath(profileId, batchId) {
  return join(adjudicationDirectory, `${safeId(profileId)}.${safeId(batchId)}.adjudication.json`);
}

async function atomicPrivateJson(path, value) {
  const absolutePath = resolve(path);
  const temporaryPath = `${absolutePath}.${process.pid}.tmp`;
  await mkdir(dirname(absolutePath), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600
    });
    await rename(temporaryPath, absolutePath);
    await chmod(absolutePath, 0o600);
  } catch (error) {
    try { await writeFile(temporaryPath, "").catch(() => {}); } catch (_) {}
    throw error;
  }
  return absolutePath;
}

function safeId(value) {
  const id = String(value ?? "").trim();
  if (!/^[0-9A-Za-z_-]+$/.test(id)) throw new TypeError(`标识符格式无效：${id}`);
  return id;
}

async function runValidatedHermesRevision(request) {
  let validationErrors = [];
  let lastOutputExcerpt = "";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const correction = attempt === 1
      ? ""
      : `\n\n上次输出未通过确定性契约：${JSON.stringify(validationErrors.slice(0, 20))}。请重新完整输出修正后的 JSON。`;
    const rawOutput = await runHermes(
      `${buildHermesProfileRevisionPrompt(request)}${correction}`
    );
    lastOutputExcerpt = String(rawOutput)
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 500);
    if (isHermesProviderFailure(lastOutputExcerpt)) {
      throw cliError(
        "HERMES_PROVIDER_UNAVAILABLE",
        `Hermes 供应商当前不可用：${lastOutputExcerpt}`
      );
    }
    let value;
    try {
      value = parseHermesProfilePreviewOutput(rawOutput);
    } catch (error) {
      validationErrors = [{
        path: "output",
        code: error.code ?? "INVALID_HERMES_JSON"
      }];
      continue;
    }
    validationErrors = validateProfileRevisionDraft(value, request);
    if (validationErrors.length === 0) return value;
  }
  const error = cliError(
    "INVALID_HERMES_PROFILE_REVISION",
    [
      `Hermes 两次输出均未通过修订契约：${validationErrors[0]?.path}/${validationErrors[0]?.code}`,
      lastOutputExcerpt ? `；响应开头：${lastOutputExcerpt}` : "；响应为空"
    ].join("")
  );
  error.validation_errors = validationErrors;
  throw error;
}

function isHermesProviderFailure(value) {
  return /billing|credits exhausted|insufficient[_ ]quota|账户额度不足|HTTP 40[1239]/i.test(
    String(value ?? "")
  );
}

async function runHermes(prompt) {
  const sessionsBefore = await listHermesWorkspaceSessionIds();
  const temporaryDirectory = join(runtimeDirectory, "tmp");
  const usagePath = join(
    temporaryDirectory,
    `hermes-profile-revision-usage.${process.pid}.${Date.now()}.json`
  );
  await mkdir(temporaryDirectory, { recursive: true, mode: 0o700 });
  let output = "";
  let runError = null;
  try {
    try {
      output = await runProcess("hermes", [
        "--ignore-rules",
        "--usage-file",
        usagePath,
        "--oneshot",
        prompt
      ], {
        timeoutMs: HERMES_PROFILE_REVISION_TIMEOUT_MS,
        stdoutLimit: 1_048_576,
        stderrLimit: 64 * 1024
      });
    } catch (error) {
      runError = error;
    }
    const usage = await readUsage(usagePath);
    let sessionId = usage?.session_id ?? "";
    if (!sessionId) {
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
        "Hermes 未返回可验证的本次会话 ID，拒绝保留本次修订"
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
    let settled = false;
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      finish(() => rejectPromise(cliError("PROCESS_TIMEOUT", `${command} 执行超时`)));
    }, options.timeoutMs);
    const finish = (callback) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      callback();
    };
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
      finish(() => rejectPromise(cliError("PROCESS_START_FAILED", error.message)));
    });
    child.on("close", (code) => {
      finish(() => {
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

function cliError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
