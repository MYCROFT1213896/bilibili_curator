import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  createEmptyFeedbackState,
  ELIGIBILITY_MODES,
  recommendForScene,
  scoreVideoForScene
} from "../src/recommendation-core/recommender.mjs";

const REFERENCE_TIME = "2026-07-10T10:00:00.000Z";
const sceneCards = await readJson("data/scene-cards.json");
const contentPool = await readJson("data/content-pool.json");
const userProfiles = await readJson("data/user-profiles.json");
const focusScene = sceneCards.find((scene) => scene.scene_id === "scene_focus");
const profile = userProfiles.find((item) => item.profile_id === "profile_tech_analyst");

const EXPECTED_PATH_A = {
  "profile_tech_analyst/scene_commute": [["BV1z2Kv6JECB", 0.879], ["BV1rDKz6AE3Y", 0.779], ["BV1tSNt63EwH", 0.761], ["BV1vNK66XEbA", 0.75], ["BV1PmNd6jEij", 0.731]],
  "profile_tech_analyst/scene_sleep": [["BV1z2Kv6JECB", 0.77], ["BV1e9Kc62EfC", 0.682], ["BV1xNNZ6XEH1", 0.608], ["BV1JxN86vE1s", 0.598], ["BV1muNE62Ehu", 0.585]],
  "profile_tech_analyst/scene_focus": [["BV1uNNt6GEXE", 0.71], ["BV1XhKr69EDd", 0.615], ["BV133NC6pET2", 0.608], ["BV1jVKA6XE6J", 0.604], ["BV1rXKr6zEBX", 0.601]],
  "profile_tech_analyst/scene_radio_talk": [["BV1z2Kv6JECB", 0.623], ["BV1oHNv6kEzB", 0.588], ["BV1vNK66XEbA", 0.586], ["BV1xNNZ6XEH1", 0.581], ["BV1PmNd6jEij", 0.578]],
  "profile_calm_listener/scene_commute": [["BV1z2Kv6JECB", 0.856], ["BV1e9Kc62EfC", 0.805], ["BV1xNNZ6XEH1", 0.707], ["BV1zRKz68EoD", 0.675], ["BV1WPNh6zEcx", 0.644]],
  "profile_calm_listener/scene_sleep": [["BV1JxN86vE1s", 0.762], ["BV1xNNZ6XEH1", 0.759], ["BV1e9Kc62EfC", 0.758], ["BV1z2Kv6JECB", 0.748], ["BV1mzKN6kEF3", 0.732]],
  "profile_calm_listener/scene_focus": [["BV1uNNt6GEXE", 0.804], ["BV1XhKr69EDd", 0.612], ["BV133NC6pET2", 0.604], ["BV1jVKA6XE6J", 0.601], ["BV1rXKr6zEBX", 0.597]],
  "profile_calm_listener/scene_radio_talk": [["BV1xNNZ6XEH1", 0.754], ["BV1h4KU6rEf4", 0.719], ["BV1JxN86vE1s", 0.715], ["BV1D4KU66EUG", 0.705], ["BV1mzKN6kEF3", 0.693]],
  "profile_visual_entertainment/scene_commute": [["BV1z2Kv6JECB", 0.717], ["BV1oHNv6kEzB", 0.643], ["BV1vNK66XEbA", 0.634], ["BV1PmNd6jEij", 0.623], ["BV1rDKz6AE3Y", 0.62]],
  "profile_visual_entertainment/scene_sleep": [["BV1WPNh6zEcx", 0.683], ["BV1W9KF6ZEUR", 0.674], ["BV1zRKz68EoD", 0.662], ["BV1z2Kv6JECB", 0.644], ["BV1muNE62Ehu", 0.632]],
  "profile_visual_entertainment/scene_focus": [["BV1uNNt6GEXE", 0.732], ["BV1XhKr69EDd", 0.716], ["BV133NC6pET2", 0.711], ["BV1jVKA6XE6J", 0.707], ["BV1rXKr6zEBX", 0.703]],
  "profile_visual_entertainment/scene_radio_talk": [["BV1oHNv6kEzB", 0.677], ["BV1zdKz6fERM", 0.632], ["BV1W9KF6ZEUR", 0.631], ["BV14nKK6yEKA", 0.622], ["BV1zRKz68EoD", 0.62]]
};

const EXPECTED_TOP_20_HASH = {
  "profile_tech_analyst/scene_commute": "40e3451932ece17d77b499c48d24c858925cca9dd5ad1c4aac12aef09e1fcbea",
  "profile_tech_analyst/scene_sleep": "6f8dcd32fd1b606607d8cf80bf7fa9adf220130fcfa85a976bb9667f32bbb56a",
  "profile_tech_analyst/scene_focus": "1f4c7efcee38fdd5945cfc79c80b7edff692ed5dfc39bcff3a5075bfa60a8999",
  "profile_tech_analyst/scene_radio_talk": "2eb457db8de2afd5526157f77e6df2e85b707177d661c930103b4bf5502a9213",
  "profile_calm_listener/scene_commute": "03a4e3636b2edc050d33904ad272decabac9775d112dad7d957712c5838ba759",
  "profile_calm_listener/scene_sleep": "53b5cc3653ed2b6798c8dee06f84e2f6e50bb73216c95aefc84535505721ab5e",
  "profile_calm_listener/scene_focus": "51cb1982a44975ce1be394f8f3d51eb31a445cd78c7d5d14f3cfb362a1a02f52",
  "profile_calm_listener/scene_radio_talk": "feebaa3f76577c24946ae78419dc0ce745a57eb34c9ca2d82d73936b6ba94531",
  "profile_visual_entertainment/scene_commute": "61795974d9cf33e272e8aae0d44666eb096dda033fe955459e622a9fd24f0126",
  "profile_visual_entertainment/scene_sleep": "f97dd3132eb0b6f1f42509ff1cd9e76f7eeaab55e259b174a7b9ca7df8db43cb",
  "profile_visual_entertainment/scene_focus": "953ca5f2773f95a6f0ccc3e35cd875764811962bdd3e45fa6d6bbea7d6035a15",
  "profile_visual_entertainment/scene_radio_talk": "942e86a86127341969bc10cba48f9f0cad2d95bbacb356565cd3058abfcd0bc7"
};

test("TASK-008 冻结 Path A 的 12 组 Top-20、Top-5、分数和 eligible 数量", () => {
  for (const userProfile of userProfiles) {
    for (const scene of sceneCards) {
      const result = recommendForScene(sceneCards, contentPool, scene.scene_id, userProfile, null, {
        now: REFERENCE_TIME,
        includeEligibleSnapshot: true,
        eligibilityMode: ELIGIBILITY_MODES.LEGACY
      });
      const key = `${userProfile.profile_id}/${scene.scene_id}`;
      assert.equal(result.diagnostics.eligibleCount, 350, key);
      assert.equal(createHash("sha256").update(result.eligibleSnapshot.map((item) => item.video.video_id).join("\n")).digest("hex"), "4bea9d4136d03af2456acf4816c6e31ba8921e74b7f62dc7cf6554baedf7c0a5", key);
      assert.deepEqual(result.candidates.slice(0, 5).map((item) => [item.video.video_id, item.score]), EXPECTED_PATH_A[key], key);
      assert.equal(createHash("sha256").update(result.candidates.slice(0, 20).map((item) => item.video.video_id).join("\n")).digest("hex"), EXPECTED_TOP_20_HASH[key], key);
    }
  }
});

test("TASK-008 冻结 Path A 的七类资格拒绝及正常通过行为", () => {
  const cases = [
    ["availability", { availability: "expired" }, {}, "视频当前不可用"],
    ["non-video", { content_kind: "bangumi" }, {}, "非普通视频内容"],
    ["blocked-creator", { up_name: "屏蔽用户" }, { blockedCreator: true }, "UP 主已被用户屏蔽"],
    ["dislike", {}, { content_feedback: "dislike" }, "该视频已被不喜欢"],
    ["not-fit", {}, { scene_feedback: { scene_focus: "not_fit_scene" } }, "该视频不适合当前场景"],
    ["saved", {}, { delivery_status: "saved" }, "该视频已稍后看"],
    ["skip", {}, { delivery_status: "skipped", skip_remaining: 2 }, "该视频仍在换一个抑制期"]
  ];

  for (const [id, videoPatch, statePatch, reason] of cases) {
    const video = makeVideo(id, videoPatch);
    const state = createEmptyFeedbackState(profile.profile_id);
    const patchedProfile = structuredClone(profile);
    if (statePatch.blockedCreator) patchedProfile.avoidance.blocked_creators = [video.up_name];
    else if (Object.keys(statePatch).length) state.videos[video.video_id] = { ...emptyVideoState(), ...statePatch };
    const result = scoreVideoForScene(video, focusScene, patchedProfile, state, {
      referenceTime: REFERENCE_TIME,
      eligibilityMode: ELIGIBILITY_MODES.LEGACY
    });
    assert.equal(result.eligible, false, id);
    assert.equal(result.reason, reason, id);
  }

  assert.equal(scoreVideoForScene(makeVideo("normal"), focusScene, profile, createEmptyFeedbackState(profile.profile_id), {
    referenceTime: REFERENCE_TIME,
    eligibilityMode: ELIGIBILITY_MODES.LEGACY
  }).eligible, true);
});

function makeVideo(id, patch = {}) {
  return {
    video_id: `test-${id}`,
    origin: "bilibili",
    content_kind: "video",
    is_ad: false,
    availability: "available",
    up_name: "普通用户",
    title: id,
    summary: "用于冻结资格行为的测试视频。",
    duration_seconds: 1200,
    published_at: "2026-07-08T10:00:00.000Z",
    quality_score: 0.7,
    basic_stats: { views: 1000, likes: 40, favorites: 10 },
    ai_tags: {
      topics: ["AI"],
      content_types: ["教程"],
      creator_styles: ["严谨理性"],
      information_density: "medium",
      listenability: "high",
      visual_dependency: "low",
      emotional_intensity: "low",
      pace: "steady",
      suitable_scenes: ["scene_focus"]
    },
    ...patch
  };
}

function emptyVideoState() {
  return {
    content_feedback: null,
    scene_feedback: {},
    delivery_status: "available",
    skip_remaining: 0,
    recommendation_count: 0,
    playback_count: 0,
    signals: { creators: [], topics: [], contentTypes: [], creatorStyles: [] }
  };
}

async function readJson(path) {
  return JSON.parse(await readFile(new URL(`../${path}`, import.meta.url), "utf8"));
}
