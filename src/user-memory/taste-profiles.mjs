/**
 * 交叉口味画像（TASK-006）
 *
 * 将用户观看历史的多维标签（主题 × 内容类型 × 创作者风格）聚合为
 * 有名字的"口味"，解决单维度平铺标签无法表达组合偏好的问题。
 *
 * 例：用户喜欢"AI"也喜欢"教程"，但"AI+教程"（严肃学习）和
 *    "AI+吐槽"（轻松了解）是两种截然不同的消费场景，
 *    本模块将它们量化为不同权重的口味。
 */

/**
 * 预定义口味模板。
 * 每条模板描述一种典型的内容组合，覆盖本项目主要用户群体的收听场景。
 *
 * 评分算法：对每个视频 event，计算其标签与模板的三维重叠度，
 * 加权汇总后归一化到 [0, 1]。
 */
export const TASTE_TEMPLATES = Object.freeze([
  {
    taste_id: "serious_learning",
    label: "严肃学习",
    description: "深度技术/知识内容，注重信息密度和准确性",
    topics: ["AI", "科技", "知识科普", "科学", "工程", "工作流"],
    content_types: ["教程", "深度分析", "知识讲解", "方法论", "案例拆解"],
    creator_styles: ["严谨理性", "数据驱动"]
  },
  {
    taste_id: "light_discovery",
    label: "轻松了解",
    description: "轻松了解科技/行业动态，娱乐性与信息量并重",
    topics: ["AI", "科技", "资讯", "行业分析", "商业"],
    content_types: ["资讯解读", "人声杂谈", "幽默吐槽", "播客"],
    creator_styles: ["幽默吐槽", "松弛闲聊", "平实叙述"]
  },
  {
    taste_id: "narrative_immersion",
    label: "沉浸叙事",
    description: "历史、人文、纪录片，喜欢完整故事线和深度沉浸",
    topics: ["历史", "人文", "纪录片", "故事", "社会观察", "知识科普"],
    content_types: ["故事叙述", "纪录片解说", "深度分析", "影视解说"],
    creator_styles: ["叙事沉浸", "严谨理性", "平实叙述"]
  },
  {
    taste_id: "light_entertainment",
    label: "轻松娱乐",
    description: "搞笑、游戏、二次元，追求即时快乐和放松",
    topics: ["搞笑", "游戏", "电竞", "鬼畜", "二次元", "动画", "娱乐"],
    content_types: ["幽默短片", "幽默吐槽", "游戏实况", "动画剪辑", "高能混剪"],
    creator_styles: ["幽默吐槽", "节奏明快"]
  },
  {
    taste_id: "life_healing",
    label: "生活治愈",
    description: "日常生活、美食、旅行、白噪音，追求放松和陪伴感",
    topics: ["生活", "美食", "旅行", "治愈", "白噪音", "环境音", "氛围音乐"],
    content_types: ["生活记录", "旅行记录", "环境音", "人声杂谈"],
    creator_styles: ["松弛闲聊", "温和陪伴", "叙事沉浸"]
  },
  {
    taste_id: "finance_business",
    label: "财经商业",
    description: "财经、商业、宏观经济，注重逻辑和数据",
    topics: ["财经", "商业", "宏观经济", "行业分析", "社会观察"],
    content_types: ["深度分析", "资讯解读", "案例拆解", "方法论", "新闻盘点"],
    creator_styles: ["严谨理性", "数据驱动", "平实叙述"]
  },
  {
    taste_id: "culture_entertainment",
    label: "文化娱乐",
    description: "影视、音乐、人物访谈，娱乐性与文化性兼顾",
    topics: ["影视", "音乐", "娱乐", "人物", "创作", "资讯"],
    content_types: ["访谈", "资讯解读", "音乐表演", "影视解说", "新闻盘点"],
    creator_styles: ["节奏明快", "平实叙述", "叙事沉浸"]
  }
]);

/** 只保留权重高于此阈值的口味 */
const TASTE_WEIGHT_THRESHOLD = 0.05;

/** 最多保留多少个口味 */
const MAX_TASTE_PROFILES = 7;

/**
 * 从已打标的 events 构建用户口味画像。
 *
 * @param {Array<{ event: object, tags: { topics: string[], content_types: string[], creator_styles: string[] } }>} taggedEvents
 * @param {object} [options]
 * @param {Function} [options.engagementWeight]  计算事件参与度权重的函数，默认等权 1
 * @returns {TasteProfile[]}  权重从高到低排序
 */
export function buildTasteProfiles(taggedEvents, options = {}) {
  if (!Array.isArray(taggedEvents) || taggedEvents.length === 0) return [];

  const weightFn = typeof options.engagementWeight === "function"
    ? options.engagementWeight
    : defaultEngagementWeight;

  // 各模板的加权累计分
  const templateScores = new Array(TASTE_TEMPLATES.length).fill(0);
  let totalWeight = 0;

  for (const item of taggedEvents) {
    const tags = item?.tags;
    if (!tags) continue;
    const eventWeight = Math.max(0, weightFn(item.event));
    if (eventWeight === 0) continue;
    totalWeight += eventWeight;

    for (let i = 0; i < TASTE_TEMPLATES.length; i += 1) {
      const overlap = computeTemplateOverlap(tags, TASTE_TEMPLATES[i]);
      if (overlap > 0) templateScores[i] += eventWeight * overlap;
    }
  }

  if (totalWeight === 0) return [];

  // 归一化并过滤
  const results = TASTE_TEMPLATES
    .map((template, i) => ({
      taste_id: template.taste_id,
      label: template.label,
      weight: round(Math.min(1, templateScores[i] / totalWeight))
    }))
    .filter((t) => t.weight >= TASTE_WEIGHT_THRESHOLD)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, MAX_TASTE_PROFILES);

  return results;
}

/**
 * 将视频标签与用户口味画像匹配，返回口味维度的综合分。
 *
 * @param {{ topics: string[], content_types: string[], creator_styles: string[] }} videoTags
 * @param {TasteProfile[]} tasteProfiles  来自 profile.taste_profiles
 * @param {object} [options]
 * @param {object} [options.scene] 当前 Scene Card；缺失时保持纯口味匹配
 * @returns {{ score: number, matchedTastes: string[] }}
 */
export function tasteProfileScore(videoTags, tasteProfiles, options = {}) {
  if (!Array.isArray(tasteProfiles) || tasteProfiles.length === 0) {
    return { score: 0, matchedTastes: [] };
  }

  const matchedTastes = [];
  let maxScore = 0;
  let weightedSum = 0;
  let weightSum = 0;

  for (const taste of tasteProfiles) {
    const template = TASTE_TEMPLATES.find((t) => t.taste_id === taste.taste_id);
    if (!template) continue;

    const overlap = computeTemplateOverlap(videoTags, template);
    if (overlap <= 0) continue;

    const sceneAlignment = tasteSceneAlignment(template, options.scene);
    const contribution = taste.weight * overlap * sceneAlignment;
    weightedSum += contribution;
    weightSum += taste.weight;
    if (contribution > maxScore) maxScore = contribution;
    if (overlap >= 0.25) matchedTastes.push(taste.label);
  }

  const rawScore = weightSum > 0
    ? clamp01(maxScore * 0.6 + (weightedSum / weightSum) * 0.4)
    : 0;

  return { score: round(rawScore), matchedTastes };
}

export function tasteSceneAlignment(template, scene) {
  const preferences = scene?.preferences;
  if (!preferences) return 1;
  const topic = maximumPreference(template.topics, preferences.topics);
  const contentType = maximumPreference(template.content_types, preferences.content_types);
  const creatorStyle = maximumPreference(template.creator_styles, preferences.creator_styles);
  const explicitAlignment = topic * 0.50 + contentType * 0.35 + creatorStyle * 0.15;
  return clamp01(0.35 + explicitAlignment * 0.65);
}

/**
 * 计算视频标签与口味模板的三维交叉匹配度 [0, 1]。
 *
 * 边际信号占 0.80，主题×类型的共现占 0.15，
 * 主题×类型×风格的三维共现占 0.05。非线性交互项确保
 * “AI+教程”和“AI+轻松吐槽”不会因为边际标签相同而被视为同一种口味。
 */
export function computeTemplateOverlap(tags, template) {
  const topicOverlap = overlapRatio(tags.topics ?? [], template.topics);
  const typeOverlap = overlapRatio(tags.content_types ?? [], template.content_types);
  const styleOverlap = overlapRatio(tags.creator_styles ?? [], template.creator_styles);

  // 至少主题或内容类型有重叠才算匹配
  if (topicOverlap === 0 && typeOverlap === 0) return 0;

  const marginalScore = topicOverlap * 0.40 + typeOverlap * 0.30 + styleOverlap * 0.10;
  const topicTypeInteraction = Math.sqrt(topicOverlap * typeOverlap) * 0.15;
  const threeWayInteraction = Math.cbrt(topicOverlap * typeOverlap * styleOverlap) * 0.05;
  return clamp01(marginalScore + topicTypeInteraction + threeWayInteraction);
}

function defaultEngagementWeight(event) {
  if (!event) return 1;
  if (event.source === "favorites") return 1.25;
  if (event.source === "follows") return 0.7;
  const completion = event.completion_ratio === null || event.completion_ratio === undefined
    ? 0.5 : event.completion_ratio;
  return 0.25 + completion * 0.75 + (event.is_favorite ? 0.25 : 0) + (event.is_liked ? 0.15 : 0);
}

function overlapRatio(videoTags, templateTags) {
  if (videoTags.length === 0) return 0;
  const templateSet = new Set(templateTags);
  const overlap = videoTags.filter((t) => templateSet.has(t)).length;
  return overlap / videoTags.length;
}

function maximumPreference(templateTags, sceneWeights = {}) {
  return templateTags.reduce((maximum, tag) => Math.max(maximum, Number(sceneWeights?.[tag]) || 0), 0);
}

function clamp01(v) { return Math.min(1, Math.max(0, v)); }
function round(v) { return Math.round(v * 1_000_000) / 1_000_000; }

/**
 * @typedef {{ taste_id: string, label: string, weight: number }} TasteProfile
 */
