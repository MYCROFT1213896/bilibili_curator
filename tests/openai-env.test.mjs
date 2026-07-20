import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { loadOpenAIEnv } from "../src/config/openai-env.mjs";

test("只从 .env 读取允许的大模型配置且不覆盖现有环境变量", async () => {
  const rootDir = await mkdtemp(resolve(tmpdir(), "openai-env-test-"));
  const original = Object.fromEntries(["OPENAI_API_KEY", "OPENAI_MODEL", "OPENAI_BASE_URL"].map((key) => [key, process.env[key]]));
  try {
    delete process.env.OPENAI_API_KEY;
    process.env.OPENAI_MODEL = "existing-model";
    delete process.env.OPENAI_BASE_URL;
    await writeFile(resolve(rootDir, ".env"), [
      "OPENAI_API_KEY='test-key-not-secret'",
      "OPENAI_MODEL=file-model",
      "OPENAI_BASE_URL=https://example.invalid/v1 # 注释",
      "UNRELATED_SECRET=must-not-load"
    ].join("\n"), "utf8");

    const result = await loadOpenAIEnv(rootDir);
    assert.deepEqual(result.keys.sort(), ["OPENAI_API_KEY", "OPENAI_BASE_URL"]);
    assert.equal(process.env.OPENAI_API_KEY, "test-key-not-secret");
    assert.equal(process.env.OPENAI_MODEL, "existing-model");
    assert.equal(process.env.OPENAI_BASE_URL, "https://example.invalid/v1");
    assert.equal(process.env.UNRELATED_SECRET, undefined);
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("没有 .env 时安全跳过", async () => {
  const rootDir = await mkdtemp(resolve(tmpdir(), "openai-env-empty-"));
  try {
    assert.deepEqual(await loadOpenAIEnv(rootDir), { loaded: false, keys: [] });
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
