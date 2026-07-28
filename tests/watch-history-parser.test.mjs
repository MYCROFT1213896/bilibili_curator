import test from "node:test";
import assert from "node:assert/strict";
import { historyDecayFactor, parseWatchHistory } from "../src/user-memory/watch-history-parser.mjs";

test("真实导出格式被最小化为白名单字段，未知点赞状态不猜测", () => {
  const input = [{
    bvid: "BV1TEST12345", title: "AI 教程", author_name: "测试UP", tag_name: "科技",
    view_at: 1_753_046_400, duration: 600, progress: 300, is_fav: 1,
    author_mid: "sensitive-id", cover: "https://example.invalid/cover", uri: "private"
  }];
  const result = parseWatchHistory(input);
  assert.equal(result.parsed, 1);
  assert.deepEqual(Object.keys(result.events[0]), [
    "event_id", "video_id", "title", "up_name", "category", "watched_at", "duration_seconds",
    "watched_duration_seconds", "completion_ratio", "is_liked", "is_favorite", "source"
  ]);
  assert.equal(result.events[0].completion_ratio, 0.5);
  assert.equal(result.events[0].is_liked, null);
  assert.equal(result.events[0].is_favorite, true);
  assert.equal(JSON.stringify(result.events[0]).includes("sensitive-id"), false);
});

test("坏记录只产生汇总警告，不阻塞其余观看历史", () => {
  const messages = [];
  const result = parseWatchHistory([
    { title: "有效", author_name: "UP", tag_name: "生活", view_at: "2026-07-20T00:00:00Z" },
    { title: "缺时间" }
  ], { logger: (message) => messages.push(message) });
  assert.equal(result.parsed, 1);
  assert.equal(result.skipped, 1);
  assert.match(messages[0], /1 条无法解析/);
});

test("画像时间只采用 view_at 的秒级精度，不使用毫秒 timestamp 补时间", () => {
  const result = parseWatchHistory([
    {
      title: "view_at 优先",
      view_at: "2026-07-20T00:00:00.987Z",
      timestamp: 1_752_970_800_987
    },
    {
      title: "只有 timestamp",
      timestamp: 1_752_970_800_987
    }
  ]);
  assert.equal(result.parsed, 1);
  assert.equal(result.skipped, 1);
  assert.equal(result.events[0].watched_at, "2026-07-20T00:00:00.000Z");
});

test("缺少观看进度时完成度保持未知而不是误判为零", () => {
  const result = parseWatchHistory([{ title: "有效", view_at: "2026-07-20T00:00:00Z", duration: 600 }]);
  assert.equal(result.events[0].watched_duration_seconds, null);
  assert.equal(result.events[0].completion_ratio, null);
});

test("负数进度按未知处理，不能伪造成零完成度或快速划走", () => {
  const result = parseWatchHistory([{
    bvid: "BV_NEGATIVE_PROGRESS",
    title: "进度语义未知",
    view_at: "2026-07-20T00:00:00Z",
    duration: 600,
    progress: -1
  }]);
  assert.equal(result.events[0].watched_duration_seconds, null);
  assert.equal(result.events[0].completion_ratio, null);
});

test("空 bvid 不遮住有效 id/cid，付费课不同分集保持不同内容", () => {
  const result = parseWatchHistory([
    {
      bvid: "",
      id: 901,
      cid: 1901,
      title: "课程第一讲",
      business: "cheese",
      view_at: "2026-07-20T00:00:00Z"
    },
    {
      bvid: "",
      id: "",
      cid: 1902,
      title: "课程第二讲",
      business: "cheese",
      view_at: "2026-07-20T01:00:00Z"
    }
  ]);
  assert.deepEqual(result.events.map((item) => item.video_id), ["901", "1902"]);
  assert.equal(new Set(result.events.map((item) => item.video_id)).size, 2);
});

test("时间衰减严格使用90天、180天边界", () => {
  const now = "2026-07-21T00:00:00Z";
  const daysAgo = (days) => new Date(new Date(now).getTime() - days * 86_400_000).toISOString();
  assert.equal(historyDecayFactor(daysAgo(90), now), 1);
  assert.equal(historyDecayFactor(daysAgo(91), now), 0.5);
  assert.equal(historyDecayFactor(daysAgo(180), now), 0.5);
  assert.equal(historyDecayFactor(daysAgo(181), now), 0.2);
  assert.equal(historyDecayFactor(daysAgo(181), now) / historyDecayFactor(daysAgo(91), now), 0.4);
});
