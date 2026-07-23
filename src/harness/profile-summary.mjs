import { normalizeUserProfile } from "../recommendation-core/recommender.mjs";

export const PROFILE_SUMMARY_MIN_CHARS = 200;
export const PROFILE_SUMMARY_MAX_CHARS = 400;

export function generateProfileSummary(value) {
  const profile = normalizeUserProfile(value);
  const interests = profile.interest_weights;
  const preferences = profile.consumption_preferences;
  const topics = topWeighted(interests.topics, 5);
  const contentTypes = topWeighted(interests.content_types, 4);
  const creatorStyles = topWeighted(interests.creator_styles, 3);
  const tastes = [...(profile.taste_profiles ?? [])]
    .sort((left, right) => Number(right.weight ?? 0) - Number(left.weight ?? 0))
    .slice(0, 3)
    .map((item) => item.label ?? item.name ?? item.taste_id)
    .filter(Boolean);
  const avoidance = profile.avoidance ?? {};
  const duration = preferences.duration_minutes ?? { min: 8, max: 90 };

  const sentences = [
    `用户画像为“${profile.name || "默认用户"}”，当前摘要只用于推荐终选，不替代外部完整画像。`,
    `长期较强兴趣依次包括${formatWeighted(topics, "暂无稳定主题")}；偏好的内容形态包括${formatWeighted(contentTypes, "尚未形成稳定类型偏好")}。`,
    `较合拍的创作者风格是${formatWeighted(creatorStyles, "暂无明确风格偏好")}，${tastes.length ? `交叉口味更接近${tastes.join("、")}` : "目前没有足够证据形成交叉口味标签"}。`,
    `通常适合${duration.min ?? 0}至${duration.max ?? 120}分钟内容，信息密度偏${levelName(preferences.information_density)}，最低可听性要求为${levelName(preferences.minimum_listenability)}，可接受的最高画面依赖为${levelName(preferences.maximum_visual_dependency)}。`,
    `需要避开${listOrDefault(avoidance.topics, "无明确回避主题")}；内容类型回避为${listOrDefault(avoidance.content_types, "无")}；已屏蔽创作者${avoidance.blocked_creators?.length ? `${avoidance.blocked_creators.length}位` : "为零"}。`,
    "终选时应结合当前场景、对话中的临时要求和候选公开信息；若摘要与用户当下明确表达冲突，以当下表达为准，并且不得从沉默推断接受或偏好。"
  ];

  let summary = sentences.join("");
  if (countCharacters(summary) < PROFILE_SUMMARY_MIN_CHARS) {
    summary += "推荐理由应说明候选与当前场景的直接关系，不泄露实验路径、排名或内部打分。";
  }
  return truncateCharacters(summary, PROFILE_SUMMARY_MAX_CHARS);
}

export function countCharacters(value) {
  return Array.from(String(value)).length;
}

function topWeighted(value = {}, limit) {
  return Object.entries(value)
    .filter(([, weight]) => Number.isFinite(Number(weight)) && Number(weight) > 0)
    .sort((left, right) => Number(right[1]) - Number(left[1]) || left[0].localeCompare(right[0]))
    .slice(0, limit);
}

function formatWeighted(entries, fallback) {
  if (!entries.length) return fallback;
  return entries.map(([name, weight]) => `${name}（${Number(weight).toFixed(2)}）`).join("、");
}

function listOrDefault(value, fallback) {
  return Array.isArray(value) && value.length ? value.slice(0, 5).join("、") : fallback;
}

function levelName(value) {
  return ({ very_low: "很低", low: "低", medium: "中等", high: "高", very_high: "很高" })[value] ?? "中等";
}

function truncateCharacters(value, maximum) {
  const characters = Array.from(value);
  if (characters.length <= maximum) return value;
  return `${characters.slice(0, maximum - 1).join("")}。`;
}
