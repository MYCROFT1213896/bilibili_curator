#!/usr/bin/env node

// 一次性脚本：生成词表嵌入，输出到 src/user-memory/taxonomy-embeddings.mjs。
// 用法：node scripts/generate-taxonomy-embeddings.mjs
// 首次运行会下载并缓存本地 multilingual-e5-small ONNX 模型；标签不会发送到外部 API。

import { writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONTENT_TYPES, CREATOR_STYLES, TOPICS } from "../src/recommendation-core/taxonomy.mjs";
import {
  createLocalEmbeddingClient,
  LOCAL_EMBEDDING_DIMENSIONS,
  LOCAL_EMBEDDING_MODEL
} from "../src/user-memory/local-embedding-client.mjs";

const EMBEDDING_MODEL = LOCAL_EMBEDDING_MODEL;
const EMBEDDING_DIMENSIONS = LOCAL_EMBEDDING_DIMENSIONS;
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputPath = resolve(projectRoot, "src/user-memory/taxonomy-embeddings.mjs");

const groups = {
  topics: TOPICS,
  content_types: CONTENT_TYPES,
  creator_styles: CREATOR_STYLES
};
const entries = Object.entries(groups).flatMap(([group, values]) =>
  values.map((label) => ({ group, label }))
);

const client = createLocalEmbeddingClient();
const vectors = validateEmbeddingResponse(
  await client.embed(entries.map(({ group, label }) => embeddingInput(group, label))),
  entries.length
);
const taxonomyEmbeddings = Object.fromEntries(Object.keys(groups).map((group) => [group, {}]));
for (let index = 0; index < entries.length; index += 1) {
  const { group, label } = entries[index];
  taxonomyEmbeddings[group][label] = vectors[index].map(roundFloat);
}

const source = [
  "// 此文件由 scripts/generate-taxonomy-embeddings.mjs 生成，请勿手工修改。",
  `export const TAXONOMY_EMBEDDING_MODEL = ${JSON.stringify(EMBEDDING_MODEL)};`,
  `export const TAXONOMY_EMBEDDING_DIMENSIONS = ${EMBEDDING_DIMENSIONS};`,
  "export const TAXONOMY_EMBEDDINGS_READY = true;",
  `export const TAXONOMY_EMBEDDINGS = ${JSON.stringify(taxonomyEmbeddings)};`,
  ""
].join("\n");

await writeFile(outputPath, source, { encoding: "utf8", mode: 0o644 });
console.log(`已生成 ${entries.length} 个词表嵌入：${outputPath}`);

function embeddingInput(group, label) {
  return `passage: ${label}`;
}

function validateEmbeddingResponse(vectors, expectedCount) {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new TypeError(`嵌入模型返回数量异常：期望 ${expectedCount}，实际 ${vectors?.length ?? 0}`);
  }
  return vectors.map((vector, expectedIndex) => {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      throw new TypeError(`嵌入向量 ${expectedIndex} 维度不是 ${EMBEDDING_DIMENSIONS}`);
    }
    if (vector.some((value) => !Number.isFinite(value))) {
      throw new TypeError(`嵌入向量 ${expectedIndex} 包含非有限数值`);
    }
    return vector;
  });
}

function roundFloat(value) {
  return Math.round(value * 100_000_000) / 100_000_000;
}
