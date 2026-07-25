#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import {
  applyJointCurationOutcome,
  buildJointCurationRequest,
  buildJointRecallSnapshot,
  createJointCurationRunRecord,
  evaluateJointCurationMetrics,
  resolveJointCuration
} from "../src/joint-curation/index.mjs";
import { buildControlledJointCurationInput } from "./support/joint-curation-controlled-fixture.mjs";

try {
  const { command, options } = parseArguments(process.argv.slice(2));
  if (command === "fixture") {
    writeJson(buildControlledJointCurationInput({ now: options.now }));
  } else if (command === "prepare") {
    const input = await readJson(requiredOption(options, "input-file"));
    writeJson(buildJointCurationRequest(mapInput(input)));
  } else if (command === "resolve") {
    const request = await readJson(requiredOption(options, "request-file"));
    const currentInput = await readJson(requiredOption(options, "input-file"));
    const currentSnapshot = buildJointRecallSnapshot(mapInput(currentInput));
    const hermesOutput = options.unavailable
      ? null
      : await readJson(requiredOption(options, "output-file"));
    const resolution = resolveJointCuration({
      request,
      currentSnapshot,
      hermesOutput,
      now: options.now,
      latencyMs: options["latency-ms"],
      costUsd: options["cost-usd"]
    });
    writeJson({
      ...resolution,
      run_record: createJointCurationRunRecord(resolution)
    });
  } else if (command === "record-outcome") {
    const recordDocument = await readJson(requiredOption(options, "record-file"));
    const event = await readJson(requiredOption(options, "event-file"));
    writeJson(applyJointCurationOutcome(
      recordDocument.run_record ?? recordDocument,
      event
    ));
  } else if (command === "report") {
    const document = await readJson(requiredOption(options, "records-file"));
    writeJson(evaluateJointCurationMetrics(document.records ?? document));
  } else {
    throw new TypeError(`未知命令：${command || "(空)"}`);
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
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

function parseArguments(args) {
  const command = args[0] ?? "";
  const allowed = new Set([
    "input-file",
    "request-file",
    "output-file",
    "record-file",
    "event-file",
    "records-file",
    "unavailable",
    "latency-ms",
    "cost-usd",
    "now"
  ]);
  const options = {};
  for (let index = 1; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith("--")) throw new TypeError(`无法识别参数：${token}`);
    const key = token.slice(2);
    if (!allowed.has(key)) throw new TypeError(`未知选项：--${key}`);
    if (Object.hasOwn(options, key)) throw new TypeError(`重复选项：--${key}`);
    if (key === "unavailable") {
      options[key] = true;
      continue;
    }
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new TypeError(`--${key} 缺少值`);
    options[key] = value;
    index += 1;
  }
  if (options.unavailable && options["output-file"]) {
    throw new TypeError("--unavailable 与 --output-file 不能同时使用");
  }
  return { command, options };
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

function requiredOption(options, key) {
  const value = options[key];
  if (!value) throw new TypeError(`缺少 --${key}`);
  return value;
}

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}
