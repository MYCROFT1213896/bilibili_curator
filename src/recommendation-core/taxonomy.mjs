export const TAXONOMY_VERSION = "4.1";

export const TOPICS = freezeVocabulary([
  "AI", "二次元", "人文", "人物", "兴趣探索", "创作", "动画", "历史", "商业", "娱乐",
  "宏观经济", "工作流", "工程", "影视", "搞笑", "故事", "数码", "旅行", "杂谈", "治愈",
  "游戏", "生活", "电竞", "知识科普", "社会观察", "科学", "科技", "纪录片", "综合", "美食",
  "行业分析", "读书", "财经", "资讯", "音乐", "鬼畜", "白噪音", "环境音", "氛围音乐"
]);

export const CONTENT_TYPES = freezeVocabulary([
  "人声杂谈", "内容分享", "动画剪辑", "创作", "创意", "幽默短片", "幽默吐槽", "影视解说", "播客",
  "故事叙述", "教程", "新闻盘点", "方法论", "旅行记录", "案例拆解", "深度分析", "游戏实况",
  "生活记录", "知识讲解", "纪录片解说", "访谈", "读书分享", "资讯解读", "音乐表演", "高能混剪",
  "环境音"
]);

export const CREATOR_STYLES = freezeVocabulary([
  "严谨理性", "叙事沉浸", "平实叙述", "幽默吐槽", "数据驱动", "松弛闲聊", "温和陪伴", "节奏明快", "视觉表达"
]);

export const TAXONOMY = Object.freeze({
  version: TAXONOMY_VERSION,
  topics: TOPICS,
  content_types: CONTENT_TYPES,
  creator_styles: CREATOR_STYLES
});

const VOCABULARY_SETS = Object.freeze({
  topics: new Set(TOPICS),
  content_types: new Set(CONTENT_TYPES),
  creator_styles: new Set(CREATOR_STYLES)
});

export function isTaxonomyValue(field, value) {
  const vocabulary = VOCABULARY_SETS[field];
  return Boolean(vocabulary && typeof value === "string" && vocabulary.has(value));
}

export function validateTaxonomyTags(tags) {
  const errors = [];
  for (const field of Object.keys(VOCABULARY_SETS)) {
    const values = tags?.[field];
    if (!Array.isArray(values)) {
      errors.push({ code: "invalid_taxonomy_array", field });
      continue;
    }
    for (const value of values) {
      if (!isTaxonomyValue(field, value)) errors.push({ code: "unknown_taxonomy_value", field, value });
    }
  }
  return errors;
}

export function assertTaxonomyTags(tags, context = "") {
  const errors = validateTaxonomyTags(tags);
  if (errors.length > 0) {
    const first = errors[0];
    const suffix = context ? ` (${context})` : "";
    throw new Error(`词表外标签 ${first.field}=${String(first.value)}${suffix}`);
  }
  return tags;
}

function freezeVocabulary(values) {
  const normalized = [...new Set(values.map((value) => String(value).trim()).filter(Boolean))];
  return Object.freeze(normalized.sort((left, right) => left.localeCompare(right, "zh-CN")));
}
