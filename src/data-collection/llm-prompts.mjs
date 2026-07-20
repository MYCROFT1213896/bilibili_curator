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
    "选择最小但充分的标签集合：不要用宽泛标签凑数，不要输出词表外同义词。军事内容映射到历史/科技/人文，心理与性格内容映射到人文/生活。",
    `topics 词表：${TOPICS.join("、")}`,
    `content_types 词表：${CONTENT_TYPES.join("、")}`,
    `creator_styles 词表：${CREATOR_STYLES.join("、")}`,
    "内容类型规则：微电影/短片是故事叙述而非高能混剪；软件安装修复是教程，涉及解决流程时加方法论；评测/深度体验是深度分析；解释原因、性格或原理是知识讲解；纯音乐/白噪音/ASMR背景声优先环境音。",
    "创作者风格规则：教程/评测/知识内容通常严谨理性，明确数据证据再加数据驱动；纪录片/历史/故事是叙事沉浸；微电影或强画面创作加视觉表达；搞笑吐槽用幽默吐槽，快节奏舞台/游戏可加节奏明快；治愈背景音用温和陪伴。",
    "属性规则：教程、软件操作、烹饪和游戏实况通常依赖画面；短视频不等于低画面依赖或低信息密度。纯背景音应 very_low 信息、very_high 可听、very_low 画面依赖。",
    "模式规则：ASMR/治愈吃播通常 very_low 信息、high 可听、medium 画面依赖、relaxed、温和陪伴，可适配 scene_sleep；游戏搞笑高光通常游戏实况+幽默吐槽、low 可听、very_high 画面依赖、fast，不适配任何场景。",
    "模式规则：均线/战法/操作策略属于教程+方法论，图表使画面依赖 high；相机/耳机/芯片等知识或体验属于科技+数码+知识科普/深度分析，通常严谨理性且画面依赖 high。",
    "模式规则：AI COVER/翻唱属于音乐表演+创作；人物冲突并以“不料/没想到/竟然”反转的短剧情通常是影视+娱乐+搞笑、影视解说+幽默吐槽；历史人物名句或事迹优先人物+历史+人文、故事叙述。",
    "模式规则：[中配]/[熟肉]的自然、历史或军机题材长视频通常是纪录片解说+知识讲解、叙事沉浸；即使依赖部分画面，只要主体是稳定解说仍可适配 scene_commute。",
    "scene_focus 是工作时的低干扰背景音，只适合白噪音、环境音、氛围音乐等低信息、高可听、低画面依赖内容，不适合教程或科技深度内容。",
    "scene_sleep 只收低刺激、慢节奏、可闭眼听的内容；scene_commute 要可主要靠听理解；scene_radio_talk 要稳定人声且低画面依赖。证据不足时 suitable_scenes=[]，不要为了覆盖场景而强行匹配。",
    "每个字段独立报告 known / low_confidence / unknown；标题证据不足时不得统一报 known。",
    "reasoning 只写可核查的短理由，不输出隐藏思维过程。",
    `当前场景定义：${JSON.stringify(scenes)}`,
    "示例1：标题“雨声白噪音 3小时专注学习” → topics=[白噪音,环境音]，content_types=[环境音]，scene_focus。",
    "示例2（黄金集关键反例）：标题“这波躺赢了” → topics=[娱乐,搞笑]，content_types=[幽默吐槽]，creator_styles=[幽默吐槽,节奏明快]，information_density=very_low，listenability=low，visual_dependency=high，emotional_intensity=high，pace=fast，suitable_scenes=[]；不得标科技或工作流。",
    "示例3：标题“AI Agent 从零入门教程” → topics=[AI,科技]，content_types=[教程]，creator_styles=[严谨理性]，高信息、高画面依赖，不适合 scene_focus。",
    "示例4：标题“城市里的最后一班车｜微电影” → topics=[影视,故事]，content_types=[故事叙述]，creator_styles=[叙事沉浸,视觉表达]，very_high 画面依赖，suitable_scenes=[]。",
    "示例5：标题“电脑组件安装失败修复指南” → topics=[科技,工作流]，content_types=[教程,方法论]，creator_styles=[严谨理性]，高画面依赖，suitable_scenes=[]。",
    "示例6：标题“战斗机如何改变现代空战｜纪录片” → topics=[历史,科技]，content_types=[纪录片解说,知识讲解]，creator_styles=[叙事沉浸,严谨理性]，可适配 scene_commute。"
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
