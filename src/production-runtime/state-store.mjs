import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { validateHermesPayloadSafety } from "../hermes-contracts/index.mjs";

export const PRODUCTION_STATE_SCHEMA_VERSION = "1.0";
export const DEFAULT_RUN_RETENTION_DAYS = 30;

const RUN_ID_PATTERN = /^run_[0-9A-Za-z-]{6,100}$/;
const LOCK_STALE_MS = 10 * 60_000;

export class ProductionStateStore {
  constructor(rootDirectory) {
    this.rootDirectory = resolve(rootDirectory);
    this.runsDirectory = join(this.rootDirectory, "runs");
    this.locksDirectory = join(this.rootDirectory, "locks");
  }

  async initialize() {
    await mkdir(this.rootDirectory, { recursive: true, mode: 0o700 });
    await mkdir(this.runsDirectory, { recursive: true, mode: 0o700 });
    await mkdir(this.locksDirectory, { recursive: true, mode: 0o700 });
  }

  async createRun(state) {
    assertRunId(state?.run_id);
    await this.initialize();
    await this.assertSecureDirectories();
    const path = this.runPath(state.run_id);
    let handle;
    try {
      handle = await open(path, "wx", 0o600);
      await handle.writeFile(serializeEnvelope(state), "utf8");
      await handle.sync();
    } catch (error) {
      if (error.code === "EEXIST") throw stateError("RUN_ALREADY_EXISTS", `run_id 已存在：${state.run_id}`);
      throw error;
    } finally {
      await handle?.close();
    }
    return state;
  }

  async saveRun(state) {
    assertRunId(state?.run_id);
    assertStateSafe(state);
    await this.initialize();
    await this.assertSecureDirectories();
    const path = this.runPath(state.run_id);
    const temporaryPath = `${path}.${process.pid}.tmp`;
    const previousPath = this.previousRunPath(state.run_id);
    try {
      await readEnvelope(path);
      await copyFile(path, previousPath);
      await chmod(previousPath, 0o600);
    } catch (error) {
      if (error.code === "ENOENT") {
        // 首次保存没有旧快照。
      } else if (!["STATE_SCHEMA_MISMATCH", "STATE_CHECKSUM_MISMATCH", "STATE_CORRUPT"].includes(error.code)) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    try {
      await writeFile(temporaryPath, serializeEnvelope(state), { encoding: "utf8", mode: 0o600 });
      await rename(temporaryPath, path);
      await chmod(path, 0o600);
    } catch (error) {
      await unlink(temporaryPath).catch(() => {});
      throw error;
    }
    return state;
  }

  async readRun(runId) {
    assertRunId(runId);
    try {
      return await readEnvelope(this.runPath(runId));
    } catch (primaryError) {
      if (primaryError.code === "ENOENT") {
        throw stateError("RUN_NOT_FOUND", `找不到 run_id：${runId}`);
      }
      try {
        const recovered = await readEnvelope(this.previousRunPath(runId));
        return {
          ...recovered,
          recovery: {
            recovered_from_previous_snapshot: true,
            primary_error_code: primaryError.code ?? "STATE_CORRUPT"
          }
        };
      } catch {
        throw stateError("STATE_CORRUPT", `运行状态损坏且没有可恢复快照：${runId}`);
      }
    }
  }

  async listRuns() {
    await this.initialize();
    const names = (await readdir(this.runsDirectory))
      .filter((name) => name.endsWith(".json") && !name.endsWith(".previous.json"))
      .sort();
    const runs = [];
    for (const name of names) {
      const runId = name.slice(0, -5);
      if (!RUN_ID_PATTERN.test(runId)) continue;
      try {
        const state = await this.readRun(runId);
        runs.push({
          run_id: runId,
          status: state.pending_action ? "awaiting_hermes" : state.status,
          stage: state.stage,
          created_at: state.created_at,
          updated_at: state.updated_at,
          profile_id: state.profile_id
        });
      } catch (error) {
        runs.push({ run_id: runId, status: "corrupt", error_code: error.code ?? "STATE_CORRUPT" });
      }
    }
    return runs;
  }

  async withRunLock(runId, operation) {
    assertRunId(runId);
    await this.initialize();
    await this.assertSecureDirectories();
    const lockPath = join(this.locksDirectory, `${runId}.lock`);
    await removeStaleLock(lockPath);
    let handle;
    try {
      handle = await open(lockPath, "wx", 0o600);
      await handle.writeFile(`${JSON.stringify({ pid: process.pid, acquired_at: new Date().toISOString() })}\n`);
      await handle.sync();
    } catch (error) {
      if (error.code === "EEXIST") throw stateError("RUN_BUSY", `运行正在由另一个进程推进：${runId}`);
      throw error;
    } finally {
      await handle?.close();
    }
    try {
      return await operation();
    } finally {
      await unlink(lockPath).catch(() => {});
    }
  }

  async inspectPermissions() {
    await this.initialize();
    const paths = [this.rootDirectory, this.runsDirectory, this.locksDirectory];
    const directoryModes = [];
    for (const path of paths) {
      directoryModes.push({ path, mode: (await stat(path)).mode & 0o777 });
    }
    const runModes = [];
    for (const name of await readdir(this.runsDirectory)) {
      if (!name.endsWith(".json")) continue;
      const path = join(this.runsDirectory, name);
      runModes.push({ path, mode: (await stat(path)).mode & 0o777 });
    }
    return {
      directories: directoryModes,
      run_files: runModes,
      passed: directoryModes.every((item) => item.mode === 0o700)
        && runModes.every((item) => item.mode === 0o600)
    };
  }

  async assertSecureDirectories() {
    const result = await inspectDirectoryModes([
      this.rootDirectory,
      this.runsDirectory,
      this.locksDirectory
    ]);
    const unsafe = result.find((item) => item.mode !== 0o700);
    if (unsafe) {
      throw stateError(
        "RUNTIME_PERMISSION_MISMATCH",
        `运行目录权限必须为 0700：${unsafe.path}`
      );
    }
  }

  async cleanup(options = {}) {
    const now = new Date(options.now ?? new Date());
    if (Number.isNaN(now.getTime())) throw new TypeError("cleanup now 无效");
    const retentionDays = Number.isInteger(options.retentionDays)
      ? options.retentionDays
      : DEFAULT_RUN_RETENTION_DAYS;
    if (retentionDays < 1) throw new TypeError("retentionDays 必须至少为 1");
    const cutoff = now.getTime() - retentionDays * 86_400_000;
    const runs = await this.listRuns();
    const targets = runs.filter((item) => {
      if (!["completed", "degraded", "failed", "cancelled", "corrupt"].includes(item.status)) return false;
      const timestamp = Date.parse(item.updated_at ?? item.created_at ?? "");
      return Number.isFinite(timestamp) && timestamp < cutoff;
    });
    const preview = {
      retention_days: retentionDays,
      cutoff_at: new Date(cutoff).toISOString(),
      run_ids: targets.map((item) => item.run_id),
      files: targets.flatMap((item) => [
        this.runPath(item.run_id),
        this.previousRunPath(item.run_id)
      ])
    };
    if (options.execute !== true) return { executed: false, ...preview };
    if (options.confirm !== "DELETE_EXPIRED_RUNS") {
      throw stateError("CLEANUP_CONFIRMATION_REQUIRED", "执行清理必须提供确认词 DELETE_EXPIRED_RUNS");
    }
    for (const path of preview.files) await unlink(path).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    return { executed: true, ...preview };
  }

  runPath(runId) {
    assertRunId(runId);
    return join(this.runsDirectory, `${runId}.json`);
  }

  previousRunPath(runId) {
    assertRunId(runId);
    return join(this.runsDirectory, `${runId}.previous.json`);
  }
}

async function inspectDirectoryModes(paths) {
  const output = [];
  for (const path of paths) output.push({ path, mode: (await stat(path)).mode & 0o777 });
  return output;
}

export function checksumValue(value) {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function serializeEnvelope(state) {
  assertStateSafe(state);
  const payload = structuredClone(state);
  return `${JSON.stringify({
    schema_version: PRODUCTION_STATE_SCHEMA_VERSION,
    checksum: checksumValue(payload),
    payload
  }, null, 2)}\n`;
}

async function readEnvelope(path) {
  const value = JSON.parse(await readFile(path, "utf8"));
  if (value?.schema_version !== PRODUCTION_STATE_SCHEMA_VERSION || !value?.payload) {
    throw stateError("STATE_SCHEMA_MISMATCH", "运行状态版本不匹配");
  }
  if (value.checksum !== checksumValue(value.payload)) {
    throw stateError("STATE_CHECKSUM_MISMATCH", "运行状态校验和不匹配");
  }
  assertStateSafe(value.payload);
  return value.payload;
}

function assertStateSafe(state) {
  const findings = validateHermesPayloadSafety(state)
    .filter((item) => !isAllowedAggregateCount(state, item.path));
  if (findings.length > 0) {
    const first = findings[0];
    throw stateError("SENSITIVE_STATE_REJECTED", `运行状态包含禁止字段：${first.path}/${first.code}`);
  }
}

function isAllowedAggregateCount(state, path) {
  const allowed = new Map([
    [
      "$.profile_preview.profile.profile_metadata.watch_history_count",
      state?.profile_preview?.profile?.profile_metadata?.watch_history_count
    ],
    [
      "$.recall.snapshot.profile.profile_metadata.watch_history_count",
      state?.recall?.snapshot?.profile?.profile_metadata?.watch_history_count
    ]
  ]);
  const value = allowed.get(path);
  return Number.isInteger(value) && value >= 0;
}

async function removeStaleLock(path) {
  try {
    const details = await stat(path);
    if (Date.now() - details.mtimeMs > LOCK_STALE_MS) await unlink(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function assertRunId(value) {
  if (!RUN_ID_PATTERN.test(String(value ?? ""))) throw new TypeError("run_id 格式无效");
}

function stateError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
