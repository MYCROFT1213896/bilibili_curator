#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FORMAL_WRITE_CONFIRMATION,
  ProductionRuntime,
  runProductionDoctor
} from "../src/production-runtime/index.mjs";

const rootDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runtime = new ProductionRuntime({
  rootDirectory,
  dataDirectory: process.env.BILIBILI_CURATOR_DATA_DIR,
  stateDirectory: process.env.BILIBILI_CURATOR_RUNTIME_DIR,
  profilePath: process.env.BILIBILI_CURATOR_PROFILE_PATH,
  scenePath: process.env.BILIBILI_CURATOR_SCENE_PATH,
  poolPath: process.env.BILIBILI_CURATOR_POOL_PATH,
  gatePath: process.env.BILIBILI_CURATOR_GATE_PATH
});

try {
  const output = await main(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify({ ok: true, ...output })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({
    ok: false,
    error: error.message,
    code: error.code ?? "PRODUCTION_RUNTIME_ERROR",
    ...(error.gate_errors ? { gate_errors: error.gate_errors } : {})
  })}\n`);
  process.exitCode = error.exitCode ?? 1;
}

async function main(argv) {
  const [domain = "help", action, ...rawArgs] = argv;
  const args = parseArgs(rawArgs);
  if (domain === "help" || domain === "--help" || domain === "-h") return help();
  if (domain === "doctor") return runProductionDoctor(runtime);
  if (domain === "status") return runtime.status();
  if (domain === "recommend" && action === "start") {
    return runtime.start(await readInput(args));
  }
  if (domain === "recommend" && action === "continue") {
    return runtime.continue(await readInput(args));
  }
  if (domain === "recommend" && action === "inspect") {
    return runtime.inspect(requiredArg(args, "run-id"));
  }
  if (domain === "feedback" && action === "record") {
    return runtime.recordFeedback(await readInput(args));
  }
  if (domain === "profile" && action === "commit") {
    return runtime.commitProfile(requiredArg(args, "run-id"));
  }
  if (domain === "profile" && action === "revert") {
    return runtime.revertProfile(requiredArg(args, "run-id"));
  }
  if (domain === "content" && action === "commit") {
    return runtime.commitContent(requiredArg(args, "run-id"));
  }
  if (domain === "gate" && action === "status") return runtime.gateStatus();
  if (domain === "gate" && action === "configure") {
    return runtime.configureGate(
      await readInput(args),
      requiredArg(args, "confirm")
    );
  }
  if (domain === "cleanup" && ["preview", "execute"].includes(action)) {
    return runtime.cleanup({
      retentionDays: args["retention-days"] === undefined
        ? undefined
        : Number(args["retention-days"]),
      execute: action === "execute",
      confirm: args.confirm
    });
  }
  throw commandError(`不支持的命令：${[domain, action].filter(Boolean).join(" ")}`);
}

function help() {
  return {
    schema_version: "1.0",
    commands: {
      doctor: "curator-runtime doctor",
      status: "curator-runtime status",
      "recommend start": "JSON stdin 或 --input-file：profile_id、scene_id|user_description、mode 等",
      "recommend continue": "JSON stdin 或 --input-file：run_id、action_id、role、output",
      "recommend inspect": "recommend inspect --run-id <run_id>",
      "feedback record": "JSON stdin 或 --input-file：run_id、event_id、action",
      "profile commit": "profile commit --run-id <run_id>",
      "profile revert": "profile revert --run-id <run_id>",
      "content commit": "content commit --run-id <run_id>",
      "gate status": "gate status",
      "gate configure": `JSON stdin 或 --input-file，并传 --confirm ${FORMAL_WRITE_CONFIRMATION}`,
      "cleanup preview": "cleanup preview [--retention-days 30]",
      "cleanup execute": "cleanup execute [--retention-days 30] --confirm DELETE_EXPIRED_RUNS"
    },
    input_limit_bytes: 1_048_576
  };
}

async function readInput(args) {
  const raw = args["input-file"]
    ? await readFile(resolve(args["input-file"]), "utf8")
    : await readStdin();
  if (!raw.trim()) throw new TypeError("该命令需要 JSON 输入");
  if (Buffer.byteLength(raw, "utf8") > 1_048_576) {
    throw commandError("JSON 输入超过 1 MiB 限制", "INPUT_TOO_LARGE");
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw commandError(`输入不是合法 JSON：${error.message}`, "INVALID_JSON");
  }
}

async function readStdin() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (Buffer.byteLength(raw, "utf8") > 1_048_576) {
      throw commandError("JSON 输入超过 1 MiB 限制", "INPUT_TOO_LARGE");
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

function commandError(message, code = "UNKNOWN_COMMAND") {
  const error = new Error(message);
  error.code = code;
  return error;
}
