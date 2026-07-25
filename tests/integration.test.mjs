import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { buildIntelligentPool } from "../src/data-collection/content-pool-builder.mjs";
import { createDailyCronEntry, DAILY_UPDATE_CRON, DAILY_UPDATE_TIMEZONE } from "../src/data-collection/scheduler.mjs";
import { ELIGIBILITY_MODES, recommendForScene } from "../src/recommendation-core/recommender.mjs";
import { inspectContentPool } from "../src/recommendation-core/schema.mjs";
import { FakeBilibiliClient } from "./helpers/fake-bilibili.mjs";

const profiles = JSON.parse(await readFile(new URL("../data/user-profiles.json", import.meta.url), "utf8"));
const scenes = JSON.parse(await readFile(new URL("../data/scene-cards.json", import.meta.url), "utf8"));
const tech = profiles.find((profile) => profile.profile_id === "profile_tech_analyst");

test("公开 API → 画像计划 → 标签 → 内容池 → 推荐完整数据流", async () => {
  const { pool } = await buildIntelligentPool(profiles, {
    client: new FakeBilibiliClient(),
    now: "2026-07-19T07:00:00.000Z"
  });
  const report = inspectContentPool(pool);
  assert.equal(report.recommendableCount, 300);
  const result = recommendForScene(scenes, pool, "scene_focus", tech, null, {
    eligibilityMode: ELIGIBILITY_MODES.LEGACY
  });
  assert.ok(result.top);
  assert.match(result.top.video.url, /^https:\/\/www\.bilibili\.com\/video\/BV/);
  assert.equal(result.candidates.length, 20);
  assert.ok(result.candidates.some((candidate) => candidate.video.collection_sources.includes("popular")));
});

test("画像 avoidance 会从分区采集计划中排除游戏和娱乐", async () => {
  const client = new FakeBilibiliClient();
  const { pool } = await buildIntelligentPool([tech], {
    client,
    now: "2026-07-19T07:00:00.000Z"
  });
  const firstPageTids = client.calls
    .filter((call) => call.type === "category" && call.pageNum === 1)
    .map((call) => call.tid);
  assert.ok(!firstPageTids.includes(4));
  assert.ok(!firstPageTids.includes(5));
  assert.ok(!firstPageTids.includes(119));
  assert.ok(pool.collection_summary.plan.every((entry) => ![4, 5, 119].includes(entry.tid)));
});

test("每日更新安排为北京时间 15:00 且适配带空格路径", () => {
  assert.equal(DAILY_UPDATE_CRON, "0 15 * * *");
  assert.equal(DAILY_UPDATE_TIMEZONE, "Asia/Shanghai");
  const entry = createDailyCronEntry("/tmp/B站 策展");
  assert.match(entry, /^0 15 \* \* \*/);
  assert.match(entry, /cd '\/tmp\/B站 策展'/);
  assert.match(entry, /scripts\/update-content-pool\.mjs/);
});
