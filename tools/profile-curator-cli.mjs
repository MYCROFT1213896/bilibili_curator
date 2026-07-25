#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import {
  buildDeterministicProfileCuratorBaseline,
  buildProfileCuratorRequest,
  evaluateProfileCuratorPatch,
  resolveProfileCuratorReview,
  revertProfileCuratorPatch
} from "../src/profile-curator/index.mjs";

try {
  const { command, options } = parseArguments(process.argv.slice(2));
  if (command === "prepare") {
    const input = await readJson(requiredOption(options, "input-file"));
    writeJson(buildProfileCuratorRequest({
      profile: input.profile,
      evidenceSummaries: input.evidence_summaries,
      behaviorEvidenceBatch: input.behavior_evidence_batch,
      allowedSceneIds: input.allowed_scene_ids,
      allowedCreatorKeys: input.allowed_creator_keys,
      requestId: input.request_id,
      now: input.now,
      responseDueAt: input.response_due_at,
      resultValidUntil: input.result_valid_until
    }));
  } else if (command === "resolve") {
    const request = await readJson(requiredOption(options, "request-file"));
    const profileDocument = await readJson(requiredOption(options, "profile-file"));
    const profile = profileDocument.profile ?? profileDocument;
    const hermesOutput = options.unavailable
      ? null
      : await readJson(requiredOption(options, "output-file"));
    const qualityGate = options["quality-file"]
      ? await readJson(options["quality-file"])
      : {};
    writeJson(resolveProfileCuratorReview({
      request,
      profile,
      hermesOutput,
      qualityGate,
      now: options.now
    }));
  } else if (command === "evaluate") {
    const goldenSet = await readJson(requiredOption(options, "golden-file"));
    const prediction = options.baseline
      ? buildDeterministicProfileCuratorBaseline(goldenSet)
      : await readJson(requiredOption(options, "prediction-file"));
    writeJson(evaluateProfileCuratorPatch(goldenSet, prediction));
  } else if (command === "revert") {
    const profileDocument = await readJson(requiredOption(options, "profile-file"));
    const auditDocument = await readJson(requiredOption(options, "audit-file"));
    writeJson(revertProfileCuratorPatch(
      profileDocument.profile ?? profileDocument,
      auditDocument.audit_entry ?? auditDocument,
      { now: options.now }
    ));
  } else {
    throw new TypeError(`未知命令：${command || "(空)"}`);
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}

function parseArguments(args) {
  const command = args[0] ?? "";
  const allowed = new Set([
    "input-file",
    "request-file",
    "profile-file",
    "output-file",
    "quality-file",
    "golden-file",
    "prediction-file",
    "audit-file",
    "unavailable",
    "baseline",
    "now"
  ]);
  const options = {};
  for (let index = 1; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith("--")) throw new TypeError(`无法识别参数：${token}`);
    const key = token.slice(2);
    if (!allowed.has(key)) throw new TypeError(`未知选项：--${key}`);
    if (Object.hasOwn(options, key)) throw new TypeError(`重复选项：--${key}`);
    if (["unavailable", "baseline"].includes(key)) {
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
  if (options.baseline && options["prediction-file"]) {
    throw new TypeError("--baseline 与 --prediction-file 不能同时使用");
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
