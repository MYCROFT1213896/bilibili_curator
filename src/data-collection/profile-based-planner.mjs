import { getAllCategories } from "./category-mapping.mjs";
import { isTaxonomyValue } from "../recommendation-core/taxonomy.mjs";

const HIGH_QUOTA = 30;
const MEDIUM_QUOTA = 15;
const LOW_QUOTA = 10;

export function calculateCategoryWeight(category, userProfile) {
  assertProfile(userProfile);
  const avoidance = userProfile.avoidance ?? {};
  const avoidedTopic = firstOverlap(category.topics, avoidance.topics);
  const avoidedType = firstOverlap(category.content_types, avoidance.content_types);
  if (avoidedTopic || avoidedType) {
    return {
      weight: 0,
      avoided: true,
      reason: `在 avoidance 中：${avoidedTopic ?? avoidedType}`,
      matches: []
    };
  }

  const interests = userProfile.interest_weights ?? {};
  const topicMatches = weightedMatches(category.topics, interests.topics, "topics");
  const contentMatches = weightedMatches(category.content_types, interests.content_types, "content_types");
  const matches = [...topicMatches, ...contentMatches].sort((left, right) => right.weight - left.weight);
  const weight = matches[0]?.weight ?? 0;
  return {
    weight,
    avoided: false,
    reason: matches.length ? `匹配 ${matches[0].kind}：${matches[0].value}` : "无直接画像匹配",
    matches
  };
}

export function allocateQuota(userProfile, totalQuota = 200, categories = getAllCategories()) {
  assertPositiveInteger(totalQuota, "totalQuota");
  if (!Array.isArray(categories) || categories.length === 0) throw new TypeError("categories 必须是非空数组");

  const evaluated = categories.map((category) => {
    const match = calculateCategoryWeight(category, userProfile);
    return {
      ...category,
      weight: match.weight,
      avoided: match.avoided,
      reason: match.reason,
      baseQuota: quotaForWeight(match.weight)
    };
  });
  const active = evaluated.filter((category) => category.baseQuota > 0);
  if (active.length === 0) return defaultPlan(userProfile, totalQuota, evaluated);

  const allocated = normalizeQuotas(active, totalQuota);
  const categoriesWithQuota = evaluated.map((category) => ({
    tid: category.tid,
    api_tid: category.api_tid,
    name: category.name,
    topics: [...category.topics],
    content_types: [...category.content_types],
    quota: allocated.get(category.tid) ?? 0,
    weight: round(category.weight),
    reason: category.reason
  }));
  return {
    profile_id: userProfile.profile_id,
    categories: categoriesWithQuota,
    total_quota: sumQuota(categoriesWithQuota),
    used_default_plan: false
  };
}

export function planForAllProfiles(profiles, totalQuota = 200, categories = getAllCategories()) {
  if (!Array.isArray(profiles) || profiles.length === 0) throw new TypeError("profiles 必须是非空数组");
  return profiles.map((profile) => allocateQuota(profile, totalQuota, categories));
}

export function planForSceneCards(sceneCards, totalQuota = 200, categories = getAllCategories()) {
  if (!Array.isArray(sceneCards)) throw new TypeError("sceneCards 必须是数组");
  return sceneCards
    .filter((scene) => scene?.scene_id && scene?.preferences)
    .map((scene) => allocateQuota(sceneDemandProfile(scene), totalQuota, categories));
}

export function planForProfilesAndScenes(profiles, sceneCards = [], totalQuota = 200, categories = getAllCategories()) {
  const profilePlans = planForAllProfiles(profiles, totalQuota, categories);
  const scenePlans = planForSceneCards(sceneCards, totalQuota, categories);
  const plans = [...profilePlans, ...scenePlans];
  return {
    plans,
    mergedPlan: mergePlans(plans, totalQuota),
    demandSources: {
      profile_ids: profilePlans.map((plan) => plan.profile_id),
      scene_ids: scenePlans.map((plan) => plan.profile_id.replace(/^supply_/, ""))
    }
  };
}

export function mergePlans(plans, totalQuota = 200) {
  assertPositiveInteger(totalQuota, "totalQuota");
  if (!Array.isArray(plans) || plans.length === 0) throw new TypeError("plans 必须是非空数组");
  const categoryMap = new Map();
  for (const plan of plans) {
    for (const category of plan.categories ?? []) {
      const existing = categoryMap.get(category.tid);
      if (!existing) {
        categoryMap.set(category.tid, { ...category, quota: category.quota, profile_ids: [plan.profile_id] });
      } else {
        existing.quota = Math.max(existing.quota, category.quota);
        existing.weight = Math.max(existing.weight, category.weight);
        if (category.quota > 0) existing.profile_ids.push(plan.profile_id);
      }
    }
  }
  const active = [...categoryMap.values()].filter((category) => category.quota > 0);
  const normalized = normalizeWeightedValues(active, totalQuota, (category) => category.quota);
  const categories = [...categoryMap.values()]
    .map((category) => ({ ...category, quota: normalized.get(category.tid) ?? 0 }))
    .sort((left, right) => right.quota - left.quota || right.weight - left.weight || left.tid - right.tid);
  return { profile_ids: plans.map((plan) => plan.profile_id), categories, total_quota: sumQuota(categories) };
}

function defaultPlan(userProfile, totalQuota, evaluated) {
  const safe = evaluated.filter((category) => !category.avoided && ![5, 119].includes(category.tid));
  if (safe.length === 0) throw new Error(`画像 ${userProfile.profile_id} 没有可用分区`);
  const quotas = normalizeWeightedValues(safe, totalQuota, () => 1);
  const categories = evaluated.map((category) => ({
    tid: category.tid,
    api_tid: category.api_tid,
    name: category.name,
    topics: [...category.topics],
    content_types: [...category.content_types],
    quota: quotas.get(category.tid) ?? 0,
    weight: 0,
    reason: category.avoided ? category.reason : "画像无直接匹配，使用安全默认分区"
  }));
  return {
    profile_id: userProfile.profile_id,
    categories,
    total_quota: sumQuota(categories),
    used_default_plan: true
  };
}

function normalizeQuotas(categories, totalQuota) {
  return normalizeWeightedValues(categories, totalQuota, (category) => category.baseQuota);
}

function normalizeWeightedValues(items, totalQuota, getWeight) {
  const totalWeight = items.reduce((sum, item) => sum + getWeight(item), 0);
  if (totalWeight <= 0) return new Map();
  const exact = items.map((item) => {
    const value = (getWeight(item) / totalWeight) * totalQuota;
    return { item, floor: Math.floor(value), remainder: value - Math.floor(value) };
  });
  let remaining = totalQuota - exact.reduce((sum, entry) => sum + entry.floor, 0);
  exact.sort((left, right) => right.remainder - left.remainder || right.item.weight - left.item.weight || left.item.tid - right.item.tid);
  for (let index = 0; index < remaining; index += 1) exact[index % exact.length].floor += 1;
  return new Map(exact.map((entry) => [entry.item.tid, entry.floor]));
}

function quotaForWeight(weight) {
  if (weight >= 0.8) return HIGH_QUOTA;
  if (weight >= 0.5) return MEDIUM_QUOTA;
  if (weight >= 0.2) return LOW_QUOTA;
  return 0;
}

function weightedMatches(values, weights = {}, kind) {
  return values
    .filter((value) => Number(weights?.[value]) > 0)
    .map((value) => ({ kind, value, weight: clampWeight(weights[value]) }));
}

function sceneDemandProfile(scene) {
  const preferences = scene.preferences ?? {};
  const topics = { ...(preferences.topics ?? {}) };
  const contentTypes = { ...(preferences.content_types ?? {}) };
  assertSceneVocabulary(scene.scene_id, "topics", topics);
  assertSceneVocabulary(scene.scene_id, "content_types", contentTypes);
  return {
    profile_id: `supply_${scene.scene_id}`,
    interest_weights: {
      topics,
      content_types: contentTypes,
      creator_styles: { ...(preferences.creator_styles ?? {}) }
    },
    avoidance: {
      topics: [...(scene.hard_constraints?.excluded_topics ?? [])],
      content_types: [...(scene.hard_constraints?.excluded_content_types ?? [])]
    }
  };
}

function assertSceneVocabulary(sceneId, field, weights) {
  for (const [value, weight] of Object.entries(weights)) {
    if (!isTaxonomyValue(field, value)) throw new TypeError(`场景 ${sceneId} 的 ${field} 包含词表外标签：${value}`);
    if (!Number.isFinite(Number(weight)) || Number(weight) < 0 || Number(weight) > 1) {
      throw new TypeError(`场景 ${sceneId} 的 ${field}.${value} 权重必须在 0-1`);
    }
  }
}

function firstOverlap(left = [], right = []) {
  const avoided = new Set(right);
  return left.find((value) => avoided.has(value));
}

function assertProfile(profile) {
  if (!profile || typeof profile !== "object" || !profile.profile_id) throw new TypeError("用户画像缺少 profile_id");
}

function assertPositiveInteger(value, field) {
  if (!Number.isInteger(value) || value <= 0) throw new TypeError(`${field} 必须是正整数`);
}

function clampWeight(value) {
  return Math.max(0, Math.min(1, Number(value) || 0));
}

function sumQuota(categories) {
  return categories.reduce((sum, category) => sum + category.quota, 0);
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}
