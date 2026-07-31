#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createHostFoundation,
  hostError,
  runHostDoctor,
  toPublicHostError
} from "../src/host/index.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stateDirectory = resolve(
  process.env.BILIBILI_CURATOR_HOST_STATE_DIR
    ?? resolve(projectRoot, ".runtime/production/host")
);
const foundation = createHostFoundation(stateDirectory);

try {
  const result = await main(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: toPublicHostError(error) })}\n`);
  process.exitCode = error.exitCode ?? 1;
}

async function main(argv) {
  const [domain = "help", action, ...rawArgs] = argv;
  const args = parseArgs(rawArgs);
  if (["help", "--help", "-h"].includes(domain)) return help();
  if (domain === "doctor" && (action === "run" || action === undefined)) {
    return { doctor: await runHostDoctor(foundation) };
  }
  if (domain === "settings" && action === "inspect") {
    return { settings: await foundation.settings.inspect() };
  }
  if (domain === "settings" && action === "update") {
    return { settings: await foundation.settings.update(await readInput(args)) };
  }
  if (domain === "settings" && action === "delete-preview") {
    return { deletion_preview: await foundation.settings.deletePreview() };
  }
  if (domain === "settings" && action === "delete") {
    return { deletion: await foundation.settings.delete(await readInput(args)) };
  }
  if (["behavior", "profile", "scene", "content", "recommend", "queue", "maintenance"].includes(domain)) {
    throw hostError("HOST_ACTION_NOT_IMPLEMENTED", "该宿主动作不属于 022-A，实现阶段尚未到达");
  }
  throw hostError("HOST_UNKNOWN_COMMAND", "不支持的宿主工具命令");
}

function help() {
  return {
    schema_version: "host-cli-help.v1",
    stage: "022-A",
    commands: {
      "doctor run": "检查状态版本、权限和 022-A 基础能力",
      "settings inspect": "返回去标识化设置摘要",
      "settings update": "从 stdin 或 --input-file 接收版本化显式设置",
      "settings delete-preview": "预览显式设置删除范围",
      "settings delete": "从 stdin 或 --input-file 接收精确删除确认"
    },
    planned_domains: ["behavior", "profile", "scene", "content", "recommend", "queue", "maintenance"],
    input_limit_bytes: 1_048_576
  };
}

async function readInput(args) {
  const raw = args["input-file"]
    ? await readFile(resolve(args["input-file"]), "utf8")
    : await readStdin();
  if (!raw.trim()) throw hostError("HOST_INPUT_REQUIRED", "该命令需要 JSON 输入");
  if (Buffer.byteLength(raw, "utf8") > 1_048_576) {
    throw hostError("HOST_INPUT_TOO_LARGE", "JSON 输入超过 1 MiB 限制");
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw hostError("HOST_INVALID_JSON", "输入不是合法 JSON");
  }
}

async function readStdin() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (Buffer.byteLength(raw, "utf8") > 1_048_576) {
      throw hostError("HOST_INPUT_TOO_LARGE", "JSON 输入超过 1 MiB 限制");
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
      throw hostError("HOST_ARGUMENTS_INVALID", "宿主工具参数格式无效");
    }
    output[key.slice(2)] = value;
  }
  return output;
}
