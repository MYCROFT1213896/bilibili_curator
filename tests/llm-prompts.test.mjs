import test from "node:test";
import assert from "node:assert/strict";
import { buildVideoTaggingRequest } from "../src/data-collection/llm-prompts.mjs";
import { tagVideo } from "../src/data-collection/rule-based-tagger.mjs";
import { makeRawVideo } from "./helpers/fake-bilibili.mjs";

test("标注请求包含公开简介与关键反例，并从运行时 Scene Card 生成枚举", () => {
  const video = tagVideo(makeRawVideo(7, { title: "这波躺赢了", description: "公开简介" }));
  const request = buildVideoTaggingRequest([video], [{
    scene_id: "scene_dynamic_audio",
    name: "动态音频场景",
    preferences: { topics: { 环境音: 1 }, content_types: { 环境音: 1 } }
  }]);
  const input = JSON.parse(request.input);
  const sceneSchema = request.schema.properties.results.items.properties.suitable_scenes;
  assert.equal(input.videos[0].description, "公开简介");
  assert.match(request.instructions, /标题“这波躺赢了”/);
  assert.deepEqual(sceneSchema.items.enum, ["scene_dynamic_audio"]);
  assert.equal(sceneSchema.maxItems, 1);
});

test("未传入 Scene Card 时不会回退到旧预设场景", () => {
  const video = tagVideo(makeRawVideo(8));
  const request = buildVideoTaggingRequest([video]);
  const sceneSchema = request.schema.properties.results.items.properties.suitable_scenes;
  assert.equal(sceneSchema.maxItems, 0);
  assert.equal("enum" in sceneSchema.items, false);
  assert.match(request.instructions, /不得依赖任何内置场景名称或预设 ID/);
});
