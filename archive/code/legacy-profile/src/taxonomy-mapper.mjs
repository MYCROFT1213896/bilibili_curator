import { CONTENT_TYPES, CREATOR_STYLES, isTaxonomyValue, TOPICS } from "../recommendation-core/taxonomy.mjs";
import { createLocalEmbeddingClient } from "./local-embedding-client.mjs";
import {
  TAXONOMY_EMBEDDING_DIMENSIONS,
  TAXONOMY_EMBEDDING_MODEL,
  TAXONOMY_EMBEDDINGS,
  TAXONOMY_EMBEDDINGS_READY
} from "./taxonomy-embeddings.mjs";

const GROUPS = Object.freeze(["topics", "content_types", "creator_styles"]);
const LIMITS = Object.freeze({ topics: 4, content_types: 3, creator_styles: 2 });
const DEFAULTS = Object.freeze({
  topics: "兴趣探索",
  content_types: "人声杂谈",
  creator_styles: "平实叙述"
});
const VOCABULARIES = Object.freeze({
  topics: TOPICS,
  content_types: CONTENT_TYPES,
  creator_styles: CREATOR_STYLES
});

export async function normalizeTags(freeTags, options = {}) {
  const input = new Map([["single", freeTags]]);
  const output = await normalizeFreeTagsBatch(input, options);
  return output.get("single");
}

export async function normalizeFreeTagsBatch(taggedBatch, options = {}) {
  const adapter = adaptBatch(taggedBatch);
  if (adapter.entries.length === 0) return adapter.restore([]);

  const threshold = clampThreshold(options.threshold ?? 0.4);
  const embeddings = options.taxonomyEmbeddings ?? TAXONOMY_EMBEDDINGS;
  const prepared = adapter.entries.map(([key, tags]) => [key, sanitizeFreeTags(tags)]);
  const requests = collectEmbeddingRequests(prepared);
  if (requests.length === 0) {
    return adapter.restore(prepared.map(([key, tags]) => [key, fallbackNormalize(tags)]));
  }
  const embeddingsReady = options.taxonomyEmbeddings
    ? hasCompleteTaxonomyEmbeddings(embeddings)
    : TAXONOMY_EMBEDDINGS_READY && hasCompleteTaxonomyEmbeddings(embeddings);

  if (!embeddingsReady) {
    options.onFallback?.("taxonomy_embeddings_unavailable");
    options.logger?.("词表预计算嵌入尚未就绪，已使用离线字符串降级映射");
    return adapter.restore(prepared.map(([key, tags]) => [key, fallbackNormalize(tags)]));
  }

  let queryVectors;
  try {
    queryVectors = await requestEmbeddings(options.client, requests.map(({ group, tag }) => embeddingInput(group, tag)));
    validateQueryVectors(queryVectors, requests.length, vectorDimensions(embeddings));
  } catch (error) {
    options.onFallback?.("embedding_request_failed");
    options.logger?.(`自由标签嵌入失败，已使用离线字符串降级映射：${safeMessage(error)}`);
    return adapter.restore(prepared.map(([key, tags]) => [key, fallbackNormalize(tags)]));
  }

  const normalizedByRequest = new Map();
  for (let index = 0; index < requests.length; index += 1) {
    const request = requests[index];
    normalizedByRequest.set(request.key, nearestTaxonomyValue(
      queryVectors[index], request.group, embeddings, threshold
    ));
  }

  const normalized = prepared.map(([key, tags]) => {
    const result = {};
    for (const group of GROUPS) {
      const mapped = [];
      for (const tag of tags[group]) {
        const exact = directTaxonomyMatch(group, tag);
        const value = exact ?? normalizedByRequest.get(requestKey(group, tag));
        if (value && !mapped.includes(value)) mapped.push(value);
      }
      const fallback = fallbackNormalize({ ...tags, [group]: tags[group] });
      result[group] = (mapped.length ? mapped : fallback[group]).slice(0, LIMITS[group]);
    }
    return [key, result];
  });
  return adapter.restore(normalized);
}

export function fallbackNormalize(freeTags) {
  const sanitized = sanitizeFreeTags(freeTags);
  return Object.fromEntries(GROUPS.map((group) => {
    const matches = [];
    for (const tag of sanitized[group]) {
      const match = directTaxonomyMatch(group, tag);
      if (match && !matches.includes(match)) matches.push(match);
    }
    return [group, (matches.length ? matches : [DEFAULTS[group]]).slice(0, LIMITS[group])];
  }));
}

export function cosineSimilarity(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length === 0 || left.length !== right.length) return -1;
  let dotProduct = 0;
  let leftMagnitude = 0;
  let rightMagnitude = 0;
  for (let index = 0; index < left.length; index += 1) {
    const leftValue = Number(left[index]);
    const rightValue = Number(right[index]);
    if (!Number.isFinite(leftValue) || !Number.isFinite(rightValue)) return -1;
    dotProduct += leftValue * rightValue;
    leftMagnitude += leftValue * leftValue;
    rightMagnitude += rightValue * rightValue;
  }
  if (leftMagnitude === 0 || rightMagnitude === 0) return -1;
  return dotProduct / (Math.sqrt(leftMagnitude) * Math.sqrt(rightMagnitude));
}

function adaptBatch(taggedBatch) {
  if (taggedBatch instanceof Map) {
    return {
      entries: [...taggedBatch.entries()],
      restore: (entries) => new Map(entries)
    };
  }
  if (Array.isArray(taggedBatch)) {
    return {
      entries: taggedBatch.map((item, index) => [index, item?.tags]),
      restore: (entries) => {
        const byIndex = new Map(entries);
        return taggedBatch.map((item, index) => ({ ...item, tags: byIndex.get(index) }));
      }
    };
  }
  throw new TypeError("taggedBatch 必须是 Map 或 { event, tags }[]");
}

function sanitizeFreeTags(tags) {
  return Object.fromEntries(GROUPS.map((group) => {
    const values = Array.isArray(tags?.[group]) ? tags[group] : [];
    const cleaned = values
      .filter((value) => typeof value === "string" && value.trim())
      .map((value) => value.trim().slice(0, 20));
    return [group, [...new Set(cleaned)].slice(0, LIMITS[group])];
  }));
}

function collectEmbeddingRequests(entries) {
  const requests = new Map();
  for (const [, tags] of entries) {
    for (const group of GROUPS) {
      for (const tag of tags[group]) {
        if (directTaxonomyMatch(group, tag)) continue;
        const key = requestKey(group, tag);
        if (!requests.has(key)) requests.set(key, { key, group, tag });
      }
    }
  }
  return [...requests.values()];
}

async function requestEmbeddings(client, inputs) {
  const activeClient = client ?? createLocalEmbeddingClient();
  const request = {
    model: TAXONOMY_EMBEDDING_MODEL,
    dimensions: TAXONOMY_EMBEDDING_DIMENSIONS,
    input: inputs,
    encoding_format: "float"
  };
  let response;
  if (typeof activeClient.embed === "function") response = await activeClient.embed(inputs, request);
  else if (typeof activeClient.createEmbeddings === "function") response = await activeClient.createEmbeddings(request);
  else if (typeof activeClient.embeddings?.create === "function") response = await activeClient.embeddings.create(request);
  else throw new TypeError("嵌入客户端缺少 embed/createEmbeddings/embeddings.create 方法");
  return extractVectors(response);
}

function extractVectors(response) {
  if (Array.isArray(response) && response.every(Array.isArray)) return response;
  if (Array.isArray(response?.embeddings)) return response.embeddings;
  if (Array.isArray(response?.data)) {
    return [...response.data]
      .sort((left, right) => (left.index ?? 0) - (right.index ?? 0))
      .map((item) => item.embedding);
  }
  throw new TypeError("嵌入响应缺少向量数组");
}

function nearestTaxonomyValue(vector, group, embeddings, threshold) {
  let nearest = null;
  let maximum = -1;
  for (const [label, candidate] of Object.entries(embeddings[group] ?? {})) {
    const similarity = cosineSimilarity(vector, candidate);
    if (similarity > maximum) {
      maximum = similarity;
      nearest = label;
    }
  }
  // 正常情况只接受阈值以上的结果；整组没有候选时，调用方再使用离线兜底。
  return maximum >= threshold && isTaxonomyValue(group, nearest) ? nearest : null;
}

function directTaxonomyMatch(group, value) {
  if (isTaxonomyValue(group, value)) return value;
  const source = comparable(value);
  if (!source) return null;
  return VOCABULARIES[group].find((candidate) => {
    const target = comparable(candidate);
    return source.includes(target) || (source.length >= 2 && target.includes(source));
  }) ?? null;
}

function hasCompleteTaxonomyEmbeddings(embeddings) {
  const dimensions = vectorDimensions(embeddings);
  if (!dimensions) return false;
  return GROUPS.every((group) => VOCABULARIES[group].every((label) => {
    const vector = embeddings?.[group]?.[label];
    return Array.isArray(vector) && vector.length === dimensions && vector.every(Number.isFinite);
  }));
}

function vectorDimensions(embeddings) {
  for (const group of GROUPS) {
    const first = Object.values(embeddings?.[group] ?? {})[0];
    if (Array.isArray(first) && first.length > 0) return first.length;
  }
  return 0;
}

function validateQueryVectors(vectors, count, dimensions) {
  if (!Array.isArray(vectors) || vectors.length !== count) throw new TypeError("嵌入响应数量不匹配");
  if (vectors.some((vector) => !Array.isArray(vector) || vector.length !== dimensions || vector.some((value) => !Number.isFinite(value)))) {
    throw new TypeError("嵌入响应维度或数值无效");
  }
}

function embeddingInput(group, tag) {
  return `query: ${semanticQuery(tag)}`;
}

function semanticQuery(tag) {
  const value = String(tag).trim();
  if (/^vlogs?$/i.test(value)) return `${value} 日常生活记录`;
  if (/编程|代码|软件开发/i.test(value)) return `${value} 编程技术`;
  return value;
}

function requestKey(group, tag) {
  return `${group}\u0000${tag}`;
}

function comparable(value) {
  return String(value ?? "").trim().toLocaleLowerCase("zh-CN").replace(/[\s_\-—·/]+/g, "");
}

function clampThreshold(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.max(-1, Math.min(1, numeric)) : 0.4;
}

function safeMessage(error) {
  return String(error?.message ?? error).slice(0, 200);
}
