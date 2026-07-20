#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, copyFile, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildIntelligentPool } from "../src/data-collection/content-pool-builder.mjs";
import { loadOpenAIEnv } from "../src/config/openai-env.mjs";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(import.meta.url);
const defaultRootDir = resolve(dirname(scriptPath), "..");

export function parseUpdateArgs(argv) {
  const args = { dryRun: false, noBackup: false, profileId: null, help: false };
  for (const token of argv) {
    if (token === "--dry-run") args.dryRun = true;
    else if (token === "--no-backup") args.noBackup = true;
    else if (token === "--help" || token === "-h") args.help = true;
    else if (token.startsWith("--profile=")) {
      const profileId = token.slice("--profile=".length).trim();
      if (!profileId) throw new Error("--profile 缺少画像 ID");
      args.profileId = profileId;
    } else {
      throw new Error(`不支持的参数：${token}`);
    }
  }
  return args;
}

export async function runUpdate(options = {}) {
  const rootDir = resolve(options.rootDir ?? defaultRootDir);
  const poolPath = resolve(rootDir, "data/content-pool.json");
  const profilePath = resolve(rootDir, "data/user-profiles.json");
  const backupPath = resolve(rootDir, "data/.content-pool.backup.json");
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

  if (options.dryRun) return { ...result, dryRun: true, poolPath, backupPath, warnings: warningMessages };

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
    warning_count: warningMessages.length,
    backup_created: !options.noBackup
  });
  return { ...result, dryRun: false, poolPath, backupPath, warnings: warningMessages };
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
  node scripts/update-content-pool.mjs [--dry-run] [--no-backup] [--profile=profile_id]

参数：
  --dry-run             采集并校验，但不改写文件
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
  console.log(`${prefix}：${result.pool.item_count} 条，热门 ${result.pool.collection_summary.popular_count} 条，警告 ${result.warnings.length} 条。`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(scriptPath)) {
  main().catch((error) => {
    console.error(`内容池更新失败，旧内容池保持不变：${safeMessage(error)}`);
    process.exitCode = 1;
  });
}
