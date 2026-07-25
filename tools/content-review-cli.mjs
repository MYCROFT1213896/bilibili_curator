#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import {
  buildContentAnalysisRequest,
  planDeepContentReviews,
  resolveContentAnalysisReview
} from "../src/content-review/index.mjs";

const sceneCards = JSON.parse(
  await readFile(new URL("../data/scene-cards.json", import.meta.url), "utf8")
);

try {
  const { command, options } = parseArguments(process.argv.slice(2));
  if (command === "prepare") {
    const input = await readJson(requiredOption(options, "input-file"));
    writeJson(buildContentAnalysisRequest({
      video: input.video,
      reviewDepth: input.review_depth,
      evidenceSummaries: input.evidence_summaries,
      strictSceneIds: input.strict_scene_ids,
      triggerCodes: input.trigger_codes,
      requestId: input.request_id,
      now: input.now,
      responseDueAt: input.response_due_at,
      resultValidUntil: input.result_valid_until,
      sceneCards
    }));
  } else if (command === "resolve") {
    const request = await readJson(requiredOption(options, "request-file"));
    const videoDocument = await readJson(requiredOption(options, "video-file"));
    const video = videoDocument.video ?? videoDocument;
    const hermesOutput = options.unavailable
      ? null
      : await readJson(requiredOption(options, "output-file"));
    const cacheEntries = options["cache-file"] ? await readJson(options["cache-file"]) : [];
    writeJson(resolveContentAnalysisReview({
      request,
      video,
      hermesOutput,
      cacheEntries,
      now: options.now
    }));
  } else if (command === "plan") {
    const input = await readJson(requiredOption(options, "input-file"));
    writeJson(planDeepContentReviews({
      videos: input.videos,
      sceneCards,
      evidenceByVideo: input.evidence_by_video,
      highValueCandidateIds: input.high_value_candidate_ids,
      minimumQuality: input.minimum_quality,
      maxReviews: input.max_reviews,
      cacheEntries: input.cache_entries,
      now: input.now
    }));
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
    "video-file",
    "output-file",
    "cache-file",
    "unavailable",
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
