import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { REAL_HERMES_PROFILE_CONFIRMATION } from "./package-manager.mjs";

export const HERMES_CRON_CHANGE_CONFIRMATION = "INSTALL_BILIBILI_CURATOR_CRON";
export const HERMES_CRON_REMOVE_CONFIRMATION = "REMOVE_BILIBILI_CURATOR_CRON";

export const HERMES_CRON_SPECS = Object.freeze([
  Object.freeze({
    name: "bilibili-curator-vnext-daily-health",
    schedule: "0 15 * * *",
    prompt: "执行 B站策展 vNext 每日内容池刷新与四场景候选健康检查。只通过仓库门面；无重要变化时保持安静，失败时报告一次可操作错误。"
  }),
  Object.freeze({
    name: "bilibili-curator-vnext-weekly-profile",
    schedule: "30 15 * * 0",
    prompt: "执行 B站策展 vNext 每周增量画像维护。只处理有效授权下新增或变化的高价值证据，先生成预览；未经正式闸门批准不写入画像。"
  })
]);

export function buildHermesCronPlan(options = {}) {
  const projectRoot = String(options.projectRoot ?? "").trim();
  if (!projectRoot.startsWith("/")) throw new TypeError("projectRoot 必须是绝对路径");
  const skillName = String(options.skillName ?? "bilibili-curator-vnext").trim();
  return HERMES_CRON_SPECS.map((spec) => ({
    ...spec,
    command: [
      "hermes",
      "cron",
      "create",
      spec.schedule,
      spec.prompt,
      "--name",
      spec.name,
      "--deliver",
      "origin",
      "--skill",
      skillName,
      "--workdir",
      projectRoot
    ]
  }));
}

export function parseHermesCronList(value) {
  const lines = String(value).split(/\r?\n/);
  const jobs = [];
  let current = null;
  for (const line of lines) {
    const header = line.match(/^\s*([a-f0-9]{8,})\s+\[(active|paused)\]\s*$/i);
    if (header) {
      if (current) jobs.push(current);
      current = { job_id: header[1], status: header[2], name: null, schedule: null };
      continue;
    }
    if (!current) continue;
    const name = line.match(/^\s*Name:\s+(.+?)\s*$/);
    if (name) current.name = name[1];
    const schedule = line.match(/^\s*Schedule:\s+(.+?)\s*$/);
    if (schedule) current.schedule = schedule[1];
  }
  if (current) jobs.push(current);
  return jobs.filter((item) => item.name);
}

export async function installHermesCronJobs(options = {}) {
  assertCronChangeApproved(options);
  const execute = options.execute ?? defaultExecute;
  const plan = buildHermesCronPlan(options);
  const existing = parseHermesCronList(await execute(["cron", "list", "--all"]));
  const created = [];
  const unchanged = [];
  for (const item of plan) {
    const current = existing.find((job) => job.name === item.name);
    if (current) {
      if (current.schedule !== item.schedule) {
        throw cronError(
          "HERMES_CRON_NAME_CONFLICT",
          `同名 cron 的时间不一致：${item.name}`
        );
      }
      unchanged.push({ ...current, reason: "already_installed" });
      continue;
    }
    const output = await execute(item.command.slice(1));
    created.push({ name: item.name, schedule: item.schedule, output: String(output).trim() });
  }
  return { created, unchanged, idempotent: true };
}

export async function removeHermesCronJobs(options = {}) {
  if (options.confirm !== HERMES_CRON_REMOVE_CONFIRMATION
    || options.confirmRealProfile !== REAL_HERMES_PROFILE_CONFIRMATION) {
    throw cronError("HERMES_CRON_REMOVE_APPROVAL_REQUIRED", "移除真实 Hermes cron 需要双重确认");
  }
  const execute = options.execute ?? defaultExecute;
  const existing = parseHermesCronList(await execute(["cron", "list", "--all"]));
  const names = new Set(HERMES_CRON_SPECS.map((item) => item.name));
  const targets = existing.filter((job) => names.has(job.name));
  for (const job of targets) await execute(["cron", "remove", job.job_id]);
  return {
    removed: targets.map((item) => ({
      job_id: item.job_id,
      name: item.name,
      schedule: item.schedule
    }))
  };
}

function assertCronChangeApproved(options) {
  if (options.confirm !== HERMES_CRON_CHANGE_CONFIRMATION
    || options.confirmRealProfile !== REAL_HERMES_PROFILE_CONFIRMATION) {
    throw cronError("HERMES_CRON_APPROVAL_REQUIRED", "安装真实 Hermes cron 需要双重确认");
  }
}

async function defaultExecute(args) {
  const result = await promisify(execFile)("hermes", args, {
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024
  });
  return result.stdout;
}

function cronError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
