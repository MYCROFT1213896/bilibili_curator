import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { evaluateTaggingPredictions } from "../tools/evaluate-video-tags.mjs";
import { validateTaxonomyTags } from "../src/recommendation-core/taxonomy.mjs";
import { ORDINAL_LEVELS } from "../src/recommendation-core/schema.mjs";

const golden = JSON.parse(await readFile(new URL("../data/evaluation/video-tagging-golden-set.json", import.meta.url), "utf8"));
const pool = JSON.parse(await readFile(new URL("../data/content-pool.json", import.meta.url), "utf8"));

test("黄金集固定 30 条真实内容池样本且所有人工标签合法", () => {
  assert.equal(golden.items.length, 30);
  const poolIds = new Set(pool.items.map((video) => video.video_id));
  const ids = new Set();
  for (const item of golden.items) {
    assert.ok(poolIds.has(item.video_id), item.video_id);
    assert.equal(ids.has(item.video_id), false, item.video_id);
    ids.add(item.video_id);
    assert.deepEqual(validateTaxonomyTags(item.expected), []);
    for (const field of ["information_density", "listenability", "visual_dependency", "emotional_intensity"]) {
      assert.ok(ORDINAL_LEVELS.includes(item.expected[field]), `${item.video_id}/${field}`);
    }
    assert.ok(["relaxed", "steady", "fast"].includes(item.expected.pace));
  }
});

test("评价器对完全一致预测得满分并支持分字段部分得分", () => {
  const perfect = golden.items.map((item) => ({ video_id: item.video_id, ai_tags: structuredClone(item.expected) }));
  const report = evaluateTaggingPredictions(golden, perfect);
  assert.equal(report.score, 1);
  assert.equal(report.passed, true);

  const partial = structuredClone(perfect);
  partial[0].ai_tags.topics = [golden.items[0].expected.topics[0]];
  partial[0].ai_tags.information_density = "low";
  const partialReport = evaluateTaggingPredictions(golden, partial);
  assert.ok(partialReport.score > 0 && partialReport.score < 1);
  assert.ok(partialReport.items[0].field_scores.topics > 0 && partialReport.items[0].field_scores.topics < 1);
});
