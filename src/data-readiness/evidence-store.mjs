import {
  chmod,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { validateBehaviorEvidenceBatch } from "./behavior-evidence.mjs";

export const DELETE_PROFILE_EVIDENCE_CONFIRMATION = "DELETE_CURATOR_PROFILE_EVIDENCE";

export class BehaviorEvidenceStore {
  constructor(rootDirectory) {
    this.rootDirectory = resolve(rootDirectory);
  }

  async initialize() {
    await mkdir(this.rootDirectory, { recursive: true, mode: 0o700 });
    await chmod(this.rootDirectory, 0o700);
  }

  async write(batch) {
    assertBatch(batch);
    await this.initialize();
    const path = this.pathFor(batch.batch_id);
    const temporaryPath = `${path}.${process.pid}.tmp`;
    try {
      await writeFile(temporaryPath, `${JSON.stringify(batch, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600
      });
      await rename(temporaryPath, path);
      await chmod(path, 0o600);
    } catch (error) {
      await unlink(temporaryPath).catch(() => {});
      throw error;
    }
    return { path, batch: structuredClone(batch) };
  }

  async read(batchId) {
    assertBatchId(batchId);
    const path = this.pathFor(batchId);
    let batch;
    try {
      batch = JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") throw storeError("EVIDENCE_BATCH_NOT_FOUND", `找不到行为证据包：${batchId}`);
      throw storeError("EVIDENCE_BATCH_CORRUPT", `行为证据包不可读：${batchId}`);
    }
    assertBatch(batch);
    return structuredClone(batch);
  }

  async list() {
    await this.initialize();
    const values = [];
    for (const name of (await readdir(this.rootDirectory)).sort()) {
      if (!/^behavior_[a-f0-9]{24}\.json$/.test(name)) continue;
      try {
        const batch = await this.read(name.slice(0, -5));
        values.push({
          batch_id: batch.batch_id,
          profile_id: batch.profile_id,
          generated_at: batch.generated_at,
          evidence_count: batch.evidence.length,
          follow_relationship_count: batch.creator_relationships?.length ?? 0
        });
      } catch (error) {
        values.push({ batch_id: name.slice(0, -5), status: "corrupt", error_code: error.code });
      }
    }
    return values;
  }

  async deletionPreview(profileId) {
    const normalized = String(profileId ?? "").trim();
    if (!normalized) throw new TypeError("删除预览必须提供 profileId");
    const matches = (await this.list()).filter((item) => item.profile_id === normalized);
    return {
      profile_id: normalized,
      batch_ids: matches.map((item) => item.batch_id),
      files: matches.map((item) => this.pathFor(item.batch_id))
    };
  }

  async deleteForProfile(profileId, options = {}) {
    const preview = await this.deletionPreview(profileId);
    if (options.confirm !== DELETE_PROFILE_EVIDENCE_CONFIRMATION) {
      throw storeError(
        "EVIDENCE_DELETE_CONFIRMATION_REQUIRED",
        `删除行为证据必须提供确认词 ${DELETE_PROFILE_EVIDENCE_CONFIRMATION}`
      );
    }
    for (const path of preview.files) {
      await unlink(path).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    return { ...preview, deleted: true };
  }

  async inspectPermissions() {
    await this.initialize();
    const directoryMode = (await stat(this.rootDirectory)).mode & 0o777;
    const files = [];
    for (const name of await readdir(this.rootDirectory)) {
      if (!name.endsWith(".json")) continue;
      const path = join(this.rootDirectory, name);
      files.push({ path, mode: (await stat(path)).mode & 0o777 });
    }
    return {
      directory: { path: this.rootDirectory, mode: directoryMode },
      files,
      passed: directoryMode === 0o700 && files.every((item) => item.mode === 0o600)
    };
  }

  pathFor(batchId) {
    assertBatchId(batchId);
    return join(this.rootDirectory, `${batchId}.json`);
  }
}

function assertBatch(value) {
  const errors = validateBehaviorEvidenceBatch(value);
  if (errors.length > 0) {
    throw storeError(
      "INVALID_BEHAVIOR_EVIDENCE_BATCH",
      `行为证据包无效：${errors[0].path}/${errors[0].code}`
    );
  }
}

function assertBatchId(value) {
  if (!/^behavior_[a-f0-9]{24}$/.test(value ?? "")) {
    throw new TypeError("batchId 格式无效");
  }
}

function storeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
