#!/usr/bin/env node
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildHermesCronPlan,
  detectHermesSkillConflicts,
  installHermesCronJobs,
  installHermesSkillPackage,
  inspectHermesSkillPackage,
  planHermesSkillInstall,
  removeHermesCronJobs,
  rollbackHermesSkillInstall
} from "../src/hermes-skill/index.mjs";

const rootDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageDirectory = join(rootDirectory, "hermes-skill/bilibili-curator-vnext");
const realSkillsRoot = join(homedir(), ".hermes/skills");
const defaultBackupRoot = join(homedir(), ".hermes/bilibili-curator-vnext-backups");

try {
  const output = await main(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify({ ok: true, ...output })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({
    ok: false,
    code: error.code ?? "HERMES_SKILL_MANAGER_ERROR",
    error: error.message,
    ...(error.validation_errors ? { validation_errors: error.validation_errors } : {})
  })}\n`);
  process.exitCode = error.exitCode ?? 1;
}

async function main(argv) {
  const [domain = "help", action, ...rest] = argv;
  const args = parseArgs(rest);
  if (["help", "--help", "-h"].includes(domain)) return help();
  if (domain === "package" && action === "check") {
    const inspection = await inspectHermesSkillPackage(packageDirectory);
    const installedRoot = resolve(args["installed-root"] ?? realSkillsRoot);
    return {
      inspection,
      conflicts: inspection.manifest
        ? await detectHermesSkillConflicts(installedRoot, inspection.manifest)
        : []
    };
  }
  if (domain === "install" && action === "plan") {
    return planHermesSkillInstall({
      packageDirectory,
      targetRoot: resolve(args["target-root"] ?? realSkillsRoot)
    });
  }
  if (domain === "install" && action === "execute") {
    return {
      receipt: await installHermesSkillPackage({
        packageDirectory,
        targetRoot: resolve(args["target-root"] ?? realSkillsRoot),
        backupRoot: resolve(args["backup-root"] ?? defaultBackupRoot),
        confirm: requiredArg(args, "confirm"),
        confirmRealProfile: args["confirm-real-profile"]
      })
    };
  }
  if (domain === "install" && action === "rollback") {
    return {
      receipt: await rollbackHermesSkillInstall({
        receiptPath: requiredArg(args, "receipt"),
        confirm: requiredArg(args, "confirm"),
        confirmRealProfile: args["confirm-real-profile"]
      })
    };
  }
  if (domain === "cron" && action === "plan") {
    return { jobs: buildHermesCronPlan({ projectRoot: rootDirectory }) };
  }
  if (domain === "cron" && action === "install") {
    return installHermesCronJobs({
      projectRoot: rootDirectory,
      confirm: requiredArg(args, "confirm"),
      confirmRealProfile: requiredArg(args, "confirm-real-profile")
    });
  }
  if (domain === "cron" && action === "remove") {
    return removeHermesCronJobs({
      confirm: requiredArg(args, "confirm"),
      confirmRealProfile: requiredArg(args, "confirm-real-profile")
    });
  }
  throw cliError("UNKNOWN_COMMAND", `不支持的命令：${[domain, action].filter(Boolean).join(" ")}`);
}

function help() {
  return {
    schema_version: "1.0",
    commands: {
      "package check": "静态校验仓库内 Skill 并只读检测当前冲突",
      "install plan": "预览目标、冲突、备份和安装动作，不写入",
      "install execute": "执行可回滚安装；真实 Hermes profile 需要双重确认",
      "install rollback": "按安装回执恢复旧版本和冲突 Skill",
      "cron plan": "输出每日 15:00 与每周日 15:30 的安装计划",
      "cron install": "幂等安装两项真实 Hermes cron，需要双重确认",
      "cron remove": "只移除本项目两项 cron，需要双重确认"
    },
    real_skills_root: realSkillsRoot,
    note: "package check、install plan 和 cron plan 均为只读；本工具不会调用 hermes skills install 处理本机目录。"
  };
}

function parseArgs(items) {
  const output = {};
  for (let index = 0; index < items.length; index += 2) {
    const key = items[index];
    const value = items[index + 1];
    if (!key?.startsWith("--") || value === undefined || value.startsWith("--")) {
      throw new TypeError(`参数格式无效：${key ?? "<空>"}`);
    }
    output[key.slice(2)] = value;
  }
  return output;
}

function requiredArg(args, key) {
  const value = String(args[key] ?? "").trim();
  if (!value) throw new TypeError(`缺少参数：--${key}`);
  return value;
}

function cliError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
