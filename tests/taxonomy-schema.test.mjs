import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { getAllCategories } from "../src/data-collection/category-mapping.mjs";
import { tagVideo } from "../src/data-collection/rule-based-tagger.mjs";
import {
  CONTENT_TYPES,
  CREATOR_STYLES,
  TOPICS,
  isTaxonomyValue,
  validateTaxonomyTags
} from "../src/recommendation-core/taxonomy.mjs";
import { validateVideoItem } from "../src/recommendation-core/schema.mjs";
import { makeRawVideo } from "./helpers/fake-bilibili.mjs";

const sceneCards = await readJson("../data/scene-cards.json");
const profiles = await readJson("../data/user-profiles.json");

test("规范词表覆盖分区映射、场景与画像中的所有标签", () => {
  const tags = { topics: [], content_types: [], creator_styles: [] };
  for (const category of getAllCategories()) {
    tags.topics.push(...category.topics);
    tags.content_types.push(...category.content_types);
  }
  for (const scene of sceneCards) {
    tags.topics.push(...Object.keys(scene.preferences.topics), ...(scene.hard_constraints?.excluded_topics ?? []));
    tags.content_types.push(...Object.keys(scene.preferences.content_types), ...(scene.hard_constraints?.excluded_content_types ?? []));
    tags.creator_styles.push(...Object.keys(scene.preferences.creator_styles));
  }
  for (const profile of profiles) {
    tags.topics.push(...Object.keys(profile.interest_weights.topics), ...(profile.avoidance?.topics ?? []));
    tags.content_types.push(...Object.keys(profile.interest_weights.content_types), ...(profile.avoidance?.content_types ?? []));
    tags.creator_styles.push(...Object.keys(profile.interest_weights.creator_styles), ...(profile.avoidance?.creator_styles ?? []));
  }
  assert.deepEqual(validateTaxonomyTags(tags), []);
});

test("规范词表包含环境音扩展且拒绝词表外标签", () => {
  for (const value of ["白噪音", "环境音", "氛围音乐"]) assert.ok(TOPICS.includes(value));
  assert.ok(CONTENT_TYPES.includes("环境音"));
  assert.ok(CREATOR_STYLES.includes("温和陪伴"));
  assert.equal(isTaxonomyValue("topics", "AI"), true);
  assert.equal(isTaxonomyValue("topics", "凭空发明"), false);
  assert.deepEqual(validateTaxonomyTags({
    topics: ["凭空发明"], content_types: ["教程"], creator_styles: ["严谨理性"]
  }), [{ code: "unknown_taxonomy_value", field: "topics", value: "凭空发明" }]);
});

test("schema 4.0 接受合法 llm-v1 标签并拒绝错误状态组合", () => {
  const video = tagVideo(makeRawVideo(711));
  video.ai_tags.tagging_metadata = {
    ...video.ai_tags.tagging_metadata,
    source: "llm-v1",
    version: "1.0.0",
    confidence: 0.91,
    needs_llm_enrichment: false
  };
  assert.deepEqual(validateVideoItem(video), []);
  video.ai_tags.tagging_metadata.needs_llm_enrichment = true;
  assert.ok(validateVideoItem(video).some((error) => error.code === "invalid_enrichment_flag"));
  video.ai_tags.tagging_metadata.source = "unknown-v1";
  assert.ok(validateVideoItem(video).some((error) => error.code === "invalid_tagging_source"));
});

async function readJson(relativePath) {
  return JSON.parse(await readFile(new URL(relativePath, import.meta.url), "utf8"));
}
