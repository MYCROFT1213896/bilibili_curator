import test from "node:test";
import assert from "node:assert/strict";
import { applyMultiScenePreFilter } from "../src/data-collection/multi-scene-pre-filter.mjs";

test("多场景时长取并集，区间外和区间空隙中的视频均被淘汰", () => {
  const scenes = [scene("short", 5, 20), scene("long", 30, 60)];
  const result = applyMultiScenePreFilter([
    video("too-short", 2), video("short-ok", 10), video("gap", 25), video("long-ok", 45), video("too-long", 70)
  ], scenes);
  assert.deepEqual(result.accepted.map((item) => item.video_id), ["short-ok", "long-ok"]);
  assert.equal(result.stats.rejected_reasons.duration_outside_all_scenes, 3);
});

test("只有被所有场景共同排除的主题或类型才在第一层淘汰", () => {
  const scenes = [
    scene("a", 1, 120, ["游戏"], ["游戏实况"]),
    scene("b", 1, 120, ["游戏"], ["游戏实况"]),
    scene("c", 1, 120, ["游戏"], ["游戏实况"])
  ];
  const result = applyMultiScenePreFilter([
    video("game-topic", 10, ["游戏"]),
    video("game-type", 10, [], ["游戏实况"]),
    video("knowledge", 10, ["科技"], ["知识讲解"])
  ], scenes);
  assert.deepEqual(result.accepted.map((item) => item.video_id), ["knowledge"]);

  scenes[2].hard_constraints.excluded_content_types = [];
  const partial = applyMultiScenePreFilter([video("game-type", 10, [], ["游戏实况"])], scenes);
  assert.equal(partial.accepted.length, 1);
});

test("空场景、单场景和缺少 hard_constraints 的配置均可通用处理", () => {
  const input = [video("one", 10, ["游戏"], ["游戏实况"])];
  assert.deepEqual(applyMultiScenePreFilter(input, []).accepted, input);
  assert.equal(applyMultiScenePreFilter(input, [scene("only", 5, 20, ["游戏"], [])]).accepted.length, 0);
  assert.equal(applyMultiScenePreFilter(input, [{ scene_id: "open", preferences: {} }]).accepted.length, 1);
});

function scene(sceneId, min, max, excludedTopics = [], excludedContentTypes = []) {
  return {
    scene_id: sceneId,
    preferences: { duration_minutes: { min, max } },
    hard_constraints: { excluded_topics: excludedTopics, excluded_content_types: excludedContentTypes }
  };
}

function video(videoId, minutes, topics = [], contentTypes = []) {
  return { video_id: videoId, duration_seconds: minutes * 60, ai_tags: { topics, content_types: contentTypes } };
}
