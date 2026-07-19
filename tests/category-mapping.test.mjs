import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  getAllCategories,
  getCategoryByTid,
  resolveVideoCategory,
  findCategoriesByContentType,
  findCategoriesByTopic
} from "../src/data-collection/category-mapping.mjs";

const profiles = JSON.parse(await readFile(new URL("../data/user-profiles.json", import.meta.url), "utf8"));

test("13 个主要分区都有多个主题和内容类型", () => {
  const categories = getAllCategories();
  assert.equal(categories.length, 13);
  for (const category of categories) {
    assert.ok(category.topics.length >= 2, category.name);
    assert.ok(category.content_types.length >= 2, category.name);
  }
});

test("可以按分区 ID、主题和内容类型双向查询", () => {
  assert.equal(getCategoryByTid("188").name, "科技");
  assert.equal(getCategoryByTid(209).api_tid, 207);
  assert.equal(getCategoryByTid(37).api_tid, 180);
  assert.equal(getCategoryByTid(172).name, "游戏");
  assert.equal(getCategoryByTid(9999), null);
  assert.ok(findCategoriesByTopic("科技").some((category) => category.tid === 188));
  assert.ok(findCategoriesByContentType("游戏实况").some((category) => category.tid === 4));
  assert.deepEqual(findCategoriesByTopic(""), []);
});

test("热门视频的子分区 ID 和名称可归一化到产品分区", () => {
  assert.equal(resolveVideoCategory({ tid: 172, tname: "手机游戏" }).tid, 4);
  assert.equal(resolveVideoCategory({ tid: 207, tname: "财经商业" }).tid, 209);
  assert.equal(resolveVideoCategory({ tid: 179, tname: "人文历史" }).tid, 177);
  assert.equal(resolveVideoCategory({ tid: 95, tname: "数码" }).tid, 188);
});

test("映射表覆盖三份画像中可映射的主要兴趣", () => {
  const mappedTopics = new Set(getAllCategories().flatMap((category) => category.topics));
  const mappedContentTypes = new Set(getAllCategories().flatMap((category) => category.content_types));
  for (const profile of profiles) {
    const topicMatches = Object.keys(profile.interest_weights.topics).filter((topic) => mappedTopics.has(topic));
    const contentMatches = Object.keys(profile.interest_weights.content_types).filter((type) => mappedContentTypes.has(type));
    assert.ok(topicMatches.length >= 3, `${profile.profile_id} 主题映射不足`);
    assert.ok(contentMatches.length >= 3, `${profile.profile_id} 内容类型映射不足`);
  }
});
