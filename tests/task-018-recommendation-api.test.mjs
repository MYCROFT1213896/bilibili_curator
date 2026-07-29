import test from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createRecommendationApiServer,
  RecommendationService
} from "../src/api/index.mjs";
import {
  BilibiliApiError
} from "../src/data-collection/bilibili-api-client.mjs";
import {
  VideoAvailabilityChecker,
  VIDEO_AVAILABILITY_STATUS
} from "../src/data-collection/video-availability.mjs";
import {
  ELIGIBILITY_MODES,
  evaluateEligibility,
  recordPlayback,
  recordRecommendation
} from "../src/recommendation-core/recommender.mjs";

const rootDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NOW = "2026-07-28T07:00:00.000Z";

test("一次性推荐返回一个实时验证候选，重复请求幂等且下一请求硬去重", async () => {
  const fixture = await createServiceFixture();
  try {
    const first = await fixture.service.recommend(recommendInput("req_task018-first"));
    assert.equal(first.ok, true);
    assert.equal(first.status, "degraded");
    assert.match(first.recommendation.bvid, /^BV[0-9A-Za-z]{10}$/);
    assert.equal(first.availability.status, "available");
    assert.equal(first.fallback_used, true);

    const duplicate = await fixture.service.recommend(recommendInput("req_task018-first"));
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.recommendation.recommendation_id, first.recommendation.recommendation_id);

    const second = await fixture.service.recommend(recommendInput("req_task018-second"));
    assert.notEqual(second.recommendation.bvid, first.recommendation.bvid);
  } finally {
    await fixture.cleanup();
  }
});

test("明确下架候选会被本轮排除并尝试下一个候选", async () => {
  const checked = [];
  const fixture = await createServiceFixture({
    availabilityChecker: {
      async check(bvid) {
        checked.push(bvid);
        return availability(
          checked.length === 1 ? VIDEO_AVAILABILITY_STATUS.UNAVAILABLE : VIDEO_AVAILABILITY_STATUS.AVAILABLE,
          bvid,
          checked.length === 1 ? "BILIBILI_REJECTED_VIDEO" : "VERIFIED"
        );
      }
    }
  });
  try {
    const result = await fixture.service.recommend(recommendInput("req_task018-rotate"));
    assert.equal(result.status, "degraded");
    assert.equal(checked.length, 2);
    assert.notEqual(result.recommendation.bvid, checked[0]);
    assert.equal(result.recommendation.bvid, checked[1]);
  } finally {
    await fixture.cleanup();
  }
});

test("B站无法验证和请求超时都安全返回无结果", async () => {
  const unknownFixture = await createServiceFixture({
    availabilityChecker: {
      async check(bvid) {
        return availability(VIDEO_AVAILABILITY_STATUS.UNKNOWN, bvid, "BILIBILI_NETWORK_ERROR");
      }
    }
  });
  try {
    const unknown = await unknownFixture.service.recommend(recommendInput("req_task018-unknown"));
    assert.equal(unknown.status, "no_suitable_video");
    assert.equal(unknown.reason_code, "BILIBILI_NETWORK_ERROR");
    assert.equal(unknown.retryable, true);
  } finally {
    await unknownFixture.cleanup();
  }

  let nowMs = Date.parse(NOW);
  const timeoutFixture = await createServiceFixture({
    clock: () => new Date(nowMs),
    deadlineMs: 20_000,
    availabilityChecker: {
      async check(bvid) {
        nowMs += 20_001;
        return availability(VIDEO_AVAILABILITY_STATUS.AVAILABLE, bvid, "VERIFIED");
      }
    }
  });
  try {
    const timeout = await timeoutFixture.service.recommend(recommendInput("req_task018-timeout"));
    assert.equal(timeout.status, "no_suitable_video");
    assert.equal(timeout.reason_code, "REQUEST_DEADLINE_EXCEEDED");
    assert.equal(timeout.recommendation, null);
  } finally {
    await timeoutFixture.cleanup();
  }
});

test("反馈支持新类型、保持幂等并拒绝跨画像写入", async () => {
  const fixture = await createServiceFixture();
  try {
    const recommendation = await fixture.service.recommend(recommendInput("req_task018-feedback"));
    const feedback = {
      event_id: "evt_task018_visual",
      profile_id: "profile_tech_analyst",
      recommendation_id: recommendation.recommendation.recommendation_id,
      type: "visual_dependent"
    };
    const accepted = await fixture.service.feedback(feedback);
    assert.equal(accepted.status, "accepted");
    assert.equal(accepted.type, "visual_dependent");
    const duplicate = await fixture.service.feedback(feedback);
    assert.equal(duplicate.status, "duplicate");
    assert.equal(duplicate.applied, false);
    await assert.rejects(
      fixture.service.feedback({ ...feedback, event_id: "evt_task018_cross", profile_id: "profile_calm_listener" }),
      (error) => error.code === "PROFILE_RECOMMENDATION_MISMATCH"
    );
  } finally {
    await fixture.cleanup();
  }
});

test("realtime-hard-v2 对最近 50 次展示和已播放内容执行硬排除", async () => {
  const profiles = JSON.parse(await readFixture("data/user-profiles.json"));
  const scenes = JSON.parse(await readFixture("data/scene-cards.json"));
  const pool = JSON.parse(await readFixture("data/content-pool.json"));
  const profile = profiles.find((item) => item.profile_id === "profile_tech_analyst");
  const scene = scenes.find((item) => item.scene_id === "scene_commute");
  const video = pool.items.find((item) => item.availability === "available");
  const empty = {
    schema_version: "3.0",
    profile_id: profile.profile_id,
    recommendation_round: 0,
    last_recommended_by_scene: {},
    applied_harness_event_ids: [],
    videos: {}
  };
  const recommended = recordRecommendation(empty, {
    profileId: profile.profile_id,
    sceneId: scene.scene_id,
    video
  });
  const recent = evaluateEligibility(video, scene, profile, recommended, {
    eligibilityMode: ELIGIBILITY_MODES.REALTIME_HARD
  });
  assert.equal(recent.eligible, false);
  assert.equal(recent.code, "recently_recommended");

  const played = recordPlayback(empty, { profileId: profile.profile_id, video });
  const alreadyPlayed = evaluateEligibility(video, scene, profile, played, {
    eligibilityMode: ELIGIBILITY_MODES.REALTIME_HARD
  });
  assert.equal(alreadyPlayed.eligible, false);
  assert.equal(alreadyPlayed.code, "already_played");
});

test("可用性检查区分可播放、明确失效和暂时无法验证", async () => {
  const available = new VideoAvailabilityChecker({
    clock: () => new Date(NOW),
    client: { async fetchVideoDetail(bvid) { return { bvid }; } }
  });
  assert.equal(
    (await available.check("BV1xx411c7mD")).status,
    VIDEO_AVAILABILITY_STATUS.AVAILABLE
  );

  const unavailable = new VideoAvailabilityChecker({
    clock: () => new Date(NOW),
    client: {
      async fetchVideoDetail() {
        throw new BilibiliApiError("不存在", { kind: "api", retryable: false });
      }
    }
  });
  assert.equal(
    (await unavailable.check("BV1xx411c7mD")).status,
    VIDEO_AVAILABILITY_STATUS.UNAVAILABLE
  );

  const unknown = new VideoAvailabilityChecker({
    clock: () => new Date(NOW),
    client: {
      async fetchVideoDetail() {
        throw new BilibiliApiError("超时", { kind: "timeout", retryable: true });
      }
    }
  });
  const unknownResult = await unknown.check("BV1xx411c7mD");
  assert.equal(unknownResult.status, VIDEO_AVAILABILITY_STATUS.UNKNOWN);
  assert.equal(unknownResult.code, "BILIBILI_TIMEOUT");
});

test("HTTP API 只监听本机、要求令牌并严格校验 JSON", async () => {
  await assert.rejects(
    createRecommendationApiServer({ host: "0.0.0.0", service: fakeService() }),
    (error) => error.code === "NON_LOOPBACK_BIND_REJECTED"
  );
  const api = await createRecommendationApiServer({
    port: 0,
    token: "task018_test_token_123456789",
    service: fakeService()
  });
  try {
    const forbidden = await fetch(`${api.url}/health`);
    assert.equal(forbidden.status, 403);

    const invalid = await fetch(`${api.url}/recommend`, {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "x-curator-token": api.token
      },
      body: "{}"
    });
    assert.equal(invalid.status, 415);

    const recommended = await fetch(`${api.url}/recommend`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${api.token}`
      },
      body: JSON.stringify(recommendInput("req_task018-http"))
    });
    assert.equal(recommended.status, 200);
    assert.equal((await recommended.json()).status, "degraded");
  } finally {
    await new Promise((resolveClose, reject) => api.server.close((error) =>
      error ? reject(error) : resolveClose()
    ));
  }
});

async function createServiceFixture(options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "task018-api-"));
  const dataDirectory = join(directory, "data");
  const stateDirectory = join(directory, "runtime");
  await mkdir(dataDirectory, { recursive: true });
  for (const name of ["user-profiles.json", "scene-cards.json", "content-pool.json"]) {
    await copyFile(join(rootDirectory, "data", name), join(dataDirectory, name));
  }
  const clock = options.clock ?? (() => new Date(NOW));
  const availabilityChecker = options.availabilityChecker ?? {
    async check(bvid) {
      return availability(VIDEO_AVAILABILITY_STATUS.AVAILABLE, bvid, "VERIFIED");
    }
  };
  return {
    directory,
    service: new RecommendationService({
      rootDirectory,
      dataDirectory,
      stateDirectory,
      clock,
      availabilityChecker,
      deadlineMs: options.deadlineMs
    }),
    cleanup: () => rm(directory, { recursive: true, force: true })
  };
}

function recommendInput(requestId) {
  return {
    request_id: requestId,
    profile_id: "profile_tech_analyst",
    scene_id: "scene_commute"
  };
}

function availability(status, bvid, code) {
  return {
    schema_version: "1.0",
    status,
    bvid,
    checked_at: NOW,
    code,
    retryable: status === VIDEO_AVAILABILITY_STATUS.UNKNOWN
  };
}

function fakeService() {
  return {
    async recommend() {
      return {
        ok: true,
        status: "degraded",
        recommendation: {
          recommendation_id: "rec_task018-http",
          title: "受控测试候选",
          bvid: "BV1xx411c7mD",
          url: "https://www.bilibili.com/video/BV1xx411c7mD",
          duration_seconds: 1200,
          reason: "测试"
        },
        trace_id: "trc_task018-http",
        fallback_used: true
      };
    },
    async feedback() {
      return { ok: true, status: "accepted" };
    }
  };
}

function readFixture(path) {
  return import("node:fs/promises").then(({ readFile }) =>
    readFile(join(rootDirectory, path), "utf8")
  );
}
