import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { buildJointRecallSnapshot } from "../joint-curation/index.mjs";
import { loadDataAuthorization } from "../data-readiness/index.mjs";
import {
  HERMES_CRON_SPECS,
  parseHermesCronList
} from "../hermes-skill/index.mjs";
import {
  createEmptyFeedbackState,
  normalizeContentPool
} from "../recommendation-core/recommender.mjs";
import { loadDeploymentGate } from "./deployment-gate.mjs";
import { PRODUCTION_RUNTIME_VERSION } from "./runtime.mjs";
import { inspectRuntimeCompatibility } from "./versioning.mjs";

const execFileAsync = promisify(execFile);

export async function runProductionDoctor(runtime) {
  const checks = {};
  const errors = [];
  const warnings = [];

  checks.version = await inspectRuntimeCompatibility(
    runtime.rootDirectory,
    PRODUCTION_RUNTIME_VERSION
  );
  errors.push(...checks.version.errors);
  warnings.push(...checks.version.warnings);

  checks.git = await inspectGit(runtime.rootDirectory);
  if (!checks.git.task012_baseline_present) {
    errors.push({ code: "TASK012_BASELINE_MISSING" });
  }
  if (checks.git.dirty) warnings.push({ code: "WORKTREE_DIRTY" });

  checks.data = await inspectData(runtime);
  errors.push(...checks.data.errors);
  warnings.push(...checks.data.warnings);

  try {
    checks.permissions = await runtime.store.inspectPermissions();
    if (!checks.permissions.passed) errors.push({ code: "RUNTIME_PERMISSION_MISMATCH" });
  } catch (error) {
    checks.permissions = { passed: false, error_code: error.code ?? "PERMISSION_CHECK_FAILED" };
    errors.push({ code: checks.permissions.error_code });
  }

  const gateLoad = await loadDeploymentGate(runtime.gatePath);
  checks.deployment_gate = {
    configured: gateLoad.exists,
    mode: gateLoad.gate.mode,
    profile_formal_write_allowed: gateLoad.gate.profile_formal_write_allowed,
    content_formal_write_allowed: gateLoad.gate.content_formal_write_allowed,
    expires_at: gateLoad.gate.expires_at
  };
  if (!gateLoad.exists) warnings.push({ code: "FORMAL_WRITE_GATE_NOT_CONFIGURED" });

  const authorizationPath = process.env.BILIBILI_CURATOR_DATA_AUTHORIZATION_PATH
    ?? join(runtime.stateDirectory, "data-authorization.json");
  checks.data_authorization = await loadDataAuthorization(authorizationPath);
  if (!checks.data_authorization.active) {
    warnings.push({
      code: "DATA_AUTHORIZATION_NOT_ACTIVE",
      reason: checks.data_authorization.reason
    });
  }

  checks.hermes = await inspectHermes();
  if (!checks.hermes.available) warnings.push({ code: "HERMES_COMMAND_UNAVAILABLE" });

  checks.hermes_skill = await inspectHermesSkill();
  if (checks.hermes_skill.legacy_conflict) {
    warnings.push({
      code: "LEGACY_HERMES_SKILL_CONFLICT",
      paths: checks.hermes_skill.legacy_skills
        .filter((item) => item.installed)
        .map((item) => item.path)
    });
  }
  if (!checks.hermes_skill.vnext.ready) warnings.push({ code: "VNEXT_HERMES_SKILL_NOT_READY" });

  checks.schedule = await inspectSchedule();
  if (checks.schedule.conflicting_entries.length > 0) {
    warnings.push({
      code: "EXISTING_CURATOR_SCHEDULE_DETECTED",
      count: checks.schedule.conflicting_entries.length
    });
  }

  const runs = await runtime.store.listRuns();
  checks.runtime_state = {
    total_runs: runs.length,
    corrupt_runs: runs.filter((item) => item.status === "corrupt").length
  };
  if (checks.runtime_state.corrupt_runs > 0) {
    errors.push({ code: "CORRUPT_RUNTIME_STATE", count: checks.runtime_state.corrupt_runs });
  }

  return {
    schema_version: "1.0",
    command: "doctor",
    passed: errors.length === 0,
    ready_for_task015: errors.length === 0,
    ready_for_task016: errors.length === 0
      && checks.data_authorization.active
      && checks.hermes_skill.vnext.ready
      && !checks.hermes_skill.legacy_conflict
      && checks.schedule.vnext_jobs_ready,
    checks,
    errors,
    warnings
  };
}

async function inspectData(runtime) {
  const errors = [];
  const warnings = [];
  let profiles;
  let sceneCards;
  let contentPool;
  try {
    [profiles, sceneCards, contentPool] = await Promise.all([
      readJson(runtime.profilePath),
      readJson(runtime.scenePath),
      readJson(runtime.poolPath)
    ]);
  } catch (error) {
    return {
      passed: false,
      errors: [{ code: "DATA_FILE_UNAVAILABLE", detail: error.message }],
      warnings,
      files: {
        profile: runtime.profilePath,
        scene: runtime.scenePath,
        content_pool: runtime.poolPath
      }
    };
  }
  if (!Array.isArray(profiles) || profiles.length === 0) errors.push({ code: "PROFILE_DATA_EMPTY" });
  if (!Array.isArray(sceneCards) || sceneCards.length === 0) errors.push({ code: "SCENE_DATA_EMPTY" });
  let normalizedPool;
  try {
    normalizedPool = normalizeContentPool(contentPool);
  } catch (error) {
    errors.push({ code: "CONTENT_POOL_INVALID", detail: error.message });
  }
  const supply = [];
  if (profiles?.[0] && sceneCards && normalizedPool) {
    for (const scene of sceneCards) {
      try {
        const snapshot = buildJointRecallSnapshot({
          sceneCards,
          contentPool,
          sceneId: scene.scene_id,
          profile: profiles[0],
          feedbackState: createEmptyFeedbackState(profiles[0].profile_id),
          targetSize: 24,
          referenceTime: contentPool.generated_at
        });
        supply.push({
          scene_id: scene.scene_id,
          eligible_count: snapshot.eligible_count,
          candidate_count: snapshot.candidate_count,
          hard_constraint_violation_count: snapshot.hard_constraint_violation_count
        });
        if (snapshot.eligible_count === 0) {
          warnings.push({ code: "SCENE_SUPPLY_EMPTY", scene_id: scene.scene_id });
        }
        if (snapshot.hard_constraint_violation_count !== 0) {
          errors.push({ code: "HARD_CONSTRAINT_VIOLATION", scene_id: scene.scene_id });
        }
      } catch (error) {
        errors.push({ code: "SCENE_SUPPLY_CHECK_FAILED", scene_id: scene.scene_id, detail: error.message });
      }
    }
  }
  const fileModes = [];
  for (const path of [runtime.profilePath, runtime.scenePath, runtime.poolPath]) {
    try {
      fileModes.push({ path, mode: (await stat(path)).mode & 0o777 });
    } catch {
      // 已在读取错误中报告。
    }
  }
  return {
    passed: errors.length === 0,
    files: {
      profile: runtime.profilePath,
      scene: runtime.scenePath,
      content_pool: runtime.poolPath
    },
    counts: {
      profiles: profiles?.length ?? 0,
      scenes: sceneCards?.length ?? 0,
      content_items: normalizedPool?.items.length ?? 0
    },
    file_modes: fileModes,
    scene_supply: supply,
    errors,
    warnings
  };
}

async function inspectGit(rootDirectory) {
  const branch = await execText("git", ["branch", "--show-current"], rootDirectory);
  const commit = await execText("git", ["rev-parse", "HEAD"], rootDirectory);
  const status = await execText("git", ["status", "--short"], rootDirectory);
  let baselinePresent = true;
  try {
    await execFileAsync("git", ["merge-base", "--is-ancestor", "2baf3d9", "HEAD"], {
      cwd: rootDirectory
    });
  } catch {
    baselinePresent = false;
  }
  return {
    branch,
    commit,
    dirty: Boolean(status.trim()),
    task012_baseline_commit: "2baf3d9",
    task012_baseline_present: baselinePresent
  };
}

async function inspectHermes() {
  try {
    const { stdout, stderr } = await execFileAsync("hermes", ["--version"]);
    const text = `${stdout}\n${stderr}`.trim();
    const match = text.match(/Hermes Agent v([0-9.]+)/);
    return {
      available: true,
      version: match?.[1] ?? "unknown",
      tested_version: "0.19.0",
      exact_tested_version: match?.[1] === "0.19.0"
    };
  } catch (error) {
    return { available: false, error_code: error.code ?? "HERMES_COMMAND_FAILED" };
  }
}

async function inspectHermesSkill() {
  const skillsRoot = process.env.BILIBILI_CURATOR_HERMES_SKILLS_ROOT
    ?? join(homedir(), ".hermes/skills");
  const vnextPath = join(skillsRoot, "bilibili-curator-vnext/SKILL.md");
  const vnext = await inspectSkillFile(vnextPath, { expectedVersion: "0.1.0" });
  const legacyPaths = process.env.BILIBILI_CURATOR_HERMES_SKILL_PATH
    ? [process.env.BILIBILI_CURATOR_HERMES_SKILL_PATH]
    : [
        join(skillsRoot, "bilibili-personal-recommender/SKILL.md"),
        join(skillsRoot, "bilibili-content-pipeline/SKILL.md"),
        join(skillsRoot, "autonomous-ai-agents/bilibili-curator-qa/SKILL.md")
      ];
  const legacySkills = await Promise.all(
    legacyPaths.map((path) => inspectSkillFile(path))
  );
  return {
    installed: vnext.installed,
    path: vnext.path,
    uses_production_facade: vnext.uses_production_facade,
    legacy_direct_calls: vnext.legacy_direct_calls,
    vnext: {
      ...vnext,
      ready: vnext.installed === true
        && vnext.uses_production_facade
        && vnext.version === "0.1.0"
        && vnext.legacy_direct_calls.length === 0
        && !vnext.dangerous_extraction
    },
    legacy_skills: legacySkills,
    legacy_conflict: legacySkills.some((item) => item.installed === true)
  };
}

async function inspectSchedule() {
  let hermesJobs = [];
  let hermesAvailable = true;
  try {
    const { stdout } = await execFileAsync("hermes", ["cron", "list", "--all"]);
    hermesJobs = parseHermesCronList(stdout);
  } catch {
    hermesAvailable = false;
  }
  const expectedJobs = HERMES_CRON_SPECS.map((spec) => {
    const installed = hermesJobs.find((job) => job.name === spec.name);
    return {
      name: spec.name,
      expected_schedule: spec.schedule,
      installed: Boolean(installed),
      actual_schedule: installed?.schedule ?? null,
      matches: installed?.schedule === spec.schedule
    };
  });
  try {
    const { stdout } = await execFileAsync("crontab", ["-l"]);
    const lines = stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    return {
      available: true,
      hermes_cron_available: hermesAvailable,
      vnext_jobs: expectedJobs,
      vnext_jobs_ready: expectedJobs.every((item) => item.matches),
      total_entries: lines.length,
      conflicting_entries: lines
        .filter((line) => /bilibili|curator|hermes/i.test(line))
        .map((line) => createSafeScheduleSummary(line))
    };
  } catch (error) {
    return {
      available: error.code !== "ENOENT",
      hermes_cron_available: hermesAvailable,
      vnext_jobs: expectedJobs,
      vnext_jobs_ready: expectedJobs.every((item) => item.matches),
      total_entries: 0,
      conflicting_entries: [],
      note: error.code === "ENOENT" ? "crontab_unavailable" : "no_crontab_or_unreadable"
    };
  }
}

async function inspectSkillFile(path, options = {}) {
  try {
    const text = await readFile(path, "utf8");
    const version = text.match(/^version:\s*["']?([^"'\r\n]+)["']?\s*$/m)?.[1]?.trim() ?? null;
    const usesProductionFacade = text.includes("curator-runtime-cli.mjs")
      || text.includes("recommend start");
    const legacyDirectCalls = [
      "harness-cli.mjs",
      "orchestration-cli.mjs",
      "joint-curation-cli.mjs"
    ].filter((name) => text.includes(name));
    const dangerousExtraction = [
      /browser_cookie3/i,
      /\b(?:DedeUserID|SESSDATA|bili_jct)\b/,
      /\bcurl\b[^\n]*(?:\s-b\s|\s--cookie(?:\s|=))/i
    ].some((pattern) => pattern.test(text));
    return {
      installed: true,
      path,
      version,
      expected_version: options.expectedVersion ?? null,
      uses_production_facade: usesProductionFacade,
      legacy_direct_calls: legacyDirectCalls,
      dangerous_extraction: dangerousExtraction
    };
  } catch (error) {
    if (error.code === "ENOENT") {
      return {
        installed: false,
        path,
        version: null,
        expected_version: options.expectedVersion ?? null,
        uses_production_facade: false,
        legacy_direct_calls: [],
        dangerous_extraction: false
      };
    }
    return {
      installed: null,
      path,
      version: null,
      expected_version: options.expectedVersion ?? null,
      uses_production_facade: false,
      legacy_direct_calls: [],
      dangerous_extraction: null,
      error_code: error.code ?? "SKILL_INSPECTION_FAILED"
    };
  }
}

function createSafeScheduleSummary(line) {
  const parts = line.split(/\s+/);
  return {
    schedule: parts.slice(0, 5).join(" "),
    command_fingerprint: createFingerprint(parts.slice(5).join(" "))
  };
}

function createFingerprint(value) {
  let hash = 2166136261;
  for (const character of value) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return `fnv1a-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

async function execText(command, args, cwd) {
  try {
    const { stdout } = await execFileAsync(command, args, { cwd });
    return stdout.trim();
  } catch {
    return "unknown";
  }
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}
