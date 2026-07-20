import { CONTENT_TYPES, CREATOR_STYLES, TAXONOMY, TOPICS } from "../recommendation-core/taxonomy.mjs";
import { ORDINAL_LEVELS, TAG_CONFIDENCE_STATUSES } from "../recommendation-core/schema.mjs";

const PACE_VALUES = Object.freeze(["relaxed", "steady", "fast"]);
export const DEFAULT_SCENE_VALUES = Object.freeze(["scene_commute", "scene_sleep", "scene_focus", "scene_radio_talk"]);

export function buildVideoTaggingRequest(videos, sceneCards = []) {
  if (!Array.isArray(videos) || videos.length === 0) throw new TypeError("videos 必须是非空数组");
  const sceneIds = sceneValues(sceneCards);
  return {
    name: "bilibili_video_tags",
    instructions: videoTaggingInstructions(sceneCards),
    input: JSON.stringify({
      taxonomy_version: TAXONOMY.version,
      videos: videos.map(publicVideoInput)
    }),
    schema: videoTaggingSchema(sceneIds),
    maxOutputTokens: Math.max(1200, videos.length * 260)
  };
}

export function buildUserProfileRequest(userData) {
  return {
    name: "bilibili_user_profile",
    instructions: [
      "你是个人内容策展系统的用户偏好分析器。只根据用户主动提供的关注和收藏正向信号总结兴趣。",
      "不要从正向数据推断厌恶项；avoidance 由程序在用户明确确认后单独写入。",
      "权重范围 0 到 1：1.0 是核心兴趣，0.5 是一般兴趣。只使用给定规范词表。",
      `topics 词表：${TOPICS.join("、")}`,
      `content_types 词表：${CONTENT_TYPES.join("、")}`,
      `creator_styles 词表：${CREATOR_STYLES.join("、")}`,
      "输出一份简洁、可解释的初始画像；证据不足时降低权重，不要补造偏好。"
    ].join("\n"),
    input: JSON.stringify(userData),
    schema: userProfileSchema(),
    maxOutputTokens: 2400
  };
}

export function videoTaggingSchema(sceneIds = DEFAULT_SCENE_VALUES) {
  const confidenceProperties = Object.fromEntries([
    "topics", "content_types", "creator_styles", "information_density", "listenability",
    "visual_dependency", "emotional_intensity", "pace", "suitable_scenes"
  ].map((field) => [field, { type: "string", enum: TAG_CONFIDENCE_STATUSES }]));
  const item = {
    type: "object",
    additionalProperties: false,
    properties: {
      video_id: { type: "string" },
      topics: stringArray(TOPICS, 1, 6),
      content_types: stringArray(CONTENT_TYPES, 1, 4),
      creator_styles: stringArray(CREATOR_STYLES, 1, 3),
      information_density: { type: "string", enum: ORDINAL_LEVELS },
      listenability: { type: "string", enum: ORDINAL_LEVELS },
      visual_dependency: { type: "string", enum: ORDINAL_LEVELS },
      emotional_intensity: { type: "string", enum: ORDINAL_LEVELS },
      pace: { type: "string", enum: PACE_VALUES },
      suitable_scenes: stringArray(sceneIds, 0, sceneIds.length),
      field_confidence: {
        type: "object",
        additionalProperties: false,
        properties: confidenceProperties,
        required: Object.keys(confidenceProperties)
      },
      reasoning: { type: "string", maxLength: 240 }
    },
    required: [
      "video_id", "topics", "content_types", "creator_styles", "information_density", "listenability",
      "visual_dependency", "emotional_intensity", "pace", "suitable_scenes", "field_confidence", "reasoning"
    ]
  };
  return {
    type: "object",
    additionalProperties: false,
    properties: { results: { type: "array", minItems: 1, maxItems: 20, items: item } },
    required: ["results"]
  };
}

export function userProfileSchema() {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      name: { type: "string", maxLength: 40 },
      description: { type: "string", maxLength: 240 },
      topics: weightedVocabulary(TOPICS, 1, 20),
      content_types: weightedVocabulary(CONTENT_TYPES, 1, 12),
      creator_styles: weightedVocabulary(CREATOR_STYLES, 1, 10),
      duration_minutes: {
        type: "object",
        additionalProperties: false,
        properties: { min: { type: "number", minimum: 0, maximum: 600 }, max: { type: "number", minimum: 1, maximum: 600 } },
        required: ["min", "max"]
      },
      information_density: { type: "string", enum: ORDINAL_LEVELS },
      minimum_listenability: { type: "string", enum: ORDINAL_LEVELS },
      maximum_visual_dependency: { type: "string", enum: ORDINAL_LEVELS },
      maximum_emotional_intensity: { type: "string", enum: ORDINAL_LEVELS },
      pace: stringArray(PACE_VALUES, 1, 3),
      novelty_strength: { type: "number", minimum: 0, maximum: 1 },
      unfamiliar_creator_bonus: { type: "number", minimum: 0, maximum: 1 },
      reasoning: { type: "string", maxLength: 500 }
    },
    required: [
      "name", "description", "topics", "content_types", "creator_styles", "duration_minutes",
      "information_density", "minimum_listenability", "maximum_visual_dependency",
      "maximum_emotional_intensity", "pace", "novelty_strength", "unfamiliar_creator_bonus", "reasoning"
    ]
  };
}

function videoTaggingInstructions(sceneCards) {
  const scenes = sceneCards.map((scene) => ({
    scene_id: scene.scene_id,
    name: scene.name,
    intent: scene.intent,
    preferences: scene.preferences,
    exclusions: scene.hard_constraints
  }));
  return [
    "你是 B站视频内容标注器。逐条依据标题、UP主、分区、时长、公开统计和规则粗标签判断真实语义。",
    "分区与 rule_tags 只是低置信度上下文，标题语义冲突时必须以标题为准；娱乐搞笑内容不得因分区粗标签被标成科技。",
    `topics 词表：${TOPICS.join("、")}`,
    `content_types 词表：${CONTENT_TYPES.join("、")}`,
    `creator_styles 词表：${CREATOR_STYLES.join("、")}`,
    "scene_focus 是工作时的低干扰背景音，只适合白噪音、环境音、氛围音乐等低信息、高可听、低画面依赖内容，不适合教程或科技深度内容。",
    "scene_sleep 要低刺激、慢节奏；scene_commute 要适合音频且信息量适中；scene_radio_talk 要以稳定人声为主。",
    "每个字段独立报告 known / low_confidence / unknown；标题证据不足时不得统一报 known。",
    "reasoning 只写可核查的短理由，不输出隐藏思维过程。",
    `当前场景定义：${JSON.stringify(scenes)}`,
    "示例1：标题“雨声白噪音 3小时专注学习” → topics=[白噪音,环境音]，content_types=[环境音]，scene_focus。",
    "示例2（黄金集关键反例）：标题“这波躺赢了” → topics=[娱乐,搞笑]，content_types=[幽默吐槽]，不得标科技、工作流或任何 suitable_scenes。",
    "示例3：标题“AI Agent 从零入门教程” → topics=[AI,科技]，content_types=[教程]，高信息密度，不适合 scene_focus。"
  ].join("\n");
}

function publicVideoInput(video) {
  return {
    video_id: video.video_id,
    title: video.title,
    description: video.description ?? null,
    duration_seconds: video.duration_seconds,
    up_name: video.up_name,
    platform_category: video.capture_metadata?.platform_category ?? null,
    basic_stats: video.basic_stats ?? {},
    rule_tags: {
      topics: video.ai_tags?.topics ?? [],
      content_types: video.ai_tags?.content_types ?? [],
      creator_styles: video.ai_tags?.creator_styles ?? [],
      information_density: video.ai_tags?.information_density ?? "medium",
      listenability: video.ai_tags?.listenability ?? "medium",
      visual_dependency: video.ai_tags?.visual_dependency ?? "medium"
    }
  };
}

function sceneValues(sceneCards) {
  const values = sceneCards
    .map((scene) => String(scene?.scene_id ?? "").trim())
    .filter(Boolean);
  return Object.freeze([...new Set(values.length ? values : DEFAULT_SCENE_VALUES)]);
}

function stringArray(values, minItems, maxItems) {
  return { type: "array", minItems, maxItems, uniqueItems: true, items: { type: "string", enum: values } };
}

function weightedVocabulary(values, minItems, maxItems) {
  return {
    type: "array",
    minItems,
    maxItems,
    items: {
      type: "object",
      additionalProperties: false,
      properties: { name: { type: "string", enum: values }, weight: { type: "number", minimum: 0, maximum: 1 } },
      required: ["name", "weight"]
    }
  };
}
