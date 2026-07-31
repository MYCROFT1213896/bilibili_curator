import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  stat,
  unlink
} from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { hostError } from "./errors.mjs";

export const HOST_STATE_VERSION = "1.0.0";
export const HOST_RECORD_SCHEMA_VERSION = "host-record.v1";

export const HOST_STATE_DIRECTORIES = Object.freeze([
  "behavior",
  "profiles",
  "scenes",
  "scenes/presets",
  "content",
  "selections",
  "queues",
  "feedback",
  "settings",
  "settings/versions",
  "jobs",
  "locks"
]);

const LOCK_STALE_MS = 10 * 60_000;

export class HostStateStore {
  constructor(rootDirectory, options = {}) {
    if (!rootDirectory) throw hostError("HOST_STATE_PATH_INVALID", "宿主状态根目录不能为空");
    this.rootDirectory = resolve(rootDirectory);
    this.clock = options.clock ?? (() => new Date());
  }

  async initialize() {
    let created = false;
    try {
      const details = await stat(this.rootDirectory);
      if (!details.isDirectory()) {
        throw hostError("HOST_STATE_PATH_INVALID", "宿主状态根路径不是目录");
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await mkdir(this.rootDirectory, { recursive: true, mode: 0o700 });
      created = true;
    }

    if (created) {
      await this.#createDirectories();
      await this.#createVersionFile();
    } else {
      await this.assertCompatibleVersion();
      await this.#createDirectories();
    }
    await this.assertSecurePermissions();
    return { state_version: HOST_STATE_VERSION, created };
  }

  async assertCompatibleVersion() {
    let value;
    try {
      value = (await readFile(join(this.rootDirectory, "VERSION"), "utf8")).trim();
    } catch (error) {
      if (error.code === "ENOENT") {
        throw hostError(
          "HOST_STATE_VERSION_INCOMPATIBLE",
          "宿主状态缺少 VERSION，拒绝猜测或就地升级"
        );
      }
      throw error;
    }
    if (value !== HOST_STATE_VERSION) {
      throw hostError(
        "HOST_STATE_VERSION_INCOMPATIBLE",
        "宿主状态版本与当前工具不兼容",
        { details: { expected_version: HOST_STATE_VERSION } }
      );
    }
    return value;
  }

  async readRecord(relativePath, options = {}) {
    await this.initialize();
    const path = this.pathFor(relativePath);
    try {
      return { value: await readEnvelope(path), recovered_from_previous: false };
    } catch (primaryError) {
      if (primaryError.code === "ENOENT" && options.allowMissing === true) {
        return { value: null, recovered_from_previous: false };
      }
      if (options.recover === false || primaryError.code === "ENOENT") throw primaryError;
      try {
        return {
          value: await readEnvelope(`${path}.previous.json`),
          recovered_from_previous: true,
          primary_error_code: primaryError.code ?? "HOST_STATE_CORRUPT"
        };
      } catch {
        throw hostError("HOST_STATE_CORRUPT", "宿主状态损坏且没有可恢复快照");
      }
    }
  }

  async writeRecord(relativePath, value, options = {}) {
    await this.initialize();
    const path = this.pathFor(relativePath);
    const previousPath = `${path}.previous.json`;
    const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
    let handle;
    if (options.preservePrevious !== false) {
      try {
        await readEnvelope(path);
        await copyFile(path, previousPath);
        await chmod(previousPath, 0o600);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    try {
      handle = await open(temporaryPath, "wx", 0o600);
      await handle.writeFile(serializeEnvelope(value), "utf8");
      await handle.sync();
      await handle.close();
      handle = null;
      await rename(temporaryPath, path);
      await chmod(path, 0o600);
    } catch (error) {
      await handle?.close().catch(() => {});
      await unlink(temporaryPath).catch(() => {});
      throw error;
    }
    return structuredClone(value);
  }

  async writeImmutableRecord(relativePath, value) {
    await this.initialize();
    const path = this.pathFor(relativePath);
    let handle;
    try {
      handle = await open(path, "wx", 0o600);
      await handle.writeFile(serializeEnvelope(value), "utf8");
      await handle.sync();
    } catch (error) {
      if (error.code === "EEXIST") {
        throw hostError("HOST_STATE_VERSION_EXISTS", "目标状态版本已经存在");
      }
      throw error;
    } finally {
      await handle?.close();
    }
    return structuredClone(value);
  }

  async removeRecord(relativePath) {
    await this.initialize();
    const path = this.pathFor(relativePath);
    let removed = false;
    for (const target of [path, `${path}.previous.json`]) {
      try {
        await unlink(target);
        removed = true;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    return removed;
  }

  async listRecordNames(relativeDirectory) {
    await this.initialize();
    const directory = this.pathFor(relativeDirectory);
    return (await readdir(directory))
      .filter((name) => name.endsWith(".json") && !name.endsWith(".previous.json"))
      .sort();
  }

  async withLock(lockKey, operation) {
    await this.initialize();
    const normalizedKey = safeLockKey(lockKey);
    const lockPath = this.pathFor(`locks/${normalizedKey}.lock`);
    await removeStaleLock(lockPath);
    let handle;
    try {
      handle = await open(lockPath, "wx", 0o600);
      await handle.writeFile(`${JSON.stringify({ acquired_at: toIso(this.clock()) })}\n`, "utf8");
      await handle.sync();
    } catch (error) {
      if (error.code === "EEXIST") throw hostError("HOST_STATE_BUSY", "对应宿主状态正在被另一个进程修改");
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
    const directories = [".", ...HOST_STATE_DIRECTORIES];
    const badDirectories = [];
    for (const item of directories) {
      const mode = (await stat(item === "." ? this.rootDirectory : this.pathFor(item))).mode & 0o777;
      if (mode !== 0o700) badDirectories.push(item);
    }
    const files = await collectPrivateFiles(this.rootDirectory);
    const badFileCount = files.filter((item) => item.mode !== 0o600).length;
    return {
      passed: badDirectories.length === 0 && badFileCount === 0,
      directory_count: directories.length,
      file_count: files.length,
      bad_directory_count: badDirectories.length,
      bad_file_count: badFileCount
    };
  }

  async assertSecurePermissions() {
    const directories = [".", ...HOST_STATE_DIRECTORIES];
    for (const item of directories) {
      const path = item === "." ? this.rootDirectory : this.pathFor(item);
      const mode = (await stat(path)).mode & 0o777;
      if (mode !== 0o700) {
        throw hostError("HOST_STATE_PERMISSION_MISMATCH", "宿主私有目录权限必须为 0700");
      }
    }
    const versionMode = (await stat(join(this.rootDirectory, "VERSION"))).mode & 0o777;
    if (versionMode !== 0o600) {
      throw hostError("HOST_STATE_PERMISSION_MISMATCH", "宿主 VERSION 权限必须为 0600");
    }
    const files = await collectPrivateFiles(this.rootDirectory);
    if (files.some((item) => item.mode !== 0o600)) {
      throw hostError("HOST_STATE_PERMISSION_MISMATCH", "宿主私有文件权限必须为 0600");
    }
  }

  pathFor(relativePath) {
    const text = String(relativePath ?? "");
    if (!text || isAbsolute(text) || text.includes("\0")) {
      throw hostError("HOST_STATE_PATH_INVALID", "宿主状态相对路径无效");
    }
    const path = resolve(this.rootDirectory, text);
    const back = relative(this.rootDirectory, path);
    if (!back || back === ".." || back.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) {
      throw hostError("HOST_STATE_PATH_INVALID", "宿主状态路径越过私有根目录");
    }
    return path;
  }

  async #createDirectories() {
    for (const directory of HOST_STATE_DIRECTORIES) {
      await mkdir(join(this.rootDirectory, directory), { recursive: true, mode: 0o700 });
    }
  }

  async #createVersionFile() {
    const path = join(this.rootDirectory, "VERSION");
    let handle;
    try {
      handle = await open(path, "wx", 0o600);
      await handle.writeFile(`${HOST_STATE_VERSION}\n`, "utf8");
      await handle.sync();
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    } finally {
      await handle?.close();
    }
  }
}

export function checksumValue(value) {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${stableStringify(value[key])}`
    ).join(",")}}`;
  }
  return JSON.stringify(value);
}

function serializeEnvelope(value) {
  const payload = structuredClone(value);
  return `${JSON.stringify({
    schema_version: HOST_RECORD_SCHEMA_VERSION,
    checksum: checksumValue(payload),
    payload
  }, null, 2)}\n`;
}

async function readEnvelope(path) {
  let value;
  try {
    value = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") throw error;
    throw hostError("HOST_STATE_CORRUPT", "宿主状态不是合法 JSON", { cause: error });
  }
  if (value?.schema_version !== HOST_RECORD_SCHEMA_VERSION || !Object.hasOwn(value, "payload")) {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "宿主记录 Schema 不兼容");
  }
  if (value.checksum !== checksumValue(value.payload)) {
    throw hostError("HOST_STATE_CHECKSUM_MISMATCH", "宿主记录校验和不匹配");
  }
  return structuredClone(value.payload);
}

async function collectPrivateFiles(rootDirectory) {
  const output = [];
  const pending = [rootDirectory];
  while (pending.length > 0) {
    const directory = pending.pop();
    for (const name of await readdir(directory)) {
      const path = join(directory, name);
      const details = await stat(path);
      if (details.isDirectory()) pending.push(path);
      else output.push({ mode: details.mode & 0o777 });
    }
  }
  return output;
}

async function removeStaleLock(path) {
  try {
    const details = await stat(path);
    if (Date.now() - details.mtimeMs > LOCK_STALE_MS) await unlink(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function safeLockKey(value) {
  const text = String(value ?? "");
  if (!/^[0-9A-Za-z_-]{1,120}$/.test(text)) {
    throw hostError("HOST_LOCK_KEY_INVALID", "宿主锁标识格式无效");
  }
  return text;
}

function toIso(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw hostError("HOST_TIME_INVALID", "时间格式无效");
  return date.toISOString();
}
