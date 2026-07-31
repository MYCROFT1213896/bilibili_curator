import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  HERMES_CRON_CHANGE_CONFIRMATION,
  HERMES_CRON_REMOVE_CONFIRMATION,
  HERMES_SKILL_INSTALL_CONFIRMATION,
  HERMES_SKILL_ROLLBACK_CONFIRMATION,
  REAL_HERMES_PROFILE_CONFIRMATION,
  buildHermesCronPlan,
  detectHermesSkillConflicts,
  installHermesCronJobs,
  installHermesSkillPackage,
  inspectHermesSkillPackage,
  parseHermesCronList,
  removeHermesCronJobs,
  rollbackHermesSkillInstall
} from "../src/hermes-skill/index.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE = join(ROOT, "hermes-skill/bilibili-curator-vnext");
const NOW = "2026-07-25T08:00:00.000Z";

test("仓库内 vNext Skill 只保留统一宿主入口且安全扫描通过", async () => {
  const result = await inspectHermesSkillPackage(PACKAGE);
  assert.equal(result.passed, true, JSON.stringify(result.errors));
  assert.equal(result.frontmatter.name, "bilibili-curator-vnext");
  assert.equal(result.frontmatter.version, undefined);
  assert.equal(result.manifest.version, "0.2.0");
  assert.equal(result.manifest.host_entrypoint, "tools/curator-host-cli.mjs");
  assert.deepEqual(result.manifest.allowed_business_commands, [
    "node tools/curator-host-cli.mjs"
  ]);
});

test("静态扫描拒绝 Cookie 提取命令而允许书面隐私禁止说明", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task015-package-"));
  const copy = join(directory, "skill");
  await cp(PACKAGE, copy, { recursive: true });
  const skillPath = join(copy, "SKILL.md");
  const original = await readFile(skillPath, "utf8");
  await writeFile(skillPath, `${original}\n\`\`\`python\nimport browser_cookie3\n\`\`\`\n`);
  const result = await inspectHermesSkillPackage(copy);
  assert.equal(result.passed, false);
  assert.ok(result.errors.some((item) => item.code === "browser_cookie_extraction"));
});

test("冲突检测只定位具体 Skill 目录，不扩大到整个分类目录", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task015-conflicts-"));
  const installedRoot = join(directory, "skills");
  const old = join(installedRoot, "bilibili-personal-recommender");
  const qa = join(installedRoot, "autonomous-ai-agents/bilibili-curator-qa");
  await writeSkill(old, "bilibili-personal-recommender", "B站 推荐旧流程");
  await writeSkill(qa, "bilibili-curator-qa", "B站 策展验收");
  const manifest = (await inspectHermesSkillPackage(PACKAGE)).manifest;
  const conflicts = await detectHermesSkillConflicts(installedRoot, manifest);
  assert.deepEqual(
    conflicts.map((item) => item.package_directory).sort(),
    [old, qa].sort()
  );
  assert.equal(conflicts.some((item) =>
    item.package_directory === join(installedRoot, "autonomous-ai-agents")
  ), false);
});

test("隔离 profile 安装会备份冲突，安装结果可按回执恢复", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task015-install-"));
  const targetRoot = join(directory, "isolated-profile/skills");
  const backupRoot = join(directory, "backups");
  const old = join(targetRoot, "bilibili-personal-recommender");
  await writeSkill(old, "bilibili-personal-recommender", "B站 推荐旧流程");

  await assert.rejects(
    installHermesSkillPackage({
      packageDirectory: PACKAGE,
      targetRoot,
      backupRoot
    }),
    (error) => error.code === "HERMES_SKILL_INSTALL_CONFIRMATION_REQUIRED"
  );
  const receipt = await installHermesSkillPackage({
    packageDirectory: PACKAGE,
    targetRoot,
    backupRoot,
    confirm: HERMES_SKILL_INSTALL_CONFIRMATION,
    now: NOW
  });
  assert.equal(receipt.mode, "isolated_profile");
  assert.equal(receipt.status, "installed");
  assert.equal((await inspectHermesSkillPackage(receipt.target_directory)).passed, true);
  assert.equal(await exists(old), false);
  assert.equal(receipt.moved_conflicts.length, 1);
  assert.equal((await stat(receipt.receipt_path)).mode & 0o777, 0o600);

  const rolledBack = await rollbackHermesSkillInstall({
    receiptPath: receipt.receipt_path,
    confirm: HERMES_SKILL_ROLLBACK_CONFIRMATION,
    now: "2026-07-25T09:00:00.000Z"
  });
  assert.equal(rolledBack.status, "rolled_back");
  assert.equal(await exists(old), true);
  assert.equal(await exists(receipt.target_directory), false);
  assert.equal(
    (await rollbackHermesSkillInstall({
      receiptPath: receipt.receipt_path,
      confirm: HERMES_SKILL_ROLLBACK_CONFIRMATION
    })).duplicate,
    true
  );
});

test("真实 Hermes Skill 根目录没有产品双重确认时被阻止", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task015-real-guard-"));
  await assert.rejects(
    installHermesSkillPackage({
      packageDirectory: PACKAGE,
      targetRoot: join(homedir(), ".hermes/skills"),
      backupRoot: join(directory, "backups"),
      confirm: HERMES_SKILL_INSTALL_CONFIRMATION,
      now: NOW
    }),
    (error) => error.code === "REAL_HERMES_PROFILE_APPROVAL_REQUIRED"
  );
  assert.equal(await exists(join(directory, "backups")), false);
});

test("安装中途失败会自动恢复已移走的冲突 Skill", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task015-install-failure-"));
  const targetRoot = join(directory, "isolated-profile/skills");
  const backupRoot = join(directory, "backups");
  const old = join(targetRoot, "bilibili-personal-recommender");
  await writeSkill(old, "bilibili-personal-recommender", "B站 推荐旧流程");
  await assert.rejects(
    installHermesSkillPackage({
      packageDirectory: PACKAGE,
      targetRoot,
      backupRoot,
      confirm: HERMES_SKILL_INSTALL_CONFIRMATION,
      now: NOW,
      beforeActivate: async () => {
        const error = new Error("controlled activation failure");
        error.code = "CONTROLLED_ACTIVATION_FAILURE";
        throw error;
      }
    }),
    (error) => error.code === "CONTROLLED_ACTIVATION_FAILURE"
  );
  assert.equal(await exists(old), true);
  assert.equal(await exists(join(targetRoot, "bilibili-curator-vnext")), false);
});

test("cron 计划固定下午时段、Skill 与新项目目录", () => {
  const plan = buildHermesCronPlan({ projectRoot: ROOT });
  assert.deepEqual(plan.map((item) => item.schedule), ["0 15 * * *"]);
  assert.deepEqual(plan.map((item) => item.name), ["bilibili-curator-vnext-daily-maintenance"]);
  assert.ok(plan[0].prompt.includes("maintenance daily"));
  assert.ok(plan.every((item) => item.command.includes("bilibili-curator-vnext")));
  assert.ok(plan.every((item) => item.command.includes(ROOT)));
});

test("cron 安装幂等且只移除本项目任务", async () => {
  const state = [];
  const execute = async (args) => {
    if (args.join(" ") === "cron list --all") return cronList(state);
    if (args[0] === "cron" && args[1] === "create") {
      const name = args[args.indexOf("--name") + 1];
      state.push({
        job_id: "aaaabbbb1111",
        status: "active",
        name,
        schedule: args[2]
      });
      return `created ${name}`;
    }
    if (args[0] === "cron" && args[1] === "remove") {
      const index = state.findIndex((item) => item.job_id === args[2]);
      if (index >= 0) state.splice(index, 1);
      return "removed";
    }
    throw new Error(`unexpected command: ${args.join(" ")}`);
  };

  const first = await installHermesCronJobs({
    projectRoot: ROOT,
    confirm: HERMES_CRON_CHANGE_CONFIRMATION,
    confirmRealProfile: REAL_HERMES_PROFILE_CONFIRMATION,
    execute
  });
  assert.equal(first.created.length, 1);
  const second = await installHermesCronJobs({
    projectRoot: ROOT,
    confirm: HERMES_CRON_CHANGE_CONFIRMATION,
    confirmRealProfile: REAL_HERMES_PROFILE_CONFIRMATION,
    execute
  });
  assert.equal(second.created.length, 0);
  assert.equal(second.unchanged.length, 1);
  state.push({
    job_id: "eeeeffff3333",
    status: "active",
    name: "unrelated-job",
    schedule: "0 16 * * *"
  });
  const removed = await removeHermesCronJobs({
    confirm: HERMES_CRON_REMOVE_CONFIRMATION,
    confirmRealProfile: REAL_HERMES_PROFILE_CONFIRMATION,
    execute
  });
  assert.equal(removed.removed.length, 1);
  assert.deepEqual(state.map((item) => item.name), ["unrelated-job"]);
});

test("cron 列表解析支持当前 Hermes v0.19 文本格式", () => {
  const parsed = parseHermesCronList(`
  feffbc185d81 [paused]
    Name:      bilibili-curator-vnext-daily-maintenance
    Schedule:  0 15 * * *

  a3a0e7e7782b [active]
    Name:      unrelated
    Schedule:  0 16 * * *
`);
  assert.deepEqual(parsed, [
    {
      job_id: "feffbc185d81",
      status: "paused",
      name: "bilibili-curator-vnext-daily-maintenance",
      schedule: "0 15 * * *"
    },
    {
      job_id: "a3a0e7e7782b",
      status: "active",
      name: "unrelated",
      schedule: "0 16 * * *"
    }
  ]);
});

async function writeSkill(directory, name, description) {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "SKILL.md"), `---\nname: ${name}\ndescription: "${description}"\nversion: 1.0.0\n---\n`);
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function cronList(state) {
  return state.map((item) => `
  ${item.job_id} [${item.status}]
    Name:      ${item.name}
    Schedule:  ${item.schedule}
`).join("\n");
}
