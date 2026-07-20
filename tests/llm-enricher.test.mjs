import test from "node:test";
import assert from "node:assert/strict";
import { applyLlmResult, enrichVideos, normalizeTaxonomyAliases } from "../src/data-collection/llm-enricher.mjs";
import { tagVideo } from "../src/data-collection/rule-based-tagger.mjs";
import { validateVideoItem } from "../src/recommendation-core/schema.mjs";
import { makeRawVideo } from "./helpers/fake-bilibili.mjs";

const now = new Date("2026-07-20T00:00:00.000Z");

test("批量标注把合法输出转换为 schema 4.0 llm-v1 标签", async () => {
  const videos = makeVideos(3);
  const client = fakeClient();
  const result = await enrichVideos(videos, { client, now, batchSize: 2, concurrency: 2 });
  assert.equal(result.qualityReport.llm_success_count, 3);
  assert.equal(result.qualityReport.api_call_count, 2);
  assert.ok(result.videos.every((video) => video.ai_tags.tagging_metadata.source === "llm-v1"));
  assert.ok(result.videos.every((video) => video.ai_tags.tagging_metadata.needs_llm_enrichment === false));
  assert.ok(result.videos.every((video) => validateVideoItem(video).length === 0));
  assert.ok(result.qualityReport.estimated_cost_usd > 0);
});

test("词表外输出与 API 失败都逐条降级到 rule-v1", async () => {
  const [video] = makeVideos(1);
  const invalidClient = fakeClient((item) => ({ ...validResult(item.video_id), topics: ["凭空发明"] }));
  const invalid = await enrichVideos([video], { client: invalidClient, now });
  assert.equal(invalid.videos[0].ai_tags.tagging_metadata.source, "rule-v1");
  assert.equal(invalid.qualityReport.out_of_taxonomy_count, 1);

  const failed = await enrichVideos([video], {
    client: { model: "gpt-5.6-terra", generateStructured: async () => { throw new Error("controlled failure"); } },
    now
  });
  assert.equal(failed.videos[0].ai_tags.tagging_metadata.source, "rule-v1");
  assert.equal(failed.qualityReport.failed_call_count, 1);
  assert.equal(failed.qualityReport.fallback_rule_v1_count, 1);
});

test("7 天内相同 video_id 与标题直接复用缓存且不调用 API", async () => {
  const [video] = makeVideos(1);
  const cached = applyLlmResult(video, validResult(video.video_id), now);
  let calls = 0;
  const result = await enrichVideos([video], {
    client: { model: "gpt-5.6-terra", generateStructured: async () => { calls += 1; } },
    oldPool: { items: [cached] },
    now: new Date("2026-07-22T00:00:00.000Z")
  });
  assert.equal(calls, 0);
  assert.equal(result.qualityReport.cache_hit_rate, 1);
  assert.equal(result.videos[0].ai_tags.tagging_metadata.source, "llm-v1");
});

test("重复内容达到 70% 时缓存命中率超过技术门槛", async () => {
  const videos = makeVideos(10);
  const cachedItems = videos.slice(0, 7).map((video) => applyLlmResult(video, validResult(video.video_id), now));
  const result = await enrichVideos(videos, {
    client: fakeClient(), oldPool: { items: cachedItems }, now: new Date("2026-07-22T00:00:00.000Z")
  });
  assert.equal(result.qualityReport.cache_hit_count, 7);
  assert.equal(result.qualityReport.cache_hit_rate, 0.7);
  assert.ok(result.qualityReport.cache_hit_rate > 0.6);
});

test("调用次数硬预算到达后停止并保留剩余 rule-v1", async () => {
  const result = await enrichVideos(makeVideos(25), {
    client: fakeClient(), now, batchSize: 10, concurrency: 1, maxCalls: 1
  });
  assert.equal(result.qualityReport.api_call_count, 1);
  assert.equal(result.qualityReport.llm_success_count, 10);
  assert.equal(result.qualityReport.budget_skipped_count, 15);
  assert.equal(result.qualityReport.fallback_rule_v1_count, 15);
});

test("新增 Scene Card 的动态场景 ID 可通过 LLM 结果校验", () => {
  const [video] = makeVideos(1);
  const result = validResult(video.video_id);
  result.suitable_scenes = ["scene_dynamic_audio"];
  const enriched = applyLlmResult(video, result, now, new Set(["scene_dynamic_audio"]));
  assert.deepEqual(enriched.ai_tags.suitable_scenes, ["scene_dynamic_audio"]);
});

test("常见词表外同义概念会归一化，未知概念仍触发降级", () => {
  const normalized = normalizeTaxonomyAliases({ topics: ["军事", "心理"], content_types: [], creator_styles: [] });
  assert.deepEqual(normalized.topics, ["历史", "科技", "人文", "生活"]);
  const [video] = makeVideos(1);
  const result = validResult(video.video_id);
  result.topics = ["军事"];
  assert.deepEqual(applyLlmResult(video, result, now).ai_tags.topics, ["历史", "科技"]);
});

function fakeClient(transform = (item) => validResult(item.video_id)) {
  return {
    model: "gpt-5.6-terra",
    async generateStructured(request) {
      const input = JSON.parse(request.input);
      return {
        model: this.model,
        data: { results: input.videos.map(transform) },
        usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 300, total_tokens: 800 }
      };
    }
  };
}

function validResult(videoId) {
  return {
    video_id: videoId,
    topics: ["AI", "科技"],
    content_types: ["教程"],
    creator_styles: ["严谨理性"],
    information_density: "high",
    listenability: "medium",
    visual_dependency: "high",
    emotional_intensity: "low",
    pace: "steady",
    suitable_scenes: ["scene_commute"],
    field_confidence: {
      topics: "known", content_types: "known", creator_styles: "low_confidence",
      information_density: "known", listenability: "low_confidence", visual_dependency: "known",
      emotional_intensity: "low_confidence", pace: "known", suitable_scenes: "known"
    },
    reasoning: "标题明确是 AI 教程。"
  };
}

function makeVideos(count) {
  return Array.from({ length: count }, (_, index) => tagVideo(makeRawVideo(5000 + index), { now }));
}
