import {
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  writeFile
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

export const HERMES_SKILL_PACKAGE_SCHEMA_VERSION = "1.0";
export const HERMES_SKILL_INSTALL_CONFIRMATION = "INSTALL_BILIBILI_CURATOR_VNEXT";
export const HERMES_SKILL_ROLLBACK_CONFIRMATION = "ROLLBACK_BILIBILI_CURATOR_VNEXT";
export const REAL_HERMES_PROFILE_CONFIRMATION = "PRODUCT_OWNER_APPROVED_REAL_HERMES_INSTALL";

const REQUIRED_FILES = Object.freeze([
  "SKILL.md",
  "manifest.json",
  "CHANGELOG.md",
  "prompts/scene-compiler.md",
  "prompts/profile-curator.md",
  "prompts/content-analyst.md",
  "prompts/final-curator.md"
]);

const DANGEROUS_EXTRACTION_PATTERNS = Object.freeze([
  { code: "browser_cookie_extraction", pattern: /browser_cookie3/i },
  { code: "document_cookie_extraction", pattern: /document\.cookie/i },
  { code: "bilibili_session_identifier", pattern: /\b(?:DedeUserID|SESSDATA|bili_jct)\b/ },
  { code: "curl_cookie_option", pattern: /\bcurl\b[^\n]*(?:\s-b\s|\s--cookie(?:\s|=))/i },
  { code: "keychain_cookie_lookup", pattern: /security\s+find-internet-password/i },
  { code: "embedded_secret_assignment", pattern: /(?:api[_ -]?key|access[_ -]?token|password|secret)\s*[:=]\s*["'][^"']+["']/i }
]);

export async function inspectHermesSkillPackage(packageDirectory) {
  const root = resolve(packageDirectory);
  const errors = [];
  const files = {};
  for (const name of REQUIRED_FILES) {
    const path = resolveWithin(root, name);
    try {
      const entry = await lstat(path);
      if (!entry.isFile() || entry.isSymbolicLink()) {
        errors.push(finding(name, "required_regular_file"));
        continue;
      }
      files[name] = await readFile(path, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") errors.push(finding(name, "missing_required_file"));
      else throw error;
    }
  }
  let manifest = null;
  try {
    manifest = JSON.parse(files["manifest.json"] ?? "{}");
  } catch {
    errors.push(finding("manifest.json", "invalid_json"));
  }
  const frontmatter = parseSkillFrontmatter(files["SKILL.md"] ?? "");
  if (!frontmatter) {
    errors.push(finding("SKILL.md", "invalid_frontmatter"));
  } else {
    for (const field of ["name", "description", "version"]) {
      if (!frontmatter[field]) errors.push(finding(`SKILL.md.${field}`, "missing_frontmatter_field"));
    }
  }
  if (manifest?.schema_version !== HERMES_SKILL_PACKAGE_SCHEMA_VERSION) {
    errors.push(finding("manifest.json.schema_version", "invalid_schema_version"));
  }
  if (manifest?.name !== frontmatter?.name) {
    errors.push(finding("manifest.json.name", "frontmatter_mismatch"));
  }
  if (manifest?.version !== frontmatter?.version) {
    errors.push(finding("manifest.json.version", "frontmatter_mismatch"));
  }
  if (!/^\d+\.\d+\.\d+$/.test(manifest?.version ?? "")) {
    errors.push(finding("manifest.json.version", "invalid_semver"));
  }
  if (!/^\d+\.\d+\.\d+$/.test(manifest?.minimum_hermes_version ?? "")) {
    errors.push(finding("manifest.json.minimum_hermes_version", "invalid_semver"));
  }
  for (const [role, path] of Object.entries(manifest?.role_prompts ?? {})) {
    if (!["scene_compiler", "profile_curator", "content_analyst", "final_curator"].includes(role)) {
      errors.push(finding(`manifest.json.role_prompts.${role}`, "unknown_role"));
    }
    if (!REQUIRED_FILES.includes(path)) {
      errors.push(finding(`manifest.json.role_prompts.${role}`, "untracked_prompt_path"));
    }
  }
  if (Object.keys(manifest?.role_prompts ?? {}).length !== 4) {
    errors.push(finding("manifest.json.role_prompts", "four_roles_required"));
  }
  const combined = Object.entries(files)
    .filter(([name]) => name.endsWith(".md") || name.endsWith(".json"))
    .map(([name, value]) => `\n# ${name}\n${value}`)
    .join("\n");
  for (const rule of DANGEROUS_EXTRACTION_PATTERNS) {
    if (rule.pattern.test(combined)) errors.push(finding("$package", rule.code));
  }
  const allowedCommands = manifest?.allowed_business_commands;
  if (!Array.isArray(allowedCommands)
    || allowedCommands.length !== 2
    || !allowedCommands.includes("node tools/curator-runtime-cli.mjs")
    || !allowedCommands.includes("node tools/data-readiness-cli.mjs")) {
    errors.push(finding("manifest.json.allowed_business_commands", "invalid_command_allowlist"));
  }
  return {
    passed: errors.length === 0,
    package_directory: root,
    manifest,
    frontmatter,
    required_files: [...REQUIRED_FILES],
    errors: uniqueFindings(errors)
  };
}

export async function detectHermesSkillConflicts(installedRoot, manifest) {
  const root = resolve(installedRoot);
  const skillFiles = await findSkillFiles(root, 4);
  const configured = new Set(manifest?.conflicting_skills ?? []);
  const conflicts = [];
  for (const skillFile of skillFiles) {
    const body = await readFile(skillFile, "utf8").catch(() => "");
    const frontmatter = parseSkillFrontmatter(body);
    const name = frontmatter?.name ?? basename(dirname(skillFile));
    if (name === manifest?.name) continue;
    const explicit = configured.has(name);
    const semantic = /\bB站|bilibili/i.test(`${frontmatter?.description ?? ""}\n${body.slice(0, 2000)}`)
      && /推荐视频|帮我选|选一个|通勤|睡前|专注|电台/i.test(
        `${frontmatter?.description ?? ""}\n${body.slice(0, 2000)}`
      );
    if (!explicit && !semantic) continue;
    conflicts.push({
      name,
      skill_file: skillFile,
      package_directory: skillPackageDirectory(skillFile, root),
      reason: explicit ? "manifest_conflict" : "semantic_trigger_overlap"
    });
  }
  return deduplicateConflictDirectories(conflicts);
}

export async function planHermesSkillInstall(options = {}) {
  const inspection = await inspectHermesSkillPackage(requiredPath(options.packageDirectory, "packageDirectory"));
  const targetRoot = resolve(requiredPath(options.targetRoot, "targetRoot"));
  const conflicts = inspection.manifest
    ? await detectHermesSkillConflicts(targetRoot, inspection.manifest)
    : [];
  const targetDirectory = inspection.manifest
    ? join(targetRoot, inspection.manifest.name)
    : null;
  return {
    passed: inspection.passed,
    mode: isRealHermesRoot(targetRoot) ? "real_hermes_profile" : "isolated_profile",
    target_root: targetRoot,
    target_directory: targetDirectory,
    package: inspection,
    conflicts,
    actions: [
      "备份已有同名 Skill",
      "把冲突 Skill 移入本次可回滚备份",
      "复制并校验 vNext Skill",
      "写入安装回执"
    ]
  };
}

export async function installHermesSkillPackage(options = {}) {
  if (options.confirm !== HERMES_SKILL_INSTALL_CONFIRMATION) {
    throw managerError(
      "HERMES_SKILL_INSTALL_CONFIRMATION_REQUIRED",
      `安装 Skill 必须提供确认词 ${HERMES_SKILL_INSTALL_CONFIRMATION}`
    );
  }
  const plan = await planHermesSkillInstall(options);
  if (!plan.passed) {
    const error = managerError("HERMES_SKILL_PACKAGE_INVALID", "Skill 包静态检查未通过");
    error.validation_errors = plan.package.errors;
    throw error;
  }
  assertRealProfileApproval(plan.target_root, options.confirmRealProfile);
  assertSafeTargetRoot(plan.target_root);
  const backupRoot = resolve(requiredPath(options.backupRoot, "backupRoot"));
  const timestamp = timestampToken(options.now ?? new Date());
  const receiptId = `install-${plan.package.manifest.version}-${timestamp}`;
  const receiptDirectory = join(backupRoot, receiptId);
  await mkdir(plan.target_root, { recursive: true, mode: 0o700 });
  await mkdir(backupRoot, { recursive: true, mode: 0o700 });
  await mkdir(receiptDirectory, { recursive: false, mode: 0o700 });

  const receipt = {
    schema_version: "1.0",
    receipt_id: receiptId,
    installed_at: toIso(options.now ?? new Date()),
    mode: plan.mode,
    package_name: plan.package.manifest.name,
    package_version: plan.package.manifest.version,
    package_directory: plan.package.package_directory,
    target_root: plan.target_root,
    target_directory: plan.target_directory,
    backup_directory: receiptDirectory,
    previous_target: null,
    moved_conflicts: [],
    status: "installing"
  };
  try {
    if (await pathExists(plan.target_directory)) {
      const previousTarget = join(receiptDirectory, "previous-target");
      await rename(plan.target_directory, previousTarget);
      receipt.previous_target = previousTarget;
    }
    const conflictDirectories = minimalUniqueDirectories(
      plan.conflicts.map((item) => item.package_directory)
        .filter((path) => resolve(path) !== resolve(plan.target_directory))
    );
    for (const conflictDirectory of conflictDirectories) {
      const destination = join(
        receiptDirectory,
        "conflicts",
        basename(conflictDirectory)
      );
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      await rename(conflictDirectory, destination);
      receipt.moved_conflicts.push({
        original: conflictDirectory,
        backup: destination
      });
    }
    if (typeof options.beforeActivate === "function") {
      await options.beforeActivate(structuredClone(receipt));
    }
    const temporaryTarget = join(
      plan.target_root,
      `.${plan.package.manifest.name}.${process.pid}.installing`
    );
    if (await pathExists(temporaryTarget)) {
      throw managerError("TEMPORARY_INSTALL_TARGET_EXISTS", `临时安装目录已存在：${temporaryTarget}`);
    }
    await cp(plan.package.package_directory, temporaryTarget, {
      recursive: true,
      errorOnExist: true,
      force: false,
      verbatimSymlinks: false
    });
    const installedInspection = await inspectHermesSkillPackage(temporaryTarget);
    if (!installedInspection.passed) {
      throw managerError("INSTALLED_SKILL_VALIDATION_FAILED", "复制后的 Skill 校验失败");
    }
    await rename(temporaryTarget, plan.target_directory);
    receipt.status = "installed";
    receipt.receipt_path = join(receiptDirectory, "receipt.json");
    await writePrivateJson(receipt.receipt_path, receipt);
    return structuredClone(receipt);
  } catch (error) {
    receipt.status = "failed";
    receipt.failure_code = error.code ?? "INSTALL_FAILED";
    receipt.recovery_errors = await recoverFailedInstall(receipt);
    await writePrivateJson(join(receiptDirectory, "receipt.failed.json"), receipt).catch(() => {});
    throw error;
  }
}

export async function rollbackHermesSkillInstall(options = {}) {
  if (options.confirm !== HERMES_SKILL_ROLLBACK_CONFIRMATION) {
    throw managerError(
      "HERMES_SKILL_ROLLBACK_CONFIRMATION_REQUIRED",
      `回滚 Skill 必须提供确认词 ${HERMES_SKILL_ROLLBACK_CONFIRMATION}`
    );
  }
  const receiptPath = resolve(requiredPath(options.receiptPath, "receiptPath"));
  const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  if (receipt?.status === "rolled_back") return { ...receipt, duplicate: true };
  if (receipt?.status !== "installed") {
    throw managerError("INSTALL_RECEIPT_NOT_ROLLBACKABLE", "安装回执不是可回滚状态");
  }
  assertRealProfileApproval(receipt.target_root, options.confirmRealProfile);
  const rollbackDirectory = join(receipt.backup_directory, "rolled-back-target");
  if (await pathExists(receipt.target_directory)) {
    if (await pathExists(rollbackDirectory)) {
      throw managerError("ROLLBACK_TARGET_BACKUP_EXISTS", "回滚目标备份已存在，拒绝覆盖");
    }
    await rename(receipt.target_directory, rollbackDirectory);
  }
  if (receipt.previous_target) {
    if (await pathExists(receipt.target_directory)) {
      throw managerError("ROLLBACK_TARGET_OCCUPIED", "目标目录已被占用，拒绝恢复旧版本");
    }
    await rename(receipt.previous_target, receipt.target_directory);
  }
  for (const item of receipt.moved_conflicts ?? []) {
    if (await pathExists(item.original)) {
      throw managerError("ROLLBACK_CONFLICT_TARGET_OCCUPIED", `冲突 Skill 原位置已被占用：${item.original}`);
    }
    if (await pathExists(item.backup)) {
      await mkdir(dirname(item.original), { recursive: true, mode: 0o700 });
      await rename(item.backup, item.original);
    }
  }
  const next = {
    ...receipt,
    status: "rolled_back",
    rolled_back_at: toIso(options.now ?? new Date()),
    rolled_back_target: await pathExists(rollbackDirectory) ? rollbackDirectory : null
  };
  await writePrivateJson(receiptPath, next);
  return structuredClone(next);
}

export function isRealHermesRoot(value) {
  return resolve(value) === resolve(join(homedir(), ".hermes/skills"));
}

export function parseSkillFrontmatter(value) {
  const match = String(value).match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return null;
  const output = {};
  for (const line of match[1].split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim();
    let valuePart = line.slice(separator + 1).trim();
    if ((valuePart.startsWith("\"") && valuePart.endsWith("\""))
      || (valuePart.startsWith("'") && valuePart.endsWith("'"))) {
      valuePart = valuePart.slice(1, -1);
    }
    output[key] = valuePart;
  }
  return output;
}

async function findSkillFiles(root, depth) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const output = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const path = join(root, entry.name);
    if (entry.isFile() && entry.name === "SKILL.md") output.push(path);
    else if (entry.isDirectory() && depth > 0) output.push(...await findSkillFiles(path, depth - 1));
  }
  return output;
}

function skillPackageDirectory(skillFile, installedRoot) {
  const directory = dirname(skillFile);
  if (!isWithin(installedRoot, directory)) {
    throw managerError("INSTALLED_SKILL_PATH_ESCAPE", `Skill 路径越界：${skillFile}`);
  }
  return directory;
}

function deduplicateConflictDirectories(conflicts) {
  const byDirectory = new Map();
  for (const conflict of conflicts) {
    const directory = resolve(conflict.package_directory);
    const current = byDirectory.get(directory);
    if (!current || conflict.reason === "manifest_conflict") byDirectory.set(directory, conflict);
  }
  return [...byDirectory.values()].sort((left, right) =>
    left.package_directory.localeCompare(right.package_directory)
  );
}

function minimalUniqueDirectories(values) {
  const sorted = [...new Set(values.map((value) => resolve(value)))]
    .sort((left, right) => left.length - right.length);
  return sorted.filter((candidate, index) =>
    !sorted.slice(0, index).some((parent) => isWithin(parent, candidate))
  );
}

function assertRealProfileApproval(targetRoot, confirmation) {
  if (isRealHermesRoot(targetRoot) && confirmation !== REAL_HERMES_PROFILE_CONFIRMATION) {
    throw managerError(
      "REAL_HERMES_PROFILE_APPROVAL_REQUIRED",
      `真实 Hermes profile 变更必须提供单独确认词 ${REAL_HERMES_PROFILE_CONFIRMATION}`
    );
  }
}

function assertSafeTargetRoot(targetRoot) {
  const resolved = resolve(targetRoot);
  if (resolved === resolve("/") || resolved === resolve(homedir())) {
    throw managerError("UNSAFE_INSTALL_TARGET", "拒绝使用过宽的安装目标目录");
  }
}

function resolveWithin(root, path) {
  const resolved = resolve(root, path);
  if (!isWithin(root, resolved)) throw managerError("PACKAGE_PATH_ESCAPE", `包路径越界：${path}`);
  return resolved;
}

function isWithin(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.startsWith(sep));
}

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function recoverFailedInstall(receipt) {
  const errors = [];
  const failedTarget = join(receipt.backup_directory, "failed-target");
  try {
    if (await pathExists(receipt.target_directory)) {
      if (await pathExists(failedTarget)) {
        errors.push("failed_target_backup_already_exists");
      } else {
        await rename(receipt.target_directory, failedTarget);
      }
    }
    if (receipt.previous_target
      && await pathExists(receipt.previous_target)
      && !await pathExists(receipt.target_directory)) {
      await rename(receipt.previous_target, receipt.target_directory);
    }
  } catch (error) {
    errors.push(`target_restore:${error.code ?? "unknown"}`);
  }
  for (const item of [...(receipt.moved_conflicts ?? [])].reverse()) {
    try {
      if (!await pathExists(item.original) && await pathExists(item.backup)) {
        await mkdir(dirname(item.original), { recursive: true, mode: 0o700 });
        await rename(item.backup, item.original);
      }
    } catch (error) {
      errors.push(`conflict_restore:${basename(item.original)}:${error.code ?? "unknown"}`);
    }
  }
  return errors;
}

async function writePrivateJson(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600
  });
}

function requiredPath(value, field) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${field} 不能为空`);
  return value;
}

function timestampToken(value) {
  return toIso(value).replace(/[-:.]/g, "").replace("T", "-").replace("Z", "Z");
}

function toIso(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间无效");
  return date.toISOString();
}

function finding(path, code) {
  return { path, code };
}

function uniqueFindings(values) {
  const seen = new Set();
  return values.filter((item) => {
    const key = `${item.path}/${item.code}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function managerError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
