#!/usr/bin/env node
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  applyFeedback,
  DEFAULT_USER_PROFILE,
  normalizeUserProfile,
  recordRecommendation
} from "../src/recommendation-core/recommender.mjs";
import { prepareRecommendation } from "../src/harness/harness-service.mjs";
import { RequestLedger } from "../src/harness/request-ledger.mjs";
import { buildDeliveryEvent, buildFeedbackEvent, recordSelectionEvent } from "../src/harness/event-service.mjs";
import { cleanupRawDataAfterDecision, generateExperimentReport, writeAggregateReport } from "../src/harness/experiment-report.mjs";
import { applyHarnessStateEventOnce, loadFeedbackState, saveFeedbackState, syncFeedbackToProfile } from "../src/harness/state-store.mjs";

const execFileAsync = promisify(execFile);
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stateDir = resolve(process.env.BILIBILI_CURATOR_STATE_DIR ?? resolve(rootDir, "data"));
const harnessDir = resolve(process.env.BILIBILI_CURATOR_HARNESS_DIR ?? resolve(rootDir, "data/shadow-comparison/formal"));
const profilePath = resolve(process.env.BILIBILI_CURATOR_PROFILE_PATH ?? resolve(rootDir, "data/user-profiles.json"));
const scenePath = resolve(process.env.BILIBILI_CURATOR_SCENE_PATH ?? resolve(rootDir, "data/scene-cards.json"));
const poolPath = resolve(process.env.BILIBILI_CURATOR_POOL_PATH ?? resolve(rootDir, "data/content-pool.json"));
const ledger = new RequestLedger(harnessDir);
const sceneAliases = new Map([["commute", "scene_commute"], ["sleep", "scene_sleep"], ["focus", "scene_focus"], ["radio", "scene_radio_talk"]]);
const profileAliases = new Map([["tech", "profile_tech_analyst"], ["calm", "profile_calm_listener"], ["visual", "profile_visual_entertainment"]]);

try {
  const output = await main();
  process.stdout.write(`${JSON.stringify(output)}\n`);
} catch (error) {
  process.stderr.write(`错误：${error.message}\n`);
  process.stdout.write(`${JSON.stringify({ ok: false, error: error.message, code: error.code ?? "HARNESS_ERROR" })}\n`);
  process.exitCode = error.exitCode ?? 1;
}

async function main() {
  const [command = "help", ...rawArgs] = process.argv.slice(2);
  if (command === "help" || command === "--help" || command === "-h") return helpOutput();
  if (command === "prepare") return runPrepare(parseArgs(rawArgs));
  if (command === "record-selection") return runRecordSelection(await readStdinJson());
  if (command === "record-delivery") return runRecordDelivery(await readStdinJson());
  if (command === "record-feedback") return runRecordFeedback(await readStdinJson());
  if (command === "report") return runReport();
  if (command === "cleanup") return runCleanup(parseArgs(rawArgs));
  throw new Error(`不支持的命令：${command}`);
}

async function runPrepare(args) {
  const sceneId = sceneAliases.get(args.scene ?? "commute") ?? args.scene ?? "scene_commute";
  const profileId = profileAliases.get(args.profile ?? "tech") ?? args.profile ?? "profile_tech_analyst";
  const experimentMode = args.mode ?? "technical-shadow";
  const eligibilityMode = args["eligibility-mode"] ?? process.env.BILIBILI_CURATOR_ELIGIBILITY_MODE;
  if (args.now !== undefined) throw new Error("prepare 不接受外部 --now；请求时间由工具内部生成");
  const gateWarning = await enforceExperimentGate(experimentMode, args["continue-paused"] === "true");
  const [sceneCards, contentPool, profileLoad] = await Promise.all([
    readJson(scenePath, "Scene Card"),
    readJson(poolPath, "内容池"),
    loadProfile(profileId)
  ]);
  if (!sceneCards.some((scene) => scene.scene_id === sceneId)) throw new Error(`找不到场景：${sceneId}`);
  const statePath = feedbackStatePath(profileLoad.profile.profile_id);
  const feedbackLoad = await loadFeedbackState(statePath, profileLoad.profile.profile_id);
  const warnings = [profileLoad.warning, feedbackLoad.warning, gateWarning].filter(Boolean);
  const result = prepareRecommendation({
    sceneCards,
    contentPool,
    sceneId,
    userProfile: profileLoad.profile,
    feedbackState: feedbackLoad.state,
    experimentMode,
    ...(eligibilityMode ? { eligibilityMode } : {}),
    gitCommit: await readGitCommit(),
    warnings,
    degraded: { profile: profileLoad.degraded, feedbackState: feedbackLoad.degraded }
  });
  await ledger.createRequest(result.ledgerSnapshot);
  return { ok: true, ...result.response };
}

async function runRecordSelection(input) {
  requireFields(input, ["request_id", "event_id"]);
  rejectExternalTimestamp(input);
  const result = await recordSelectionEvent(ledger, input);
  if (!result.ok) {
    process.stderr.write(`警告：Hermes 终选无效：${result.error}，应回退 Path A baseline。\n`);
    process.exitCode = 2;
  }
  return result;
}

async function runRecordDelivery(input) {
  requireFields(input, ["request_id", "event_id"]);
  rejectExternalTimestamp(input);
  const request = await ledger.readRequest(input.request_id);
  const statePath = feedbackStatePath(request.profile_id);
  const stateLoad = await loadFeedbackState(statePath, request.profile_id);
  const result = await buildDeliveryEvent(ledger, input, {
    beforeAppend: async (video, event) => {
      if (!video) return;
      const applied = applyHarnessStateEventOnce(stateLoad.state, `${request.request_id}:${event.event_id}`, (state) =>
        recordRecommendation(state, { profileId: request.profile_id, sceneId: request.scene.scene_id, video })
      );
      if (applied.applied) await saveFeedbackState(statePath, applied.state);
    }
  });
  let experimentControl = null;
  if (request.experiment_mode === "blind-choice" && result.status !== "duplicate") {
    const report = await generateExperimentReport(ledger);
    const reportPath = resolve(harnessDir, "reports/experiment-summary.json");
    await writeAggregateReport(reportPath, report);
    experimentControl = {
      pause_required: report.blind_choice.pause_for_low_divergence,
      stop_required: report.blind_choice.stop_required,
      report_path: reportPath
    };
  }
  return {
    ok: true,
    status: result.status,
    delivery_status: result.event.status,
    video_id: result.event.video_id,
    blind_choice: result.event.blind_choice,
    accepted: false,
    experiment_control: experimentControl
  };
}

async function enforceExperimentGate(mode, continuePaused) {
  if (mode !== "blind-choice" || (await ledger.listRequestIds()).length === 0) return null;
  const report = await generateExperimentReport(ledger);
  if (report.blind_choice.stop_required) {
    const error = new Error("匿名双选已达到 40 轮或 4 周硬上限，不能继续创建样本");
    error.code = "EXPERIMENT_STOPPED";
    throw error;
  }
  if (!report.blind_choice.pause_for_low_divergence) return null;
  if (!continuePaused) {
    const reportPath = resolve(harnessDir, "reports/experiment-summary.json");
    await writeAggregateReport(reportPath, report);
    const error = new Error("20 轮后分歧率低于 30%，实验已暂停；需产品负责人决定后显式传 --continue-paused true");
    error.code = "EXPERIMENT_PAUSED";
    throw error;
  }
  return "产品负责人已显式允许在低分歧暂停点后继续匿名双选。";
}

async function runRecordFeedback(input) {
  requireFields(input, ["request_id", "event_id", "action"]);
  rejectExternalTimestamp(input);
  const request = await ledger.readRequest(input.request_id);
  const statePath = feedbackStatePath(request.profile_id);
  const stateLoad = await loadFeedbackState(statePath, request.profile_id);
  let nextState = stateLoad.state;
  const result = await buildFeedbackEvent(ledger, input, {
    beforeAppend: async (video, event) => {
      const stateAction = ["opened", "confirmed", "unknown"].includes(event.action) ? null : event.action;
      if (!stateAction) return;
      const applied = applyHarnessStateEventOnce(nextState, `${request.request_id}:${event.event_id}`, (state) => applyFeedback(state, {
        profileId: request.profile_id,
        sceneId: request.scene.scene_id,
        video,
        action: stateAction
      }));
      nextState = applied.state;
      if (applied.applied) await saveFeedbackState(statePath, nextState);
      if (["like", "dislike", "not_fit_scene"].includes(stateAction)) {
        await syncFeedbackToProfile(profilePath, request.profile_id, nextState, { now: event.occurred_at });
      }
    }
  });
  return {
    ok: true,
    status: result.status,
    video_id: result.event.video_id,
    action: result.event.action,
    accepted: result.event.accepted,
    preference_signal: result.event.preference_signal
  };
}

async function runReport() {
  const reportPath = resolve(harnessDir, "reports/experiment-summary.json");
  if ((await ledger.listRequestIds()).length === 0) {
    try {
      const retained = JSON.parse(await readFile(reportPath, "utf8"));
      return { ok: true, report_path: reportPath, report: retained, retained_after_cleanup: true };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const report = await generateExperimentReport(ledger);
  await writeAggregateReport(reportPath, report);
  return { ok: true, report_path: reportPath, report };
}

async function runCleanup(args) {
  if (!args["decision-at"]) throw new Error("cleanup 必须提供 --decision-at <ISO时间>");
  if (args.now !== undefined) throw new Error("cleanup 不接受外部 --now；保留期由工具内部时钟判断");
  const report = await generateExperimentReport(ledger);
  const reportPath = resolve(harnessDir, "reports/experiment-summary.json");
  await writeAggregateReport(reportPath, report);
  const cleanup = await cleanupRawDataAfterDecision(ledger, { decisionAt: args["decision-at"] });
  return { ok: true, report_path: reportPath, ...cleanup };
}

async function loadProfile(profileId) {
  let profiles;
  try {
    profiles = await readJson(profilePath, "用户画像");
  } catch (error) {
    const profile = normalizeUserProfile({ ...DEFAULT_USER_PROFILE, profile_id: profileId, name: "降级默认画像" });
    return { profile, degraded: true, warning: `画像文件不可用，已使用默认画像：${error.message}` };
  }
  const profile = profiles.find((item) => item.profile_id === profileId);
  if (!profile) throw new Error(`找不到用户画像：${profileId}`);
  return { profile, degraded: false, warning: null };
}

async function readJson(path, label) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new Error(`无法读取${label}（${path}）：${error.message}`);
  }
}

async function readStdinJson() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (Buffer.byteLength(raw, "utf8") > 64 * 1024) throw new Error("stdin JSON 超过 64 KiB 限制");
  }
  if (!raw.trim()) throw new Error("记录命令必须从 stdin 传入 JSON");
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`stdin 不是合法 JSON：${error.message}`);
  }
}

function parseArgs(items) {
  const output = {};
  for (let index = 0; index < items.length; index += 2) {
    const key = items[index];
    const value = items[index + 1];
    if (!key?.startsWith("--") || value === undefined || value.startsWith("--")) throw new Error(`参数格式无效：${key ?? "<空>"}`);
    output[key.slice(2)] = value;
  }
  return output;
}

function requireFields(value, fields) {
  for (const field of fields) if (!value?.[field]) throw new Error(`缺少字段：${field}`);
}

function rejectExternalTimestamp(input) {
  if (Object.hasOwn(input ?? {}, "occurred_at")) {
    throw new Error("记录命令不接受外部 occurred_at；事件时间由工具内部生成");
  }
}

function feedbackStatePath(profileId) {
  if (!/^[0-9A-Za-z_-]+$/.test(profileId)) throw new Error("profile_id 格式无效");
  return resolve(stateDir, `.feedback-state.${profileId}.json`);
}

async function readGitCommit() {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: rootDir });
    return stdout.trim();
  } catch {
    return "unknown";
  }
}

function helpOutput() {
  return {
    ok: true,
    commands: {
      prepare: "harness prepare --profile <id|alias> --scene <id|alias> --mode <technical-shadow|blind-choice|production> [--eligibility-mode <realtime-hard-v2|legacy-v1>] [--continue-paused true]",
      "record-selection": "JSON stdin: request_id,event_id,video_id,reason,latency_ms",
      "record-delivery": "JSON stdin: request_id,event_id,video_id 或 blind_choice",
      "record-feedback": "JSON stdin: request_id,event_id,action,video_id(可选)",
      report: "生成去标识汇总报告",
      cleanup: "cleanup --decision-at <ISO时间>"
    }
  };
}
