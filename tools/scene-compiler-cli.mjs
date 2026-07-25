#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import {
  buildSceneCompilationRequest,
  resolveSceneCompilation
} from "../src/scene-compiler/index.mjs";

const sceneCardsUrl = new URL("../data/scene-cards.json", import.meta.url);

try {
  const { command, options } = parseArguments(process.argv.slice(2));
  const presetSceneCards = JSON.parse(await readFile(sceneCardsUrl, "utf8"));
  if (command === "prepare") {
    const input = JSON.parse(await readFile(requiredOption(options, "input-file"), "utf8"));
    const request = buildSceneCompilationRequest({
      userDescription: input.user_description,
      profileSummary: input.profile_summary,
      profileId: input.profile_id,
      profileSummaryVersion: input.profile_summary_version,
      fallbackSceneId: input.fallback_scene_id,
      requestId: input.request_id,
      sceneId: input.scene_id,
      now: input.now,
      expiresAt: input.expires_at,
      presetSceneCards
    });
    writeJson(request);
  } else if (command === "resolve") {
    const request = JSON.parse(await readFile(requiredOption(options, "request-file"), "utf8"));
    const hermesOutput = options.unavailable
      ? null
      : JSON.parse(await readFile(requiredOption(options, "output-file"), "utf8"));
    const result = resolveSceneCompilation({ request, hermesOutput, presetSceneCards });
    writeJson(result);
  } else {
    throw new TypeError(`未知命令：${command || "(空)"}`);
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}

function parseArguments(args) {
  const command = args[0] ?? "";
  const options = {};
  for (let index = 1; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith("--")) throw new TypeError(`无法识别参数：${token}`);
    const key = token.slice(2);
    if (!["input-file", "request-file", "output-file", "unavailable"].includes(key)) {
      throw new TypeError(`未知选项：--${key}`);
    }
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

function requiredOption(options, key) {
  const value = options[key];
  if (!value) throw new TypeError(`缺少 --${key}`);
  return value;
}

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}
