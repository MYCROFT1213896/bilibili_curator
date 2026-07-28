#!/usr/bin/env node
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyFeedback,
  createEmptyFeedbackState,
  normalizeContentPool,
  normalizeFeedbackState,
  recordRecommendation,
  recommendForScene
} from "../src/recommendation-core/recommender.mjs";
import { applyFeedbackToProfile } from "../src/user-memory/feedback-applier.mjs";
import { updateProfile } from "../src/user-memory/profile-store.mjs";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stateDir = resolve(process.env.BILIBILI_CURATOR_STATE_DIR ?? resolve(rootDir, "data"));
const feedbackActions = new Set(["like", "dislike", "skip", "not_fit_scene", "later", "played"]);
const sceneAliases = new Map([
  ["commute", "scene_commute"],
  ["sleep", "scene_sleep"],
  ["focus", "scene_focus"],
  ["radio", "scene_radio_talk"]
]);
const profileAliases = new Map([
  ["tech", "profile_tech_analyst"],
  ["calm", "profile_calm_listener"],
  ["visual", "profile_visual_entertainment"]
]);

try {
  await main();
} catch (error) {
  console.error(`错误：${error.message}`);
  process.exitCode = 1;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const profilePath = resolve(process.env.BILIBILI_CURATOR_PROFILE_PATH ?? resolve(rootDir, "data/user-profiles.json"));
  const [sceneCards, contentPool, userProfiles] = await Promise.all([
    readJson(resolve(rootDir, "data/scene-cards.json"), "Scene Card"),
    readJson(resolve(rootDir, "data/content-pool.json"), "内容池"),
    readJson(profilePath, "用户画像")
  ]);
  const sceneId = resolveId(args.scene ?? "commute", sceneAliases);
  const profileId = resolveId(args.profile ?? "tech", profileAliases);
  const eligibilityMode = args.eligibilityMode ?? process.env.BILIBILI_CURATOR_ELIGIBILITY_MODE;
  const scene = sceneCards.find((item) => item.scene_id === sceneId);
  let userProfile = userProfiles.find((item) => item.profile_id === profileId);
  if (!scene) throw new Error(`找不到场景：${args.scene ?? sceneId}。可用值见 --help。`);
  if (!userProfile) throw new Error(`找不到用户画像：${args.profile ?? profileId}。可用值见 --help。`);

  const statePath = resolve(stateDir, `.feedback-state.${profileId}.json`);
  let feedbackState = await loadState(profileId, statePath);
  if (shouldPersistProfileFeedback() && hasProfileMemory(feedbackState, userProfile)) {
    try {
      const reconciled = await updateProfile(profilePath, profileId, (current) => applyFeedbackToProfile(current, feedbackState).profile);
      userProfile = reconciled.profile;
    } catch (error) {
      console.warn(`警告：已有反馈尚未同步到画像，本次仍使用旧画像（${error.message}）。`);
    }
  }
  if (args.reset) {
    feedbackState = createEmptyFeedbackState(profileId);
    const saved = await saveState(statePath, feedbackState);
    if (!saved) throw new Error("反馈状态重置后无法保存，请检查状态目录权限。");
    if (shouldPersistProfileFeedback() && userProfile.schema_version === "3.0") {
      try {
        const updated = await updateProfile(profilePath, profileId, (current) => applyFeedbackToProfile(current, feedbackState).profile);
        userProfile = updated.profile;
      } catch (error) {
        console.warn(`警告：反馈状态已重置，但画像增量尚未撤销（${error.message}）。`);
      }
    }
    console.log(`已重置用户「${userProfile.name}」的反馈状态。`);
    return;
  }

  if (args.feedback) {
    const feedbackVideo = findFeedbackTarget(feedbackState, sceneId, sceneCards, contentPool, userProfile, eligibilityMode);
    if (!feedbackVideo) throw new Error(`场景「${scene.name}」没有可反馈的视频。`);
    feedbackState = applyFeedback(feedbackState, {
      profileId,
      sceneId,
      video: feedbackVideo,
      action: args.feedback
    });
    const saved = await saveState(statePath, feedbackState);
    if (saved && shouldPersistProfileFeedback()) {
      try {
        const updated = await updateProfile(profilePath, profileId, (current) => applyFeedbackToProfile(current, feedbackState).profile);
        userProfile = updated.profile;
      } catch (error) {
        console.warn(`警告：反馈已记录，但画像微调写入失败，将在下次重试（${error.message}）。`);
      }
    }
    console.log(`${saved ? "已记录" : "仅本次生效，未能保存"}反馈：${args.feedback} → ${feedbackVideo.title}`);
  }

  const result = recommendForScene(sceneCards, contentPool, sceneId, userProfile, feedbackState, {
    ...(eligibilityMode ? { eligibilityMode } : {})
  });
  if (!result.top) throw new Error(`场景「${result.scene.name}」暂无可推荐视频。`);

  feedbackState = recordRecommendation(feedbackState, {
    profileId,
    sceneId,
    video: result.top.video
  });
  await saveState(statePath, feedbackState);
  printRecommendation(result, userProfile, profileId, sceneId);
}

function shouldPersistProfileFeedback() {
  return !process.env.BILIBILI_CURATOR_STATE_DIR || Boolean(process.env.BILIBILI_CURATOR_PROFILE_PATH);
}

function hasProfileMemory(feedbackState, userProfile) {
  return Object.values(feedbackState?.videos ?? {}).some((record) =>
    Boolean(record?.content_feedback) || Object.keys(record?.scene_feedback ?? {}).length > 0
  ) || Object.keys(userProfile?.profile_metadata?.feedback_effects ?? {}).length > 0;
}

function parseArgs(items) {
  const parsed = {};
  const valueOptions = new Map([
    ["--scene", "scene"],
    ["--profile", "profile"],
    ["--feedback", "feedback"],
    ["--eligibility-mode", "eligibilityMode"]
  ]);
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item === "--help" || item === "-h") {
      parsed.help = true;
      continue;
    }
    if (item === "--reset") {
      parsed.reset = true;
      continue;
    }
    const key = valueOptions.get(item);
    if (!key) throw new Error(`不支持的参数：${item}。请运行 --help 查看用法。`);
    const value = items[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`参数 ${item} 缺少值。`);
    parsed[key] = value;
    index += 1;
  }
  if (parsed.reset && parsed.feedback) throw new Error("--reset 不能与 --feedback 同时使用。");
  if (parsed.feedback && !feedbackActions.has(parsed.feedback)) {
    throw new Error(`不支持的反馈动作：${parsed.feedback}。可用值见 --help。`);
  }
  return parsed;
}

function resolveId(value, aliases) {
  return aliases.get(value) ?? value;
}

function findFeedbackTarget(feedbackState, sceneId, sceneCards, contentPool, userProfile, eligibilityMode) {
  const lastVideoId = feedbackState.last_recommended_by_scene[sceneId];
  if (lastVideoId) {
    const lastVideo = normalizeContentPool(contentPool).items.find((video) => video.video_id === lastVideoId);
    if (lastVideo) return lastVideo;
  }
  return recommendForScene(sceneCards, contentPool, sceneId, userProfile, feedbackState, {
    ...(eligibilityMode ? { eligibilityMode } : {})
  }).top?.video ?? null;
}

async function readJson(path, label) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new Error(`无法读取${label}数据（${path}）：${error.message}`);
  }
}

async function loadState(profileId, statePath) {
  if (!existsSync(statePath)) return createEmptyFeedbackState(profileId);
  try {
    return normalizeFeedbackState(JSON.parse(await readFile(statePath, "utf8")), profileId);
  } catch (error) {
    console.warn(`警告：反馈状态不可用，将使用空状态继续推荐（${error.message}）。`);
    return createEmptyFeedbackState(profileId);
  }
}

async function saveState(statePath, state) {
  const temporaryPath = `${statePath}.${process.pid}.tmp`;
  try {
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(temporaryPath, `${JSON.stringify(normalizeFeedbackState(state), null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600
    });
    await rename(temporaryPath, statePath);
    return true;
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    console.warn(`警告：无法保存反馈状态，推荐结果仍然可用（${error.message}）。`);
    return false;
  }
}

function printRecommendation(result, userProfile, profileId, sceneId) {
  console.log(`场景：${result.scene.name}`);
  console.log(`用户：${userProfile.name}`);
  console.log(`推荐：${result.top.video.title}`);
  console.log(`链接：${result.top.video.url}`);
  console.log(`分数：${result.top.score}`);
  console.log(`理由：${result.top.reason}`);
  console.log(`拆分：用户 ${result.top.breakdown.raw.userProfile} / 场景 ${result.top.breakdown.raw.sceneFit} / 质量 ${result.top.breakdown.raw.quality}`);
  console.log(`候选：${result.candidates.length} 条（内容池 ${result.diagnostics.poolSize} 条，清洗后 ${result.diagnostics.recommendablePoolSize} 条）`);
  console.log("");
  console.log(`反馈示例：node demo/cli.mjs --profile ${profileId} --scene ${sceneId} --feedback like`);
}

function printHelp() {
  console.log(`B站个人内容策展 Agent（真实 B站内容池）

用法：
  node demo/cli.mjs [--profile <画像>] [--scene <场景>] [--eligibility-mode <realtime-hard-v2|legacy-v1>]
  node demo/cli.mjs [--profile <画像>] [--scene <场景>] --feedback <动作>
  node demo/cli.mjs [--profile <画像>] --reset
  node demo/cli.mjs --help

场景（短名 / 完整 ID）：
  commute / scene_commute       通勤
  sleep   / scene_sleep         睡前助眠
  focus   / scene_focus         专注工作
  radio   / scene_radio_talk    收音机人声杂谈

用户画像（短名 / 完整 ID）：
  tech   / profile_tech_analyst          科技深度用户
  calm   / profile_calm_listener         温和人声用户
  visual / profile_visual_entertainment  视觉娱乐用户

反馈动作：
  like          喜欢
  dislike       不喜欢
  skip          换一个（抑制三轮）
  not_fit_scene 不适合当前场景
  later         稍后看，暂不推荐
  played        标记已播放

反馈状态默认保存在 data/.feedback-state.<profile>.json；损坏或不可读时会降级为空状态。`);
}
