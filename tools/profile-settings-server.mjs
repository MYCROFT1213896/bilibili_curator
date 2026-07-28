#!/usr/bin/env node

import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import {
  mkdtemp,
  readFile,
  rm,
  writeFile
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildAdjudicationReview,
  ProfilePreviewStore,
  ProfileSettingsStore,
  PROFILE_ADJUDICATION_CONFIRMATION,
  summarizeProfilePreview
} from "../src/data-readiness/index.mjs";

const rootDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export async function createProfileSettingsServer(options = {}) {
  const profileId = safeIdentifier(options.profileId ?? "profile_real_user");
  const runtimeDirectory = resolve(
    options.runtimeDirectory ?? join(rootDirectory, ".runtime/production")
  );
  const previewStore = options.previewStore
    ?? new ProfilePreviewStore(join(runtimeDirectory, "profile-previews"));
  const settingsStore = options.settingsStore
    ?? new ProfileSettingsStore(join(runtimeDirectory, "profile-settings"));
  const token = options.token ?? randomBytes(24).toString("hex");
  const html = await readFile(
    options.htmlPath ?? join(rootDirectory, "profile-settings.html"),
    "utf8"
  );
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/" && request.method === "GET") {
        if (url.searchParams.get("token") !== token) {
          return sendJson(response, 403, { ok: false, code: "INVALID_SESSION_TOKEN" });
        }
        return sendHtml(response, html);
      }
      if (!isAuthorizedRequest(request, url, token)) {
        return sendJson(response, 403, { ok: false, code: "INVALID_SESSION_TOKEN" });
      }
      if (url.pathname === "/api/state" && request.method === "GET") {
        const preview = await previewStore.readLatestUsable(profileId);
        const settings = await settingsStore.read(profileId);
        return sendJson(response, 200, {
          ok: true,
          profile_id: profileId,
          preview: preview ? summarizeProfilePreview(preview) : null,
          review: preview ? buildAdjudicationReview(preview) : null,
          settings,
          privacy_notice: "画像分析会把观看发生时间精确到秒发送给 Hermes，用于区分短期连续播放与长期分散兴趣。时间证据保留 30 天；不会发送 Cookie、UID、私信或原始访问链接。"
        });
      }
      if (url.pathname === "/api/preferences" && request.method === "POST") {
        const body = await readJsonBody(request);
        const settings = await settingsStore.writeManualPreferences(
          profileId,
          body.manual_preferences
        );
        return sendJson(response, 200, { ok: true, settings });
      }
      if (url.pathname === "/api/adjudication" && request.method === "POST") {
        const preview = await previewStore.readLatestUsable(profileId);
        if (!preview) {
          return sendJson(response, 409, { ok: false, code: "READY_PROFILE_NOT_FOUND" });
        }
        const body = await readJsonBody(request);
        const verdicts = Array.isArray(body.claim_verdicts)
          ? body.claim_verdicts.filter((item) => item?.verdict)
          : [];
        if (verdicts.length === 0) {
          return sendJson(response, 400, { ok: false, code: "NO_SELECTED_CORRECTIONS" });
        }
        const adjudication = {
          schema_version: "1.0",
          profile_id: profileId,
          batch_id: preview.batch_id,
          adjudicated_at: new Date().toISOString(),
          claim_verdicts: verdicts,
          coverage_check: {
            known_interests: normalizeLines(body.coverage_check?.known_interests),
            known_scenes: normalizeLines(body.coverage_check?.known_scenes),
            missing_from_profile: normalizeLines(body.coverage_check?.missing_from_profile)
          }
        };
        const result = await submitAdjudication(adjudication, {
          runtimeDirectory,
          evidenceBatchId: body.evidence_batch_id
        });
        return sendJson(response, result.ok ? 200 : 502, result);
      }
      return sendJson(response, 404, { ok: false, code: "NOT_FOUND" });
    } catch (error) {
      return sendJson(response, 500, {
        ok: false,
        code: error.code ?? "PROFILE_SETTINGS_ERROR",
        error: String(error.message ?? error).slice(0, 500)
      });
    }
  });
  await new Promise((accept, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", accept);
  });
  const address = server.address();
  return {
    server,
    token,
    profileId,
    url: `http://127.0.0.1:${address.port}/?token=${token}`
  };
}

async function submitAdjudication(adjudication, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "bilibili-profile-settings-"));
  const path = join(directory, "adjudication.json");
  await writeFile(path, `${JSON.stringify(adjudication, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600
  });
  try {
    const args = [
      join(rootDirectory, "tools/profile-adjudication-cli.mjs"),
      "submit",
      "--profile-id", adjudication.profile_id,
      "--batch-id", adjudication.batch_id,
      "--verdicts-file", path,
      "--confirm", PROFILE_ADJUDICATION_CONFIRMATION
    ];
    if (options.evidenceBatchId) {
      args.push("--evidence-batch-id", safeIdentifier(options.evidenceBatchId));
    }
    const result = await runNode(args, {
      ...process.env,
      BILIBILI_CURATOR_RUNTIME_DIR: options.runtimeDirectory
    });
    try {
      return JSON.parse(result.stdout.trim());
    } catch {
      return {
        ok: false,
        code: "INVALID_ADJUDICATION_RESPONSE",
        error: result.stdout.trim().slice(0, 500)
      };
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function runNode(args, env) {
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: rootDirectory,
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", () => accept({ stdout, stderr }));
  });
}

async function readJsonBody(request) {
  let raw = "";
  request.setEncoding("utf8");
  for await (const chunk of request) {
    raw += chunk;
    if (Buffer.byteLength(raw, "utf8") > 1_048_576) {
      const error = new Error("请求体超过 1 MiB");
      error.code = "INPUT_TOO_LARGE";
      throw error;
    }
  }
  try {
    return JSON.parse(raw || "{}");
  } catch {
    const error = new Error("请求体不是合法 JSON");
    error.code = "INVALID_JSON";
    throw error;
  }
}

function isAuthorizedRequest(request, url, token) {
  const supplied = request.headers["x-profile-settings-token"]
    ?? url.searchParams.get("token");
  const origin = request.headers.origin;
  return supplied === token
    && (!origin || /^http:\/\/127\.0\.0\.1:\d+$/.test(origin));
}

function normalizeLines(value) {
  const values = Array.isArray(value) ? value : String(value ?? "").split("\n");
  return [...new Set(values.map((item) => String(item).trim().slice(0, 200)).filter(Boolean))];
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'"
  });
  response.end(`${JSON.stringify(value)}\n`);
}

function sendHtml(response, html) {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  });
  response.end(html);
}

function safeIdentifier(value) {
  const text = String(value ?? "").trim();
  if (!/^[0-9A-Za-z_-]{1,120}$/.test(text)) {
    const error = new Error("标识符格式无效");
    error.code = "INVALID_IDENTIFIER";
    throw error;
  }
  return text;
}

function parseArgs(argv) {
  const output = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || value === undefined) {
      throw new TypeError(`参数格式无效：${key ?? "<空>"}`);
    }
    output[key.slice(2)] = value;
  }
  return output;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const args = parseArgs(process.argv.slice(2));
  const running = await createProfileSettingsServer({
    profileId: args["profile-id"] ?? "profile_real_user",
    port: args.port === undefined ? 0 : Number(args.port)
  });
  process.stdout.write(`${JSON.stringify({
    ok: true,
    profile_id: running.profileId,
    url: running.url,
    note: "仅监听 127.0.0.1；按 Ctrl+C 关闭。"
  })}\n`);
  const close = () => running.server.close(() => process.exit(0));
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}
