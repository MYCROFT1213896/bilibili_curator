#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createHostFoundation,
  hostError,
  runHostDoctor,
  toPublicHostError
} from "../src/host/index.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stateDirectory = resolve(
  process.env.BILIBILI_CURATOR_HOST_STATE_DIR
    ?? resolve(projectRoot, ".runtime/production/host")
);
const foundation = createHostFoundation(stateDirectory);

try {
  const result = await main(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: toPublicHostError(error) })}\n`);
  process.exitCode = error.exitCode ?? 1;
}

async function main(argv) {
  const [domain = "help", action, ...rawArgs] = argv;
  const args = parseArgs(rawArgs);
  if (["help", "--help", "-h"].includes(domain)) return help();
  if (domain === "doctor" && (action === "run" || action === undefined)) {
    return { doctor: await runHostDoctor(foundation) };
  }
  if (domain === "behavior" && action === "inspect") {
    return { behavior: await foundation.behavior.inspect() };
  }
  if (domain === "behavior" && action === "import") {
    return { behavior_import: await foundation.behavior.importIncrement(await readInput(args)) };
  }
  if (domain === "profile" && action === "prepare") {
    return { profile_prepare: await foundation.profile.prepare(await readInput(args)) };
  }
  if (domain === "profile" && action === "resolve") {
    return { profile_resolve: await foundation.profile.resolve(await readInput(args)) };
  }
  if (domain === "profile" && action === "inspect") {
    return { profile: await foundation.profile.inspect() };
  }
  if (domain === "profile" && action === "rollback") {
    return { profile_rollback: await foundation.profile.rollback(await readInput(args)) };
  }
  if (domain === "profile" && action === "delete-preview") {
    return { deletion_preview: await foundation.profile.deletePreview() };
  }
  if (domain === "profile" && action === "delete") {
    return { deletion: await foundation.profile.delete(await readInput(args)) };
  }
  if (domain === "scene" && action === "prepare") {
    return { scene_prepare: await foundation.scene.prepare(await readInput(args)) };
  }
  if (domain === "scene" && action === "resolve") {
    return { scene_resolve: await foundation.scene.resolve(await readInput(args)) };
  }
  if (domain === "scene" && action === "list") {
    return { scenes: await foundation.scene.list() };
  }
  if (domain === "scene" && action === "publish") {
    return { scene_publish: await foundation.scene.publish(await readInput(args)) };
  }
  if (domain === "settings" && action === "inspect") {
    return { settings: await foundation.settings.inspect() };
  }
  if (domain === "settings" && action === "update") {
    return { settings: await foundation.settings.update(await readInput(args)) };
  }
  if (domain === "settings" && action === "delete-preview") {
    return { deletion_preview: await foundation.settings.deletePreview() };
  }
  if (domain === "settings" && action === "delete") {
    return { deletion: await foundation.settings.delete(await readInput(args)) };
  }
  if (domain === "feedback" && action === "inspect") {
    return { feedback: await foundation.feedback.inspect() };
  }
  if (domain === "feedback" && action === "record") {
    return { feedback: await foundation.feedback.record(await readInput(args)) };
  }
  if (domain === "content" && action === "inspect") {
    return { content: await foundation.content.inspect() };
  }
  if (domain === "content" && action === "refresh") {
    return { content_refresh: await foundation.content.refresh(await readInput(args)) };
  }
  if (domain === "recommend" && action === "prepare") {
    return { recommend_prepare: await foundation.recommend.prepare(await readInput(args)) };
  }
  if (domain === "recommend" && action === "resolve") {
    return { recommend_resolve: await foundation.recommend.resolve(await readInput(args)) };
  }
  if (domain === "queue" && action === "prepare") {
    return { queue_prepare: await foundation.queue.prepare(await readInput(args)) };
  }
  if (domain === "queue" && action === "resolve") {
    return { queue_resolve: await foundation.queue.resolve(await readInput(args)) };
  }
  if (domain === "queue" && action === "publish") {
    return { queue_publish: await foundation.queue.publish(await readInput(args)) };
  }
  if (domain === "queue" && action === "claim") {
    return { queue_claim: await foundation.queue.claim(await readInput(args)) };
  }
  if (domain === "queue" && action === "inspect") {
    return { queue: await foundation.queue.inspect() };
  }
  if (domain === "maintenance" && action === "daily") {
    return { maintenance: await foundation.maintenance.daily(await readInput(args)) };
  }
  if (domain === "maintenance" && action === "inspect") {
    return { maintenance: await foundation.maintenance.inspect() };
  }
  if (domain === "maintenance") {
    throw hostError("HOST_ACTION_NOT_IMPLEMENTED", "该维护动作尚未实现");
  }
  throw hostError("HOST_UNKNOWN_COMMAND", "不支持的宿主工具命令");
}

function help() {
  return {
    schema_version: "host-cli-help.v1",
    stage: "022-E",
    commands: {
      "doctor run": "检查状态版本、权限和当前宿主基础能力",
      "behavior inspect": "返回去标识化行为事实仓摘要",
      "behavior import": "导入明确授权的增量行为并推进游标",
      "profile prepare": "准备 minimal-profile 维护请求",
      "profile resolve": "校验并发布 Hermes 画像提案",
      "profile inspect": "查看当前自然语言画像",
      "profile rollback": "把历史画像快照发布为新版本",
      "profile delete-preview": "预览画像删除范围",
      "profile delete": "执行精确画像删除",
      "scene prepare": "准备临时 SceneSpec 请求",
      "scene resolve": "校验 SceneSpec 并保存请求级临时场景",
      "scene list": "列出预设场景摘要",
      "scene publish": "显式保存或更新预设场景",
      "content refresh": "校验 staging 并原子发布公开内容池",
      "content inspect": "返回去标识化内容池摘要",
      "recommend prepare": "硬过滤并准备 Hermes 实时终选输入",
      "recommend resolve": "校验 FinalSelection 并执行展示前复核",
      "queue prepare": "为一个 active preset 准备每日 QueueSelection 输入",
      "queue resolve": "校验 Hermes 队列提案并生成待发布草稿",
      "queue publish": "原子发布覆盖全部 active preset 的队列 generation",
      "queue claim": "按顺序领取一条并在交付成功后记录 shown",
      "queue inspect": "返回去标识化队列运行摘要",
      "maintenance daily": "幂等执行行为维护、公开内容刷新与预设队列生成",
      "maintenance inspect": "返回去标识化每日维护运行摘要",
      "settings inspect": "返回去标识化设置摘要",
      "settings update": "从 stdin 或 --input-file 接收版本化显式设置",
      "settings delete-preview": "预览显式设置删除范围",
      "settings delete": "从 stdin 或 --input-file 接收精确删除确认",
      "feedback inspect": "返回去标识化反馈账本摘要",
      "feedback record": "幂等记录明确或自然行为反馈"
    },
    planned_domains: [],
    input_limit_bytes: 1_048_576
  };
}

async function readInput(args) {
  const raw = args["input-file"]
    ? await readFile(resolve(args["input-file"]), "utf8")
    : await readStdin();
  if (!raw.trim()) throw hostError("HOST_INPUT_REQUIRED", "该命令需要 JSON 输入");
  if (Buffer.byteLength(raw, "utf8") > 1_048_576) {
    throw hostError("HOST_INPUT_TOO_LARGE", "JSON 输入超过 1 MiB 限制");
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw hostError("HOST_INVALID_JSON", "输入不是合法 JSON");
  }
}

async function readStdin() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (Buffer.byteLength(raw, "utf8") > 1_048_576) {
      throw hostError("HOST_INPUT_TOO_LARGE", "JSON 输入超过 1 MiB 限制");
    }
  }
  return raw;
}

function parseArgs(items) {
  const output = {};
  for (let index = 0; index < items.length; index += 2) {
    const key = items[index];
    const value = items[index + 1];
    if (!key?.startsWith("--") || value === undefined || value.startsWith("--")) {
      throw hostError("HOST_ARGUMENTS_INVALID", "宿主工具参数格式无效");
    }
    output[key.slice(2)] = value;
  }
  return output;
}
