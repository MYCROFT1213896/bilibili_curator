import test from "node:test";
import assert from "node:assert/strict";
import { CONTENT_TYPES, CREATOR_STYLES, TOPICS } from "../src/recommendation-core/taxonomy.mjs";
import { fallbackNormalize, normalizeFreeTagsBatch, normalizeTags } from "../src/user-memory/taxonomy-mapper.mjs";

const taxonomyEmbeddings = semanticFixture();

test("Vlog 和编程教程按语义映射为词表内主题", async () => {
  const client = fixtureClient();
  const vlog = await normalizeTags({
    topics: ["Vlog"], content_types: ["生活影像"], creator_styles: ["平实日常"]
  }, { client, taxonomyEmbeddings });
  const coding = await normalizeTags({
    topics: ["编程教程"], content_types: ["教学演示"], creator_styles: ["技术理性"]
  }, { client, taxonomyEmbeddings });

  assert.equal(vlog.topics[0], "生活");
  assert.equal(coding.topics[0], "科技");
  assert.ok(vlog.topics.every((value) => TOPICS.includes(value)));
  assert.ok(coding.topics.every((value) => TOPICS.includes(value)));
});

test("深度解析映射为标准内容类型且整批只调用一次嵌入 API", async () => {
  let calls = 0;
  const client = fixtureClient(() => { calls += 1; });
  const result = await normalizeFreeTagsBatch(new Map([
    ["event_1", { topics: ["社会议题"], content_types: ["深度解析"], creator_styles: ["分析表达"] }],
    ["event_2", { topics: ["社会议题"], content_types: ["深度解析"], creator_styles: ["分析表达"] }]
  ]), { client, taxonomyEmbeddings });

  assert.equal(calls, 1);
  assert.equal(result.get("event_1").content_types[0], "深度分析");
  assert.ok(CONTENT_TYPES.includes(result.get("event_2").content_types[0]));
});

test("嵌入 API 失败时降级到字符串包含匹配且不抛错", async () => {
  const warnings = [];
  const result = await normalizeTags({
    topics: ["科技观察"], content_types: ["未知形态"], creator_styles: ["未知风格"]
  }, {
    taxonomyEmbeddings,
    client: { async embed() { throw new Error("controlled"); } },
    logger: (message) => warnings.push(message)
  });

  assert.deepEqual(result, {
    topics: ["科技"], content_types: ["人声杂谈"], creator_styles: ["平实叙述"]
  });
  assert.equal(warnings.length, 1);
});

test("所有相似度低于阈值时由 fallback 补足非空标准分组", async () => {
  const result = await normalizeTags({
    topics: ["完全未知"], content_types: ["不可分类"], creator_styles: ["无从判断"]
  }, {
    taxonomyEmbeddings,
    threshold: 0.99,
    client: { async embed(inputs) { return inputs.map(() => [0, 0, 0]); } }
  });

  assert.deepEqual(result, {
    topics: ["兴趣探索"], content_types: ["人声杂谈"], creator_styles: ["平实叙述"]
  });
});

test("离线 fallback 优先使用分区或词表字符串，批量空输入返回空 Map", async () => {
  const fallback = fallbackNormalize({
    topics: ["人文历史"], content_types: ["旅行记录"], creator_styles: ["幽默吐槽"]
  });
  assert.ok(["人文", "历史"].includes(fallback.topics[0]));
  assert.deepEqual(fallback.content_types, ["旅行记录"]);
  assert.deepEqual(fallback.creator_styles, ["幽默吐槽"]);
  const result = await normalizeFreeTagsBatch(new Map(), { client: fixtureClient(), taxonomyEmbeddings });
  assert.ok(result instanceof Map);
  assert.equal(result.size, 0);
});

function semanticFixture() {
  return {
    topics: Object.fromEntries(TOPICS.map((label) => [label,
      label === "生活" ? [1, 0, 0] : label === "科技" ? [0, 1, 0] : [0, 0, 1]
    ])),
    content_types: Object.fromEntries(CONTENT_TYPES.map((label) => [label,
      label === "深度分析" ? [1, 0, 0] : label === "生活记录" ? [0, 1, 0] : [0, 0, 1]
    ])),
    creator_styles: Object.fromEntries(CREATOR_STYLES.map((label) => [label,
      label === "严谨理性" ? [1, 0, 0] : label === "平实叙述" ? [0, 1, 0] : [0, 0, 1]
    ]))
  };
}

function fixtureClient(onCall = () => {}) {
  return {
    async embed(inputs) {
      onCall();
      return inputs.map((input) => {
        if (input.includes("Vlog")) return [1, 0, 0];
        if (input.includes("编程教程")) return [0, 1, 0];
        if (input.includes("深度解析")) return [1, 0, 0];
        if (input.includes("生活影像")) return [0, 1, 0];
        if (input.includes("平实日常")) return [0, 1, 0];
        if (input.includes("教学演示")) return [0, 0, 1];
        if (input.includes("技术理性") || input.includes("分析表达")) return [1, 0, 0];
        return [0, 0, 1];
      });
    }
  };
}
