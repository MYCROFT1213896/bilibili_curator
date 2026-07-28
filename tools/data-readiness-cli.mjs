#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BehaviorEvidenceStore,
  FilterLedgerStore,
  buildBehaviorEvidenceBatch,
  configureDataAuthorization,
  createAuthorizationTemplate,
  loadDataAuthorization,
  revokeDataAuthorization,
  validateDataAuthorization
} from "../src/data-readiness/index.mjs";

const rootDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runtimeDirectory = resolve(
  process.env.BILIBILI_CURATOR_RUNTIME_DIR
    ?? join(rootDirectory, ".runtime/production")
);
const authorizationPath = resolve(
  process.env.BILIBILI_CURATOR_DATA_AUTHORIZATION_PATH
    ?? join(runtimeDirectory, "data-authorization.json")
);
const evidenceStore = new BehaviorEvidenceStore(join(runtimeDirectory, "evidence"));
const filterLedgerStore = new FilterLedgerStore(join(runtimeDirectory, "filter-ledgers"));

try {
  const output = await main(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify({ ok: true, ...output })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({
    ok: false,
    error: error.message,
    code: error.code ?? "DATA_READINESS_ERROR",
    ...(error.validation_errors ? { validation_errors: error.validation_errors } : {})
  })}\n`);
  process.exitCode = error.exitCode ?? 1;
}

async function main(argv) {
  const [domain = "help", action, ...rest] = argv;
  const args = parseArgs(rest);
  if (["help", "--help", "-h"].includes(domain)) return help();
  if (domain === "authorization" && action === "template") {
    return { authorization: createAuthorizationTemplate() };
  }
  if (domain === "authorization" && action === "validate") {
    const value = await readInput(args);
    const validationErrors = validateDataAuthorization(value);
    return { valid: validationErrors.length === 0, validation_errors: validationErrors };
  }
  if (domain === "authorization" && action === "status") {
    const loaded = await loadDataAuthorization(authorizationPath);
    return {
      configured: loaded.exists,
      active: loaded.active,
      reason: loaded.reason,
      path: loaded.path,
      receipt: loaded.receipt
    };
  }
  if (domain === "authorization" && action === "configure") {
    return {
      receipt: await configureDataAuthorization(
        authorizationPath,
        await readInput(args),
        { confirm: requiredArg(args, "confirm") }
      )
    };
  }
  if (domain === "authorization" && action === "revoke") {
    return {
      receipt: await revokeDataAuthorization(authorizationPath, {
        confirm: requiredArg(args, "confirm")
      })
    };
  }
  if (domain === "evidence" && action === "prepare") {
    const loaded = await loadDataAuthorization(authorizationPath);
    if (!loaded.active) throw cliError("DATA_AUTHORIZATION_INACTIVE", "没有有效的真实数据授权");
    const hasLocalSourceFiles = Boolean(
      args["watch-history-file"] || args["follows-file"]
    );
    const input = hasLocalSourceFiles
      ? {
          profile_id: requiredArg(args, "profile-id"),
          sources: {
            ...(args["watch-history-file"]
              ? { watch_history: await readJsonFile(args["watch-history-file"], "观看历史") }
              : {}),
            ...(args["follows-file"]
              ? { follows: await readJsonFile(args["follows-file"], "关注列表") }
              : {})
          }
        }
      : await readInput(args);
    const batch = buildBehaviorEvidenceBatch({
      profileId: input.profile_id,
      sources: input.sources,
      authorization: loaded.receipt
    });
    const saved = await evidenceStore.write(batch);
    return {
      path: saved.path,
      batch_id: batch.batch_id,
      profile_id: batch.profile_id,
      summary: {
        input_count: batch.summary.input_count,
        valid_event_count: batch.summary.valid_event_count,
        unique_content_count: batch.summary.population.unique_content_count,
        known_completion_count: batch.summary.population.known_completion_count,
        total_watched_hours: batch.summary.population.total_watched_hours,
        follow_relationship_count: batch.creator_relationships.length,
        source_counts: batch.summary.source_counts
      }
    };
  }
  if (domain === "evidence" && action === "inspect") {
    return { batch: await evidenceStore.read(requiredArg(args, "batch-id")) };
  }
  if (domain === "evidence" && action === "list") {
    return { batches: await evidenceStore.list() };
  }
  if (domain === "evidence" && action === "delete-preview") {
    const profileId = requiredArg(args, "profile-id");
    const [evidence, filterLedgers] = await Promise.all([
      evidenceStore.deletionPreview(profileId),
      filterLedgerStore.deletionPreview(profileId)
    ]);
    return {
      ...evidence,
      related_filter_ledgers: filterLedgers
    };
  }
  if (domain === "evidence" && action === "delete") {
    const profileId = requiredArg(args, "profile-id");
    const confirm = requiredArg(args, "confirm");
    const filterLedgers = await filterLedgerStore.deleteForProfile(profileId, {
      confirm
    });
    const evidence = await evidenceStore.deleteForProfile(profileId, { confirm });
    return { ...evidence, related_filter_ledgers: filterLedgers };
  }
  throw cliError("UNKNOWN_COMMAND", `不支持的命令：${[domain, action].filter(Boolean).join(" ")}`);
}

function help() {
  return {
    schema_version: "1.0",
    commands: {
      "authorization template": "输出待产品负责人填写的数据授权模板",
      "authorization validate": "从 JSON stdin 或 --input-file 校验授权配置，不写入",
      "authorization status": "查看当前授权状态",
      "authorization configure": "写入授权配置，必须带显式确认词",
      "authorization revoke": "撤销授权，必须带显式确认词",
      "evidence prepare": "在有效授权下生成 BehaviorEvidenceBatch；可同时使用 --watch-history-file、--follows-file 与 --profile-id",
      "evidence inspect": "按 --batch-id 查看证据包",
      "evidence list": "列出证据包的去标识摘要",
      "evidence delete-preview": "按 --profile-id 预览将删除的证据包",
      "evidence delete": "按 --profile-id 删除证据包，必须带显式确认词"
    },
    note: "原始输入只在本进程内读取，不复制到项目运行目录。"
  };
}

async function readInput(args) {
  const raw = args["input-file"]
    ? await readFile(resolve(args["input-file"]), "utf8")
    : await readStdin();
  if (!raw.trim()) throw new TypeError("该命令需要 JSON 输入");
  if (Buffer.byteLength(raw, "utf8") > 8 * 1_048_576) {
    throw cliError("INPUT_TOO_LARGE", "JSON 输入超过 8 MiB 限制");
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw cliError("INVALID_JSON", `输入不是合法 JSON：${error.message}`);
  }
}

async function readJsonFile(path, label = "本地来源") {
  const raw = await readFile(resolve(path), "utf8");
  if (Buffer.byteLength(raw, "utf8") > 32 * 1_048_576) {
    throw cliError("INPUT_TOO_LARGE", `${label} JSON 超过 32 MiB 限制`);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw cliError("INVALID_JSON", `${label}文件不是合法 JSON：${error.message}`);
  }
}

async function readStdin() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (Buffer.byteLength(raw, "utf8") > 8 * 1_048_576) {
      throw cliError("INPUT_TOO_LARGE", "JSON 输入超过 8 MiB 限制");
    }
  }
  return raw;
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
