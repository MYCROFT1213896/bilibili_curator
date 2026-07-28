#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, chmod, copyFile, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildIntelligentPool } from "../src/data-collection/content-pool-builder.mjs";
import { loadOpenAIEnv } from "../src/config/openai-env.mjs";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(import.meta.url);
const defaultRootDir = resolve(dirname(scriptPath), "..");

export function parseUpdateArgs(argv) {
  const args = { dryRun: false, noBackup: false, profileId: null, shadowOutput: null, help: false };
  for (const token of argv) {
    if (token === "--dry-run") args.dryRun = true;
    else if (token === "--no-backup") args.noBackup = true;
    else if (token === "--help" || token === "-h") args.help = true;
    else if (token.startsWith("--profile=")) {
      const profileId = token.slice("--profile=".length).trim();
      if (!profileId) throw new Error("--profile 缺少画像 ID");
      args.profileId = profileId;
    } else if (token.startsWith("--shadow-output=")) {
      const output = token.slice("--shadow-output=".length).trim();
      if (!output) throw new Error("--shadow-output 缺少路径");
      args.shadowOutput = output;
    } else {
      throw new Error(`不支持的参数：${token}`);
    }
  }
  if (args.shadowOutput && !args.dryRun) throw new Error("--shadow-output 只能与 --dry-run 一起使用");
  return args;
}

export async function runUpdate(options = {}) {
  const rootDir = resolve(options.rootDir ?? defaultRootDir);
  const poolPath = resolve(rootDir, "data/content-pool.json");
  const profilePath = resolve(rootDir, "data/user-profiles.json");
  const backupPath = resolve(rootDir, "data/.content-pool.backup.json");
  const shadowPath = options.shadowOutput ? validateShadowPath(rootDir, options.shadowOutput) : null;
  const now = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now());
  if (Number.isNaN(now.getTime())) throw new TypeError("now 不是有效时间");

  const [profiles, sceneCards, oldPoolText] = await Promise.all([
    readJson(profilePath, "用户画像"),
    readJson(resolve(rootDir, "data/scene-cards.json"), "场景卡"),
    readFile(poolPath, "utf8")
  ]);
  const oldPool = parseJson(oldPoolText, "旧内容池");
  const selectedProfiles = selectProfiles(profiles, options.profileId ?? null);
  const warningMessages = [];
  let result;
  try {
    result = await buildIntelligentPool(selectedProfiles, {
      client: options.client,
      oldPool,
      sceneCards,
      now,
      logger: (message) => warningMessages.push(message),
      ...funnelOptionsFromEnv(options.env ?? process.env),
      ...(options.builderOptions ?? {})
    });
  } catch (error) {
    if (!options.dryRun) await appendUpdateLog(rootDir, now, {
      status: "failed_preserved_old_pool",
      error: safeMessage(error),
      item_count: oldPool?.items?.length ?? 0
    });
    throw error;
  }

  if (options.dryRun) {
    if (shadowPath) {
      await mkdir(dirname(shadowPath), { recursive: true, mode: 0o700 });
      await atomicWriteJson(shadowPath, result.pool);
      await chmod(shadowPath, 0o600);
    }
    return {
      ...result,
      dryRun: true,
      poolPath,
      backupPath,
      shadowPath,
      warnings: warningMessages
    };
  }

  await mkdir(dirname(poolPath), { recursive: true });
  if (!options.noBackup) await copyFile(poolPath, backupPath);
  await atomicWriteJson(poolPath, result.pool);
  try {
    if (options.runTests !== false) await runRegressionTests(rootDir, options.testRunner);
  } catch (error) {
    await atomicWriteText(poolPath, oldPoolText);
    await appendUpdateLog(rootDir, now, {
      status: "regression_failed_rolled_back",
      error: safeMessage(error),
      restored_item_count: oldPool?.items?.length ?? 0
    });
    throw new Error(`回归测试失败，已恢复旧内容池：${safeMessage(error)}`, { cause: error });
  }

  await appendUpdateLog(rootDir, now, {
    status: "success",
    item_count: result.pool.item_count,
    popular_count: result.pool.collection_summary.popular_count,
    profile_ids: result.pool.collection_summary.profile_ids,
    tagging_quality: summarizeTaggingQuality(result.pool.collection_summary.tagging_quality),
    funnel_stats: result.pool.collection_summary.funnel_stats,
    warning_count: warningMessages.length,
    backup_created: !options.noBackup
  });
  return { ...result, dryRun: false, poolPath, backupPath, warnings: warningMessages };
}

export function funnelOptionsFromEnv(env = {}) {
  return {
    enableFunnelFilter: parseBooleanEnv(env.ENABLE_FUNNEL_FILTER, true, "ENABLE_FUNNEL_FILTER"),
    funnelLayer1MinOutput: parseIntegerEnv(env.FUNNEL_LAYER1_MIN_OUTPUT, 100, "FUNNEL_LAYER1_MIN_OUTPUT"),
    funnelSceneFitThreshold: parseNumberEnv(env.FUNNEL_LAYER3_SCENE_FIT_THRESHOLD, 0.4, "FUNNEL_LAYER3_SCENE_FIT_THRESHOLD"),
    funnelMinCandidatesPerScene: parseIntegerEnv(env.FUNNEL_MIN_CANDIDATES_PER_SCENE, 6, "FUNNEL_MIN_CANDIDATES_PER_SCENE")
  };
}

function parseBooleanEnv(value, fallback, name) {
  if (value === undefined || value === "") return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${name} 必须是 true 或 false`);
}

function parseIntegerEnv(value, fallback, name) {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`${name} 必须是非负整数`);
  return parsed;
}

function parseNumberEnv(value, fallback, name) {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) throw new Error(`${name} 必须在 0 到 1 之间`);
  return parsed;
}

export async function appendUpdateLog(rootDir, now, entry) {
  const logDir = resolve(rootDir, "logs/pool-updates");
  const logPath = resolve(logDir, `${now.toISOString().slice(0, 10)}.log`);
  await mkdir(logDir, { recursive: true });
  if (existsSync(logPath) && (await stat(logPath)).size > 900_000) {
    await rename(logPath, `${logPath}.1`).catch(async () => unlink(logPath));
  }
  const record = { timestamp: now.toISOString(), ...entry };
  await appendFile(logPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  return logPath;
}

async function runRegressionTests(rootDir, testRunner) {
  if (typeof testRunner === "function") return testRunner(rootDir);
  await execFileAsync(process.platform === "win32" ? "npm.cmd" : "npm", ["test"], {
    cwd: rootDir,
    env: regressionTestEnvironment(process.env),
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 10 * 1024 * 1024
  });
}

export function regressionTestEnvironment(sourceEnv) {
  const env = { ...sourceEnv };
  for (const key of ["OPENAI_API_KEY", "OPENAI_MODEL", "OPENAI_BASE_URL"]) delete env[key];
  return env;
}

function selectProfiles(profiles, profileId) {
  if (!Array.isArray(profiles) || profiles.length === 0) throw new Error("用户画像为空");
  if (!profileId) return profiles;
  const profile = profiles.find((item) => item.profile_id === profileId);
  if (!profile) throw new Error(`找不到用户画像：${profileId}`);
  return [profile];
}

async function atomicWriteJson(path, value) {
  return atomicWriteText(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function atomicWriteText(path, text) {
  const temporaryPath = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporaryPath, text, "utf8");
    await rename(temporaryPath, path);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

async function readJson(path, label) {
  return parseJson(await readFile(path, "utf8"), label);
}

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${label}不是有效 JSON：${error.message}`);
  }
}

function safeMessage(error) {
  return String(error?.message ?? error).slice(0, 500);
}

function summarizeTaggingQuality(report = {}) {
  return {
    status: report.status ?? "unknown",
    model: report.model ?? null,
    llm_success_count: report.llm_success_count ?? 0,
    cache_hit_rate: report.cache_hit_rate ?? 0,
    fallback_rule_v1_count: report.fallback_rule_v1_count ?? 0,
    estimated_cost_usd: report.estimated_cost_usd ?? 0
  };
}

function printHelp() {
  console.log(`更新真实 B站内容池

用法：
  node scripts/update-content-pool.mjs [--dry-run] [--shadow-output=.runtime/...json] [--no-backup] [--profile=profile_id]

参数：
  --dry-run             采集并校验，但不改写文件
  --shadow-output=路径   仅 dry-run：把结果写到 .runtime/ 下的私有影子文件
  --no-backup           成功更新时不保留 data/.content-pool.backup.json
  --profile=profile_id  只按指定用户画像规划分区
  --help                显示帮助`);
}

async function main() {
  const args = parseUpdateArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  await loadOpenAIEnv(defaultRootDir);
  const result = await runUpdate(args);
  const prefix = result.dryRun ? "Dry-run 完成" : "内容池更新完成";
  const shadow = result.shadowPath ? `，影子池 ${result.shadowPath}` : "";
  console.log(`${prefix}：${result.pool.item_count} 条，热门 ${result.pool.collection_summary.popular_count} 条，警告 ${result.warnings.length} 条${shadow}。`);
}

function validateShadowPath(rootDir, value) {
  const runtimeRoot = resolve(rootDir, ".runtime");
  const path = resolve(rootDir, value);
  const location = relative(runtimeRoot, path);
  if (!location || location.startsWith("..") || resolve(runtimeRoot, location) !== path) {
    throw new Error("--shadow-output 必须位于项目 .runtime/ 目录内");
  }
  return path;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(scriptPath)) {
  main().catch((error) => {
    console.error(`内容池更新失败，旧内容池保持不变：${safeMessage(error)}`);
    process.exitCode = 1;
  });
}
