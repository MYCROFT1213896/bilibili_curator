import test from "node:test";
import assert from "node:assert/strict";
import { CONTENT_TYPES, CREATOR_STYLES, TOPICS } from "../src/recommendation-core/taxonomy.mjs";
import { buildProfileFromSources, tagEvidence } from "../src/user-memory/profile-builder.mjs";

test("连续7天历史兴趣显著进入短期层，但在大量长期证据中只轻微改变长期层", async () => {
  const now = new Date("2026-07-21T00:00:00Z");
  const baselineHistory = [];
  for (let index = 0; index < 100; index += 1) baselineHistory.push(historyRow(`AI 编程教程 ${index}`, daysAgo(now, 200 + index), index));
  const baseline = await buildProfileFromSources({ watchHistory: baselineHistory }, { now, useLlm: false });
  const watchHistory = [...baselineHistory];
  for (let index = 0; index < 7; index += 1) watchHistory.push(historyRow(`历史人物故事 ${index}`, daysAgo(now, index), 100 + index));
  const result = await buildProfileFromSources({ watchHistory }, { now, useLlm: false, existingProfile: baseline.profile });
  assert.ok(result.profile.short_term_weights.topics.历史 > 0.3);
  assert.ok(result.profile.long_term_weights.topics.历史 < 0.1);
  assert.equal(result.profile.profile_metadata.generation_source, "local-fallback-v1");
});

test("全量重算保护已有反馈增量和手动覆盖", async () => {
  const first = await buildProfileFromSources({ watchHistory: [historyRow("科技分析", "2026-07-20T00:00:00Z", 1)] }, { useLlm: false, now: "2026-07-21T00:00:00Z" });
  first.profile.feedback_adjustments.topics.科技 = -0.15;
  first.profile.manual_overrides.topics.AI = 0.9;
  const next = await buildProfileFromSources({ watchHistory: [historyRow("历史故事", "2026-07-21T00:00:00Z", 2)] }, {
    useLlm: false, now: "2026-07-21T01:00:00Z", existingProfile: first.profile
  });
  assert.equal(next.profile.feedback_adjustments.topics.科技, -0.15);
  assert.equal(next.profile.manual_overrides.topics.AI, 0.9);
  assert.equal(next.profile.interest_weights.topics.AI, 0.9);
});

test("LLM 每批最多15条并覆盖全部记录", async () => {
  const events = Array.from({ length: 16 }, (_, index) => ({
    event_id: `event_${index}`, title: `AI 教程 ${index}`, up_name: "UP", category: "科技", watched_at: "2026-07-20T00:00:00Z",
    duration_seconds: 100, completion_ratio: 1, is_favorite: false, is_liked: null, source: "watch_history"
  }));
  let calls = 0;
  const client = {
    model: "test-model", isConfigured: () => true,
    async generateStructured(request) {
      calls += 1;
      const input = JSON.parse(request.input);
      assert.ok(input.length <= 15);
      return {
        model: this.model, usage: { input_tokens: 1, output_tokens: 1 },
        data: { results: input.map((item) => ({ event_id: item.event_id, topics: ["AI"], content_types: ["教程"], creator_styles: ["严谨理性"] })) }
      };
    }
  };
  const result = await tagEvidence(events, { client, costLimitUsd: 2 });
  assert.equal(calls, 2);
  assert.equal(result.tagged.length, 16);
  assert.equal(result.fallbackBatches, 0);
});

test("预计超过2美元硬上限的批次不会发出模型请求", async () => {
  const events = [{
    event_id: "event_expensive", title: "AI 教程", up_name: "UP", category: "科技", watched_at: "2026-07-20T00:00:00Z",
    duration_seconds: 100, completion_ratio: 1, is_favorite: false, is_liked: null, source: "watch_history"
  }];
  let calls = 0;
  const client = { model: "expensive", isConfigured: () => true, async generateStructured() { calls += 1; throw new Error("不应调用"); } };
  const result = await tagEvidence(events, {
    client, costLimitUsd: 2, pricing: { input: 1_000_000, output: 1_000_000, cachedInput: 1_000_000 }
  });
  assert.equal(calls, 0);
  assert.equal(result.fallbackBatches, 1);
});

test("7天内相同观看内容复用标签缓存，不重复调用模型", async () => {
  const events = [{
    event_id: "event_1", title: "AI 教程", up_name: "UP", category: "科技", watched_at: "2026-07-20T00:00:00Z",
    duration_seconds: 100, completion_ratio: 1, is_favorite: false, is_liked: null, source: "watch_history"
  }];
  let calls = 0;
  const client = {
    model: "test-model", isConfigured: () => true,
    async generateStructured(request) {
      calls += 1;
      const input = JSON.parse(request.input);
      return { model: this.model, usage: {}, data: { results: input.map((item) => ({ event_id: item.event_id, topics: ["AI"], content_types: ["教程"], creator_styles: ["严谨理性"] })) } };
    }
  };
  const first = await tagEvidence(events, { client, now: "2026-07-21T00:00:00Z" });
  const second = await tagEvidence(events, { client, cache: first.cache, now: "2026-07-27T23:59:59Z" });
  assert.equal(calls, 1);
  assert.equal(second.cacheHits, 1);
});

test("LLM 可返回词表外自由标签并在缓存前完成语义映射", async () => {
  const events = [{
    event_id: "event_free_tag", title: "我的日常", up_name: "UP", category: "日常", watched_at: "2026-07-20T00:00:00Z",
    duration_seconds: 100, completion_ratio: 1, is_favorite: false, is_liked: null, source: "watch_history"
  }];
  let llmCalls = 0;
  let embeddingCalls = 0;
  const client = {
    model: "test-model", isConfigured: () => true,
    async generateStructured(request) {
      llmCalls += 1;
      assert.doesNotMatch(request.instructions, /不要输出词表外内容|topics 词表/);
      assert.equal(request.schema.properties.results.items.properties.topics.items.enum, undefined);
      return {
        model: this.model, usage: {},
        data: { results: [{
          event_id: "event_free_tag", topics: ["日常Vlog"], content_types: ["生活影像"], creator_styles: ["平实日常"]
        }] }
      };
    }
  };
  const embeddingClient = {
    async embed(inputs) {
      embeddingCalls += 1;
      return inputs.map((input) => input.includes("日常Vlog") ? [1, 0] : [0, 1]);
    }
  };
  const taxonomyEmbeddings = {
    topics: Object.fromEntries(TOPICS.map((label) => [label, label === "生活" ? [1, 0] : [0, 1]])),
    content_types: Object.fromEntries(CONTENT_TYPES.map((label) => [label, label === "生活记录" ? [0, 1] : [1, 0]])),
    creator_styles: Object.fromEntries(CREATOR_STYLES.map((label) => [label, label === "平实叙述" ? [0, 1] : [1, 0]]))
  };

  const first = await tagEvidence(events, {
    client, embeddingClient, taxonomyEmbeddings, now: "2026-07-21T00:00:00Z"
  });
  assert.deepEqual(first.tagged[0].tags, {
    topics: ["生活"], content_types: ["生活记录"], creator_styles: ["平实叙述"]
  });
  assert.equal(embeddingCalls, 1);

  const second = await tagEvidence(events, {
    client, embeddingClient, taxonomyEmbeddings, cache: first.cache, now: "2026-07-22T00:00:00Z"
  });
  assert.equal(llmCalls, 1);
  assert.equal(embeddingCalls, 1);
  assert.equal(second.cacheHits, 1);
  assert.deepEqual(second.tagged[0].tags, first.tagged[0].tags);
});

function historyRow(title, viewAt, index) {
  return { bvid: `BV1TEST${String(index).padStart(5, "0")}`, title, author_name: "测试UP", tag_name: "科技", view_at: viewAt, duration: 600, progress: 600, is_fav: 0 };
}

function daysAgo(now, days) {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}
