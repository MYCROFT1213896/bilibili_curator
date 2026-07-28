#!/usr/bin/env node
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadOpenAIEnv } from "../src/config/openai-env.mjs";
import { buildUserProfileRequest } from "../src/data-collection/llm-prompts.mjs";
import { OpenAIResponsesClient } from "../src/data-collection/llm-client.mjs";
import { CONTENT_TYPES, CREATOR_STYLES, TOPICS, isTaxonomyValue } from "../src/recommendation-core/taxonomy.mjs";
import { ORDINAL_LEVELS } from "../src/recommendation-core/schema.mjs";
import { migrateProfileToV3 } from "../src/user-memory/profile-schema.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const defaultRootDir = resolve(dirname(scriptPath), "..");
const PACE_VALUES = new Set(["relaxed", "steady", "fast"]);

export function parseProfileArgs(argv) {
  const args = { confirmSend: false, follows: null, favorites: null, avoidance: null, output: null, help: false };
  for (const token of argv) {
    if (token === "--confirm-send") args.confirmSend = true;
    else if (token === "--help" || token === "-h") args.help = true;
    else if (token.startsWith("--follows=")) args.follows = requiredValue(token, "--follows=");
    else if (token.startsWith("--favorites=")) args.favorites = requiredValue(token, "--favorites=");
    else if (token.startsWith("--avoidance=")) args.avoidance = requiredValue(token, "--avoidance=");
    else if (token.startsWith("--output=")) args.output = requiredValue(token, "--output=");
    else throw new Error(`不支持的参数：${token}`);
  }
  return args;
}

export async function generateUserProfile(userData, options = {}) {
  const sanitized = sanitizeUserData(userData);
  const avoidance = sanitizeAvoidance(options.avoidance);
  const client = options.client ?? new OpenAIResponsesClient(options.clientOptions);
  let raw;
  let generationStatus = "llm-v1";
  let model = client.model ?? null;
  try {
    const response = await client.generateStructured(buildUserProfileRequest(sanitized));
    raw = response.data;
    model = response.model ?? model;
  } catch (error) {
    generationStatus = "local-fallback-v1";
    raw = buildLocalFallback(sanitized);
    options.logger?.(`画像 LLM 生成失败，已使用本地保守降级：${safeMessage(error)}`);
  }
  const profile = normalizeProfile(raw, avoidance, {
    profileId: options.profileId ?? "profile_real_user",
    generatedAt: toDate(options.now ?? new Date()).toISOString(),
    generationStatus,
    model,
    followsCount: sanitized.followed_ups.length,
    favoritesCount: sanitized.favorited_videos.length
  });
  const errors = validateGeneratedProfile(profile);
  if (errors.length > 0) throw new Error(`生成画像未通过校验：${errors[0].code}/${errors[0].field}`);
  return { profile, generationStatus };
}

export async function runProfileGeneration(options = {}) {
  const rootDir = resolve(options.rootDir ?? defaultRootDir);
  const followsPath = resolve(rootDir, options.follows ?? "data/user-data/follows.json");
  const favoritesPath = resolve(rootDir, options.favorites ?? "data/user-data/favorites.json");
  const outputPath = resolve(rootDir, options.output ?? "data/user-profiles.json");
  const [follows, favorites, avoidance] = await Promise.all([
    readJson(followsPath, "关注数据"),
    readJson(favoritesPath, "收藏数据"),
    options.avoidance ? readJson(resolve(rootDir, options.avoidance), "明确回避项") : Promise.resolve(null)
  ]);
  if (!options.confirmSend && !options.client) {
    throw new Error("尚未授权发送偏好数据；确认数据范围后请添加 --confirm-send");
  }
  const result = await generateUserProfile({ followed_ups: follows, favorited_videos: favorites }, {
    client: options.client,
    clientOptions: options.clientOptions,
    avoidance,
    now: options.now,
    logger: options.logger
  });
  const existing = await readJson(outputPath, "用户画像");
  const v3Profile = migrateProfileToV3(result.profile, { now: options.now });
  const profiles = upsertProfile(existing, v3Profile);
  await atomicWriteJson(outputPath, profiles);
  return { ...result, profile: v3Profile, outputPath, profileCount: profiles.length };
}

export function sanitizeUserData(value) {
  const follows = value?.followed_ups;
  const favorites = value?.favorited_videos;
  if (!Array.isArray(follows) || !Array.isArray(favorites)) throw new TypeError("关注和收藏数据必须都是数组");
  const followedUps = follows.map((item, index) => {
    const name = cleanText(item?.name, 80);
    if (!name) throw new TypeError(`关注数据第 ${index + 1} 项缺少 name`);
    return {
      name,
      video_titles: Array.isArray(item.video_titles) ? item.video_titles.map((title) => cleanText(title, 160)).filter(Boolean).slice(0, 20) : []
    };
  }).slice(0, 2000);
  const favoritedVideos = favorites.map((item, index) => {
    const title = cleanText(item?.title, 160);
    if (!title) throw new TypeError(`收藏数据第 ${index + 1} 项缺少 title`);
    return {
      title,
      up_name: cleanText(item?.up_name, 80),
      category: cleanText(item?.category, 40)
    };
  }).slice(0, 5000);
  if (followedUps.length === 0 && favoritedVideos.length === 0) throw new TypeError("关注和收藏数据不能同时为空");
  return { followed_ups: followedUps, favorited_videos: favoritedVideos };
}

export function validateGeneratedProfile(profile) {
  const errors = [];
  if (profile?.schema_version !== "2.0") errors.push({ code: "invalid_schema", field: "schema_version" });
  if (!profile?.profile_id) errors.push({ code: "missing", field: "profile_id" });
  for (const [field, vocabulary] of [["topics", TOPICS], ["content_types", CONTENT_TYPES], ["creator_styles", CREATOR_STYLES]]) {
    const weights = profile?.interest_weights?.[field];
    if (!weights || typeof weights !== "object" || Array.isArray(weights)) errors.push({ code: "invalid_weights", field });
    else if (Object.entries(weights).some(([name, weight]) => !vocabulary.includes(name) || !Number.isFinite(weight) || weight < 0 || weight > 1)) {
      errors.push({ code: "invalid_weight_value", field });
    }
  }
  const preferences = profile?.consumption_preferences;
  for (const field of ["information_density", "minimum_listenability", "maximum_visual_dependency", "maximum_emotional_intensity"]) {
    if (!ORDINAL_LEVELS.includes(preferences?.[field])) errors.push({ code: "invalid_level", field });
  }
  if (!Array.isArray(preferences?.pace) || preferences.pace.some((pace) => !PACE_VALUES.has(pace))) errors.push({ code: "invalid_pace", field: "pace" });
  if (!profile?.avoidance || !profile?.exploration) errors.push({ code: "missing", field: "avoidance/exploration" });
  return errors;
}

function normalizeProfile(raw, avoidance, metadata) {
  const durationMin = clamp(raw?.duration_minutes?.min, 0, 600, 10);
  const durationMax = clamp(raw?.duration_minutes?.max, 1, 600, 60);
  return {
    schema_version: "2.0",
    profile_id: metadata.profileId,
    name: cleanText(raw?.name, 40) || "真实用户画像",
    description: cleanText(raw?.description, 240) || "基于用户主动提供的 B站关注与收藏生成。",
    interest_weights: {
      topics: weightedArrayToObject(raw?.topics, "topics"),
      content_types: weightedArrayToObject(raw?.content_types, "content_types"),
      creator_styles: weightedArrayToObject(raw?.creator_styles, "creator_styles")
    },
    consumption_preferences: {
      duration_minutes: { min: Math.min(durationMin, durationMax), max: Math.max(durationMin, durationMax) },
      information_density: ordinal(raw?.information_density, "medium"),
      minimum_listenability: ordinal(raw?.minimum_listenability, "medium"),
      maximum_visual_dependency: ordinal(raw?.maximum_visual_dependency, "high"),
      maximum_emotional_intensity: ordinal(raw?.maximum_emotional_intensity, "high"),
      pace: unique((raw?.pace ?? []).filter((pace) => PACE_VALUES.has(pace))).slice(0, 3).length
        ? unique(raw.pace.filter((pace) => PACE_VALUES.has(pace))).slice(0, 3) : ["steady"]
    },
    creator_affinity: {},
    avoidance,
    exploration: {
      novelty_strength: clamp(raw?.novelty_strength, 0, 1, 0.25),
      unfamiliar_creator_bonus: clamp(raw?.unfamiliar_creator_bonus, 0, 1, 0.05)
    },
    reasoning: cleanText(raw?.reasoning, 500),
    generation_metadata: {
      source: metadata.generationStatus,
      model: metadata.model,
      generated_at: metadata.generatedAt,
      follows_count: metadata.followsCount,
      favorites_count: metadata.favoritesCount,
      avoidance_source: "explicit_user_only"
    }
  };
}

function sanitizeAvoidance(value) {
  return {
    topics: taxonomyList(value?.topics, "topics"),
    content_types: taxonomyList(value?.content_types, "content_types"),
    creator_styles: taxonomyList(value?.creator_styles, "creator_styles"),
    blocked_creators: unique((value?.blocked_creators ?? []).map((item) => cleanText(item, 80)).filter(Boolean))
  };
}

function taxonomyList(values, field) {
  if (values === undefined) return [];
  if (!Array.isArray(values)) throw new TypeError(`avoidance.${field} 必须是数组`);
  const cleaned = unique(values.map((item) => cleanText(item, 40)).filter(Boolean));
  const unknown = cleaned.find((item) => !isTaxonomyValue(field, item));
  if (unknown) throw new TypeError(`avoidance.${field} 包含词表外标签：${unknown}`);
  return cleaned;
}

function weightedArrayToObject(values, field) {
  const output = {};
  for (const item of Array.isArray(values) ? values : []) {
    const name = cleanText(item?.name, 40);
    if (!isTaxonomyValue(field, name)) continue;
    output[name] = Math.max(output[name] ?? 0, clamp(item.weight, 0, 1, 0));
  }
  if (Object.keys(output).length === 0) {
    const fallback = { topics: "兴趣探索", content_types: "内容分享", creator_styles: "平实叙述" }[field];
    output[fallback] = 0.5;
  }
  return Object.fromEntries(Object.entries(output).sort((left, right) => right[1] - left[1]));
}

function buildLocalFallback(userData) {
  const text = [
    ...userData.followed_ups.flatMap((item) => [item.name, ...item.video_titles]),
    ...userData.favorited_videos.flatMap((item) => [item.title, item.up_name, item.category])
  ].join(" ");
  const topicRules = [
    ["AI", /\bAI\b|AIGC|大模型|ChatGPT|Agent/i], ["科技", /科技|数码|手机|电脑|芯片/i],
    ["工作流", /工作流|效率|自动化/i], ["影视", /电影|影视|导演|剧集/i], ["财经", /财经|经济|投资|金融/i],
    ["历史", /历史|古代|军事|战争/i], ["人文", /人文|哲学|社会/i], ["美食", /美食|探店|烹饪/i],
    ["音乐", /音乐|爵士|古典|演奏/i], ["游戏", /游戏|电竞/i], ["旅行", /旅行|城市|自驾/i]
  ];
  const topics = topicRules.filter(([, pattern]) => pattern.test(text)).map(([name], index) => ({ name, weight: Math.max(0.55, 0.9 - index * 0.03) }));
  return {
    name: "真实用户画像",
    description: "基于用户主动提供的关注和收藏，通过本地保守规则生成的初始画像。",
    topics: topics.length ? topics : [{ name: "兴趣探索", weight: 0.5 }],
    content_types: [{ name: "深度分析", weight: 0.75 }, { name: "教程", weight: 0.7 }],
    creator_styles: [{ name: "严谨理性", weight: 0.7 }, { name: "平实叙述", weight: 0.6 }],
    duration_minutes: { min: 10, max: 60 },
    information_density: "medium", minimum_listenability: "medium", maximum_visual_dependency: "high",
    maximum_emotional_intensity: "high", pace: ["steady"], novelty_strength: 0.25,
    unfamiliar_creator_bonus: 0.05, reasoning: "LLM 不可用，使用标题和分区关键词做保守降级。"
  };
}

function upsertProfile(existing, profile) {
  if (!Array.isArray(existing)) throw new TypeError("user-profiles.json 必须是数组");
  const next = existing.filter((item) => item?.profile_id !== profile.profile_id);
  next.push(profile);
  return next;
}

async function readJson(path, label) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new Error(`${label}读取失败或不是有效 JSON：${safeMessage(error)}`);
  }
}

async function atomicWriteJson(path, value) {
  const temporaryPath = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await rename(temporaryPath, path);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

function requiredValue(token, prefix) {
  const value = token.slice(prefix.length).trim();
  if (!value) throw new Error(`${prefix.slice(0, -1)} 缺少值`);
  return value;
}

function ordinal(value, fallback) {
  return ORDINAL_LEVELS.includes(value) ? value : fallback;
}

function clamp(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
}

function cleanText(value, maxLength) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, maxLength) : "";
}

function unique(values) {
  return [...new Set(values)];
}

function safeMessage(error) {
  return String(error?.message ?? error).slice(0, 240);
}

function toDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("now 不是有效时间");
  return date;
}

function printHelp() {
  console.log(`生成真实用户画像\n\n用法：\n  npm run generate-profile -- --confirm-send [--avoidance=路径]\n\n隐私提示：\n  --confirm-send 表示你同意把关注名称、收藏标题、UP主和分区发送给配置的大模型 API。\n  不会读取或发送 UID、Cookie、Token、密码和观看历史。`);
}

async function main() {
  const args = parseProfileArgs(process.argv.slice(2));
  if (args.help) return printHelp();
  await loadOpenAIEnv(defaultRootDir);
  console.log("隐私提示：关注名称、收藏标题、UP主和分区将发送给配置的大模型 API；不包含 UID、Cookie、Token、密码或观看历史。");
  const result = await runProfileGeneration(args);
  console.log(`画像已写入 ${result.outputPath}（${result.generationStatus}）。`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(scriptPath)) {
  main().catch((error) => {
    console.error(`画像生成失败：${safeMessage(error)}`);
    process.exitCode = 1;
  });
}
