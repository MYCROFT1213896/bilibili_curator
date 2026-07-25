#!/usr/bin/env node
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BehaviorEvidenceStore,
  DELETE_PROFILE_PREVIEW_CONFIRMATION,
  buildHermesProfilePreviewPrompt,
  buildInitialProfilePreviewRequest,
  HERMES_PROFILE_PREVIEW_CONFIRMATION,
  loadDataAuthorization,
  parseHermesProfilePreviewOutput,
  ProfilePreviewStore,
  resolveInitialProfilePreview,
  summarizeProfilePreview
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
        run: `run --batch-id <id> --confirm ${HERMES_PROFILE_PREVIEW_CONFIRMATION}`,
        inspect: "inspect --profile-id <id> --batch-id <id>",
        "delete-preview": "delete-preview --profile-id <id>",
        delete: `delete --profile-id <id> --confirm ${DELETE_PROFILE_PREVIEW_CONFIRMATION}`
      },
      note: "run 只生成私有影子预览，不写正式画像。"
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
  if (command === "delete") {
    return previewStore.deleteForProfile(requiredArg(args, "profile-id"), {
      confirm: requiredArg(args, "confirm")
    });
  }
  if (command !== "run") throw new TypeError(`未知命令：${command}`);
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
  const { profile, request } = buildInitialProfilePreviewRequest({
    behaviorEvidenceBatch: batch,
    sceneCards
  });
  const rawOutput = await runHermes(buildHermesProfilePreviewPrompt(request));
  const hermesOutput = parseHermesProfilePreviewOutput(rawOutput);
  const preview = resolveInitialProfilePreview({
    profile,
    request,
    hermesOutput,
    behaviorEvidenceBatch: batch
  });
  const saved = await previewStore.write(preview);
  return {
    path: saved.path,
    preview: summarizeProfilePreview(preview)
  };
}

async function runHermes(prompt) {
  const temporaryDirectory = join(runtimeDirectory, "tmp");
  const usagePath = join(
    temporaryDirectory,
    `hermes-profile-preview-usage.${process.pid}.${Date.now()}.json`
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
        timeoutMs: 180_000,
        stdoutLimit: 1_048_576,
        stderrLimit: 64 * 1024
      });
    } catch (error) {
      runError = error;
    }
    const usage = await readUsage(usagePath);
    const sessionId = usage?.session_id ?? "";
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

function cliError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
