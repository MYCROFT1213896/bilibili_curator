#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadOpenAIEnv } from "../src/config/openai-env.mjs";
import { buildProfileFromSources } from "../src/user-memory/profile-builder.mjs";
import {
  buildProfileChangeReport, readProfiles, snapshotProfiles, upsertProfile, writePrivateJson, writeProfileChangeReport
} from "../src/user-memory/profile-store.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const rootDir = resolve(dirname(scriptPath), "..");

async function main() {
  const args = parseWeeklyProfileArgs(process.argv.slice(2));
  if (args.help) return printHelp();
  if (!args.confirmSend) throw new Error("读取观看历史并可能发送公开偏好字段前，请检查数据范围并添加 --confirm-send");
  await loadOpenAIEnv(rootDir);

  const profilePath = resolve(rootDir, args.output ?? "data/user-profiles.json");
  const historyDir = resolve(rootDir, args.snapshotDir ?? "data/user-profiles-history");
  const cachePath = resolve(rootDir, args.cache ?? "data/.profile-tag-cache.json");
  const [profiles, watchHistory, follows, favorites, cache] = await Promise.all([
    readProfiles(profilePath),
    readOptionalJson(resolve(rootDir, args.history ?? "data/user-data/watch-history.json"), []),
    readOptionalJson(resolve(rootDir, args.follows ?? "data/user-data/follows.json"), []),
    readOptionalJson(resolve(rootDir, args.favorites ?? "data/user-data/favorites.json"), []),
    readOptionalJson(cachePath, {})
  ]);
  const profileId = args.profile ?? "profile_real_user";
  const existingProfile = profiles.find((profile) => profile?.profile_id === profileId) ?? null;
  await snapshotProfiles(profiles, { historyDir, now: args.now });
  const built = await buildProfileFromSources({ watchHistory, follows, favorites }, {
    profileId, existingProfile, now: args.now, useLlm: !args.localOnly, cache,
    logger: (message) => console.warn(`警告：${message}`)
  });
  const saved = await upsertProfile(profilePath, built.profile, {
    profiles, now: args.now, force: args.force, maximumChange: 0.5
  });
  const report = buildProfileChangeReport(profiles, saved.profiles, { now: args.now });
  let reportPath = "未写入";
  try {
    reportPath = await writeProfileChangeReport(report, { historyDir, now: args.now });
  } catch (error) {
    console.warn(`警告：画像已更新，但变化报告写入失败（${error.message}）。`);
  }
  try {
    await writePrivateJson(cachePath, built.cache);
  } catch (error) {
    console.warn(`警告：画像已更新，但标签缓存写入失败，下次会重新分类（${error.message}）。`);
  }
  console.log(`画像刷新成功：${built.report.watchHistory.parsed} 条观看历史，${built.report.llmCalls} 次模型调用，成本约 $${built.report.costUsd.toFixed(4)}。`);
  console.log(`变化报告：${reportPath}`);
}

export function parseWeeklyProfileArgs(argv) {
  const args = { confirmSend: false, force: false, localOnly: false, help: false };
  for (const token of argv) {
    if (token === "--confirm-send") args.confirmSend = true;
    else if (token === "--force") args.force = true;
    else if (token === "--local-only") args.localOnly = true;
    else if (token === "--help" || token === "-h") args.help = true;
    else if (token.startsWith("--history=")) args.history = requiredValue(token, "--history=");
    else if (token.startsWith("--follows=")) args.follows = requiredValue(token, "--follows=");
    else if (token.startsWith("--favorites=")) args.favorites = requiredValue(token, "--favorites=");
    else if (token.startsWith("--output=")) args.output = requiredValue(token, "--output=");
    else if (token.startsWith("--snapshot-dir=")) args.snapshotDir = requiredValue(token, "--snapshot-dir=");
    else if (token.startsWith("--profile=")) args.profile = requiredValue(token, "--profile=");
    else if (token.startsWith("--cache=")) args.cache = requiredValue(token, "--cache=");
    else if (token.startsWith("--now=")) args.now = requiredValue(token, "--now=");
    else throw new Error(`不支持的参数：${token}`);
  }
  return args;
}

async function readOptionalJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

function requiredValue(token, prefix) {
  const value = token.slice(prefix.length).trim();
  if (!value) throw new Error(`${prefix.slice(0, -1)} 缺少值`);
  return value;
}

function printHelp() {
  console.log(`每周用户画像刷新

用法：
  npm run refresh-profile -- --confirm-send
  npm run refresh-profile -- --confirm-send --local-only --history=<路径>

刷新前会写周快照；任何解析、模型、断崖检测或写入失败都会保留旧画像。
建议由本机调度器安排在每周日 Mac 开机时运行；错过执行时可手动补跑。`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(scriptPath)) {
  main().catch((error) => {
    console.error(`画像刷新失败，旧画像保持不变：${error.message}`);
    process.exitCode = 1;
  });
}
