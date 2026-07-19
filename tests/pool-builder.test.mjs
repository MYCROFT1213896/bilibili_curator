import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  ContentPoolBuildError,
  buildIntelligentPool,
  deduplicateVideos,
  filterRawVideo,
  mergeWithOldPool
} from "../src/data-collection/content-pool-builder.mjs";
import { tagVideo } from "../src/data-collection/rule-based-tagger.mjs";
import { validateVideoItem } from "../src/recommendation-core/schema.mjs";
import { FakeBilibiliClient, makeRawVideo } from "./helpers/fake-bilibili.mjs";

const profiles = JSON.parse(await readFile(new URL("../data/user-profiles.json", import.meta.url), "utf8"));
const techProfile = profiles.find((profile) => profile.profile_id === "profile_tech_analyst");
const now = "2026-07-19T07:00:00.000Z";

test("智能构建生成 300 条 schema 4.0 视频且热门约占三分之一", async () => {
  const result = await buildIntelligentPool(profiles, { client: new FakeBilibiliClient(), now });
  assert.equal(result.pool.items.length, 300);
  assert.equal(result.pool.item_count, 300);
  assert.equal(result.pool.collection_summary.popular_count, 100);
  assert.equal(result.pool.collection_summary.popular_ratio, 0.333);
  assert.equal(new Set(result.pool.items.map((video) => video.video_id)).size, 300);
  assert.ok(result.pool.items.every((video) => validateVideoItem(video).length === 0));
});

test("特定科技画像只采集计划允许的分区", async () => {
  const client = new FakeBilibiliClient();
  const result = await buildIntelligentPool([techProfile], { client, now });
  const categoryTids = client.calls.filter((call) => call.type === "category" && call.pageNum === 1).map((call) => call.tid);
  assert.ok(categoryTids.includes(188));
  assert.ok(!categoryTids.includes(4));
  assert.ok(!categoryTids.includes(5));
  assert.equal(result.pool.collection_summary.profile_ids[0], techProfile.profile_id);
});

test("热门 API 失败时把分区配额提升到发布门槛", async () => {
  const result = await buildIntelligentPool([techProfile], {
    client: new FakeBilibiliClient({ failPopular: true }), now
  });
  assert.equal(result.pool.items.length, 300);
  assert.equal(result.pool.collection_summary.popular_count, 0);
  assert.ok(result.warnings.some((warning) => warning.includes("提升到 300")));
});

test("部分分区为空时会扩大可用相似分区采集量补足 300 条", async () => {
  const client = new FakeBilibiliClient({ failedTids: [180, 207] });
  const result = await buildIntelligentPool(profiles, { client, now });
  assert.ok(result.pool.items.length >= 300 && result.pool.items.length <= 350);
  assert.ok(result.pool.collection_summary.failed_categories.some((item) => item.tid === 37));
  assert.ok(client.calls.some((call) => call.type === "category" && call.pageSize === 50));
});

test("所有 API 失败时拒绝替换旧池", async () => {
  const oldItem = tagVideo(makeRawVideo(900), { now });
  await assert.rejects(() => buildIntelligentPool([techProfile], {
    client: new FakeBilibiliClient({ failPopular: true, failAllCategories: true }),
    now,
    oldPool: poolOf([oldItem]),
    minimumItems: 1,
    maximumItems: 10
  }), (error) => error instanceof ContentPoolBuildError && /保留旧内容池/.test(error.message));
});

test("去重会合并热门和分区来源并优先保留热门版本", () => {
  const category = tagVideo(makeRawVideo(10, { source: "category" }), { now });
  const popular = tagVideo(makeRawVideo(10, { source: "popular", title: "热门版本" }), { now: "2026-07-19T08:00:00.000Z" });
  const [merged] = deduplicateVideos([category, popular]);
  assert.equal(merged.title, "热门版本");
  assert.equal(merged.source, "bilibili_popular");
  assert.deepEqual(new Set(merged.collection_sources), new Set(["category:188", "popular"]));
});

test("过滤短视频、广告和字段不完整项", () => {
  assert.equal(filterRawVideo(makeRawVideo(1)).accepted, true);
  assert.equal(filterRawVideo(makeRawVideo(2, { duration: 29 })).reason, "too_short");
  assert.equal(filterRawVideo(makeRawVideo(3, { title: "本期赞助：测试" })).reason, "advertisement");
  assert.equal(filterRawVideo(makeRawVideo(4, { owner: { name: "" } })).reason, "missing_owner");
});

test("旧池只保留 7 天内的真实 B站有效视频", () => {
  const recent = tagVideo(makeRawVideo(20), { now: "2026-07-18T07:00:00.000Z" });
  const expired = tagVideo(makeRawVideo(21), { now: "2026-07-01T07:00:00.000Z" });
  const mock = { ...tagVideo(makeRawVideo(22), { now }), origin: "mock" };
  const merged = mergeWithOldPool([], poolOf([recent, expired, mock]), 7, new Date(now));
  assert.deepEqual(merged.map((video) => video.video_id), [recent.video_id]);
});

function poolOf(items) {
  return { schema_version: "4.0", items };
}
