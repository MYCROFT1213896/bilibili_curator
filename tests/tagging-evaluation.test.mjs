import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createGoldenVideos, evaluateTaggingPredictions } from "../tools/evaluate-video-tags.mjs";
import { validateTaxonomyTags } from "../src/recommendation-core/taxonomy.mjs";
import { ORDINAL_LEVELS, validateVideoItem } from "../src/recommendation-core/schema.mjs";

const golden = JSON.parse(await readFile(new URL("../data/evaluation/video-tagging-golden-set.json", import.meta.url), "utf8"));

test("黄金集固定 30 条源池输入快照且所有人工标签合法", () => {
  assert.equal(golden.items.length, 30);
  assert.equal(golden.input_snapshot.source_pool_id, golden.source_pool_id);
  const ids = new Set();
  for (const item of golden.items) {
    assert.equal(ids.has(item.video_id), false, item.video_id);
    ids.add(item.video_id);
    assert.equal(typeof item.input.up_name, "string");
    assert.ok(Number.isFinite(item.input.duration_seconds));
    assert.deepEqual(validateTaxonomyTags(item.expected), []);
    for (const field of ["information_density", "listenability", "visual_dependency", "emotional_intensity"]) {
      assert.ok(ORDINAL_LEVELS.includes(item.expected[field]), `${item.video_id}/${field}`);
    }
    assert.ok(["relaxed", "steady", "fast"].includes(item.expected.pace));
  }
  assert.ok(createGoldenVideos(golden, "2026-07-20T00:00:00.000Z").every((video) => validateVideoItem(video).length === 0));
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
