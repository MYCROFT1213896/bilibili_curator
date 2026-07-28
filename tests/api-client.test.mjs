import test from "node:test";
import assert from "node:assert/strict";
import {
  BilibiliApiClient,
  BilibiliApiError,
  DEFAULT_HEADERS
} from "../src/data-collection/bilibili-api-client.mjs";

test("热门接口使用正确请求头并标准化视频", async () => {
  const calls = [];
  const client = makeClient(async (url, options) => {
    calls.push({ url, options });
    return response({ code: 0, data: { list: [rawVideo()] } });
  });
  const videos = await client.fetchPopularVideos(20, 1);
  assert.equal(videos.length, 1);
  assert.equal(videos[0].bvid, "BV1xx411c7mD");
  assert.equal(videos[0].duration, 125);
  assert.equal(videos[0].pic, "https://i0.hdslb.com/test.jpg");
  assert.match(calls[0].url, /popular\?ps=20&pn=1/);
  assert.equal(calls[0].options.headers.Referer, DEFAULT_HEADERS.Referer);
  assert.match(calls[0].options.headers["User-Agent"], /Mozilla/);
});

test("分区接口携带 rid 并记录采集父分区", async () => {
  const client = makeClient(async () => response({ code: 0, data: { archives: [rawVideo({ tid: 95 })] } }));
  const [video] = await client.fetchCategoryVideos(188, 30);
  assert.equal(video.tid, 95);
  assert.equal(video.collection_tid, 188);
  assert.equal(video.source, "category");
});

test("视频详情接口校验 BVID 并返回标准结构", async () => {
  const client = makeClient(async () => response({ code: 0, data: rawVideo() }));
  const video = await client.fetchVideoDetail("BV1xx411c7mD");
  assert.equal(video.owner.name, "测试 UP");
  await assert.rejects(() => client.fetchVideoDetail("bad-id"), /bvid 格式/);
});

test("公开搜索接口标准化长音频候选且不携带账号数据", async () => {
  const calls = [];
  const client = makeClient(async (url) => {
    calls.push(url);
    return response({
      code: 0,
      data: {
        result: [{
          bvid: "BV1xx411c7mD",
          aid: 1,
          title: "雨声<em>白噪音</em>",
          description: "公开简介",
          author: "测试 UP",
          mid: 2,
          pic: "//i0.hdslb.com/test.jpg",
          duration: "39:55",
          typeid: "267",
          typename: "电台",
          pubdate: 1_700_000_000,
          play: 1_500_000,
          like: 100_000,
          favorites: 20_000
        }]
      }
    });
  }, { searchIntervalMs: 0 });
  const [video] = await client.fetchSearchVideos("白噪音", 20, 1);
  assert.equal(video.title, "雨声白噪音");
  assert.equal(video.duration, 2395);
  assert.equal(video.source, "strict_supply");
  assert.equal(video.supply_keyword, "白噪音");
  assert.match(calls[0], /search_type=video/);
  assert.equal(JSON.stringify(video).includes("cookie"), false);
});

test("-352 限流按指数退避重试后分类失败", async () => {
  const sleeps = [];
  let calls = 0;
  const client = makeClient(async () => {
    calls += 1;
    return response({ code: -352, message: "风控校验失败" });
  }, { maxRetries: 3, backoffMs: [2, 4, 8], sleep: async (ms) => sleeps.push(ms) });
  await assert.rejects(() => client.fetchPopularVideos(20, 1), (error) => {
    assert.ok(error instanceof BilibiliApiError);
    assert.equal(error.kind, "rate_limited");
    assert.equal(error.apiCode, -352);
    assert.equal(error.attempts, 4);
    return true;
  });
  assert.equal(calls, 4);
  assert.deepEqual(sleeps, [2, 4, 8]);
});

test("网络超时会中止请求并重试", async () => {
  let calls = 0;
  const client = makeClient((_url, options) => new Promise((_resolve, reject) => {
    calls += 1;
    options.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
  }), { timeoutMs: 2, maxRetries: 1, backoffMs: [0] });
  await assert.rejects(() => client.fetchPopularVideos(1, 1), (error) => error.kind === "timeout" && error.attempts === 2);
  assert.equal(calls, 2);
});

test("热门和分区请求应用各自频控", async () => {
  const sleeps = [];
  const client = makeClient(async (url) => response({
    code: 0,
    data: url.includes("popular") ? { list: [] } : { archives: [] }
  }), {
    popularIntervalMs: 3000,
    categoryIntervalMs: 2000,
    sleep: async (ms) => sleeps.push(ms)
  });
  await client.fetchPopularVideos(1, 1);
  await client.fetchCategoryVideos(188, 1);
  assert.deepEqual(sleeps, [3000, 2000]);
});

test("非重试 API 错误立即返回", async () => {
  const client = makeClient(async () => response({ code: -404, message: "啥都木有" }));
  await assert.rejects(() => client.fetchVideoDetail("BV1xx411c7mD"), (error) => {
    assert.equal(error.kind, "api");
    assert.equal(error.attempts, 1);
    return true;
  });
});

function makeClient(fetchImpl, overrides = {}) {
  return new BilibiliApiClient({
    fetchImpl,
    sleep: async () => {},
    popularIntervalMs: 0,
    categoryIntervalMs: 0,
    detailIntervalMs: 0,
    maxRetries: 0,
    ...overrides
  });
}

function response(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

function rawVideo(overrides = {}) {
  return {
    bvid: "BV1xx411c7mD",
    aid: 1,
    title: "<em>测试</em> 视频",
    desc: "简介",
    owner: { mid: 2, name: "测试 UP" },
    pic: "//i0.hdslb.com/test.jpg",
    duration: "02:05",
    tid: 188,
    tname: "科技",
    pubdate: 1_700_000_000,
    stat: { view: 1_500_000, like: 100_000, favorite: 20_000 },
    ...overrides
  };
}
