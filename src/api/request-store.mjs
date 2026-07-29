import { chmod, mkdir, open, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const REQUEST_ID_PATTERN = /^req_[0-9A-Za-z-]{6,100}$/;

export class ApiRequestStore {
  constructor(rootDirectory) {
    this.rootDirectory = resolve(rootDirectory);
  }

  async read(requestId) {
    assertRequestId(requestId);
    try {
      return JSON.parse(await readFile(this.path(requestId), "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      if (error instanceof SyntaxError) {
        throw storeError("API_REQUEST_STATE_CORRUPT", `API 请求状态损坏：${requestId}`);
      }
      throw error;
    }
  }

  async create(record) {
    assertRequestId(record?.request_id);
    await mkdir(this.rootDirectory, { recursive: true, mode: 0o700 });
    await chmod(this.rootDirectory, 0o700);
    const path = this.path(record.request_id);
    let handle;
    try {
      handle = await open(path, "wx", 0o600);
      await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8");
      await handle.sync();
    } catch (error) {
      if (error.code === "EEXIST") {
        throw storeError("API_REQUEST_ALREADY_EXISTS", `request_id 已存在：${record.request_id}`);
      }
      throw error;
    } finally {
      await handle?.close();
    }
    return record;
  }

  path(requestId) {
    assertRequestId(requestId);
    return join(this.rootDirectory, `${requestId}.json`);
  }
}

function assertRequestId(value) {
  if (!REQUEST_ID_PATTERN.test(String(value ?? ""))) {
    throw storeError("INVALID_REQUEST_ID", "request_id 格式无效");
  }
}

function storeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
