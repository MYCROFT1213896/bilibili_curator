import { isTaxonomyValue } from "../recommendation-core/taxonomy.mjs";
import { TASTE_TEMPLATES } from "./taste-profiles.mjs";

export const PROFILE_SCHEMA_VERSION = "3.0";
export const WEIGHT_GROUPS = Object.freeze(["topics", "content_types", "creator_styles"]);
export const DEFAULT_SHORT_TERM_WINDOW_DAYS = 30;

export function emptyWeightGroups() {
  return { topics: {}, content_types: {}, creator_styles: {} };
}

export function migrateProfileToV3(value, options = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("用户画像必须是对象");
  }
  const now = toIso(options.now ?? new Date());
  const legacyWeights = normalizeWeightGroups(value.interest_weights);
  const isV3 = value.schema_version === PROFILE_SCHEMA_VERSION;
  const profile = {
    ...structuredClone(value),
    schema_version: PROFILE_SCHEMA_VERSION,
    long_term_weights: normalizeWeightGroups(isV3 ? value.long_term_weights : legacyWeights),
    short_term_weights: normalizeWeightGroups(isV3 ? value.short_term_weights : {}),
    feedback_adjustments: normalizeAdjustments(isV3 ? value.feedback_adjustments : {}),
    manual_overrides: normalizeWeightGroups(isV3 ? value.manual_overrides : {}),
    taste_profiles: normalizeTasteProfiles(value.taste_profiles),
    profile_metadata: normalizeMetadata(value.profile_metadata, {
      now,
      migratedFrom: isV3 ? value.profile_metadata?.migrated_from ?? null : String(value.schema_version ?? "unknown")
    })
  };
  profile.interest_weights = composeInterestWeights(profile);
  const errors = validateProfileV3(profile);
  if (errors.length > 0) {
    const first = errors[0];
    throw new TypeError(`用户画像 v3 校验失败：${first.field}/${first.code}`);
  }
  return profile;
}

export function composeInterestWeights(value) {
  const longTerm = normalizeWeightGroups(value?.long_term_weights);
  const shortTerm = normalizeWeightGroups(value?.short_term_weights);
  const feedback = normalizeAdjustments(value?.feedback_adjustments);
  const manual = normalizeWeightGroups(value?.manual_overrides);
  const output = emptyWeightGroups();

  for (const group of WEIGHT_GROUPS) {
    const keys = new Set([
      ...Object.keys(longTerm[group]),
      ...Object.keys(shortTerm[group]),
      ...Object.keys(feedback[group]),
      ...Object.keys(manual[group])
    ]);
    for (const key of keys) {
      const longValue = longTerm[group][key];
      const shortValue = shortTerm[group][key];
      const base = longValue === undefined
        ? shortValue ?? 0
        : shortValue === undefined
          ? longValue
          : longValue * 0.7 + shortValue * 0.3;
      const effective = manual[group][key] ?? clamp(base + (feedback[group][key] ?? 0), 0, 1);
      if (effective > 0 || manual[group][key] === 0) output[group][key] = round(effective);
    }
    output[group] = sortWeights(output[group]);
  }
  return output;
}

export function validateProfileV3(profile) {
  const errors = [];
  if (profile?.schema_version !== PROFILE_SCHEMA_VERSION) errors.push(error("schema_version", "invalid_schema"));
  if (!cleanText(profile?.profile_id)) errors.push(error("profile_id", "missing"));
  for (const field of ["long_term_weights", "short_term_weights", "manual_overrides", "interest_weights"]) {
    validateWeightGroups(profile?.[field], field, errors, false);
  }
  validateWeightGroups(profile?.feedback_adjustments, "feedback_adjustments", errors, true);
  validateTasteProfiles(profile?.taste_profiles, errors);
  if (!profile?.profile_metadata || typeof profile.profile_metadata !== "object") {
    errors.push(error("profile_metadata", "missing"));
  } else if (!Array.isArray(profile.profile_metadata.applied_feedback_ids)) {
    errors.push(error("profile_metadata.applied_feedback_ids", "invalid"));
  }
  return errors;
}

export function setManualWeight(value, group, key, weight, options = {}) {
  assertWeightKey(group, key);
  const profile = migrateProfileToV3(value, options);
  const old = profile.manual_overrides[group][key] ?? profile.interest_weights[group][key] ?? null;
  if (weight === null || weight === undefined) delete profile.manual_overrides[group][key];
  else profile.manual_overrides[group][key] = clampRequired(weight, `manual_overrides.${group}.${key}`);
  profile.profile_metadata.edit_history.push({
    ts: toIso(options.now ?? new Date()),
    field: `${group}.${key}`,
    old,
    new: weight === null || weight === undefined ? null : profile.manual_overrides[group][key],
    by: "user"
  });
  profile.interest_weights = composeInterestWeights(profile);
  return profile;
}

export function addAvoidance(value, group, key, options = {}) {
  if (!WEIGHT_GROUPS.includes(group)) throw new TypeError(`不支持的回避分组：${group}`);
  assertWeightKey(group, key);
  const profile = migrateProfileToV3(value, options);
  profile.avoidance ??= { topics: [], content_types: [], creator_styles: [], blocked_creators: [] };
  const current = Array.isArray(profile.avoidance[group]) ? profile.avoidance[group] : [];
  profile.avoidance[group] = [...new Set([...current, key])];
  profile.profile_metadata.edit_history.push({
    ts: toIso(options.now ?? new Date()), field: `avoidance.${group}`, old: current, new: profile.avoidance[group], by: "user"
  });
  return profile;
}

export function maxInterestChange(before, after) {
  const previous = normalizeWeightGroups(before?.interest_weights);
  const next = normalizeWeightGroups(after?.interest_weights);
  let maximum = 0;
  let field = null;
  for (const group of WEIGHT_GROUPS) {
    const keys = new Set([...Object.keys(previous[group]), ...Object.keys(next[group])]);
    for (const key of keys) {
      const delta = Math.abs((next[group][key] ?? 0) - (previous[group][key] ?? 0));
      if (delta > maximum) {
        maximum = delta;
        field = `${group}.${key}`;
      }
    }
  }
  const previousTastes = new Map(normalizeTasteProfiles(before?.taste_profiles).map((item) => [item.taste_id, item.weight]));
  const nextTastes = new Map(normalizeTasteProfiles(after?.taste_profiles).map((item) => [item.taste_id, item.weight]));
  for (const tasteId of new Set([...previousTastes.keys(), ...nextTastes.keys()])) {
    const delta = Math.abs((nextTastes.get(tasteId) ?? 0) - (previousTastes.get(tasteId) ?? 0));
    if (delta > maximum) {
      maximum = delta;
      field = `taste_profiles.${tasteId}`;
    }
  }
  return { maximum: round(maximum), field };
}

export function normalizeTasteProfiles(value) {
  if (!Array.isArray(value)) return [];
  const labels = new Map(TASTE_TEMPLATES.map((item) => [item.taste_id, item.label]));
  const byId = new Map();
  for (const item of value) {
    const tasteId = cleanText(item?.taste_id);
    const weight = Number(item?.weight);
    if (!labels.has(tasteId) || !Number.isFinite(weight)) continue;
    byId.set(tasteId, {
      taste_id: tasteId,
      label: labels.get(tasteId),
      weight: round(clamp(weight, 0, 1))
    });
  }
  return [...byId.values()].sort((left, right) => right.weight - left.weight || left.taste_id.localeCompare(right.taste_id));
}

export function normalizeWeightGroups(value = {}) {
  const result = emptyWeightGroups();
  for (const group of WEIGHT_GROUPS) result[group] = normalizeWeightMap(value?.[group], false);
  return result;
}

export function normalizeAdjustments(value = {}) {
  const result = emptyWeightGroups();
  for (const group of WEIGHT_GROUPS) result[group] = normalizeWeightMap(value?.[group], true);
  return result;
}

function normalizeWeightMap(value, allowNegative) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const entries = Object.entries(value)
    .filter(([key, weight]) => cleanText(key) && Number.isFinite(Number(weight)))
    .map(([key, weight]) => [key, round(clamp(Number(weight), allowNegative ? -1 : 0, 1))]);
  return Object.fromEntries(entries);
}

function normalizeMetadata(value = {}, defaults) {
  return {
    ...structuredClone(value ?? {}),
    last_generated_at: value?.last_generated_at ?? defaults.now,
    last_feedback_applied_at: value?.last_feedback_applied_at ?? null,
    data_sources: [...new Set(Array.isArray(value?.data_sources) ? value.data_sources.filter(cleanText) : [])],
    watch_history_count: Math.max(0, Number(value?.watch_history_count) || 0),
    short_term_window_days: Math.max(1, Number(value?.short_term_window_days) || DEFAULT_SHORT_TERM_WINDOW_DAYS),
    generation_cost_usd: Math.max(0, Number(value?.generation_cost_usd) || 0),
    applied_feedback_ids: [...new Set(Array.isArray(value?.applied_feedback_ids) ? value.applied_feedback_ids.filter(cleanText) : [])],
    feedback_effects: value?.feedback_effects && typeof value.feedback_effects === "object" ? structuredClone(value.feedback_effects) : {},
    scene_penalties: value?.scene_penalties && typeof value.scene_penalties === "object" ? structuredClone(value.scene_penalties) : {},
    edit_history: Array.isArray(value?.edit_history) ? structuredClone(value.edit_history).slice(-1000) : [],
    migrated_from: defaults.migratedFrom
  };
}

function validateWeightGroups(value, prefix, errors, allowNegative) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    errors.push(error(prefix, "invalid_weights"));
    return;
  }
  for (const group of WEIGHT_GROUPS) {
    const weights = value[group];
    if (!weights || typeof weights !== "object" || Array.isArray(weights)) {
      errors.push(error(`${prefix}.${group}`, "invalid_weights"));
      continue;
    }
    for (const [key, weight] of Object.entries(weights)) {
      if (!isTaxonomyValue(group, key)) errors.push(error(`${prefix}.${group}.${key}`, "unknown_taxonomy"));
      const minimum = allowNegative ? -1 : 0;
      if (!Number.isFinite(weight) || weight < minimum || weight > 1) errors.push(error(`${prefix}.${group}.${key}`, "invalid_weight"));
    }
  }
}

function validateTasteProfiles(value, errors) {
  if (!Array.isArray(value)) {
    errors.push(error("taste_profiles", "invalid"));
    return;
  }
  const knownIds = new Set(TASTE_TEMPLATES.map((item) => item.taste_id));
  const seen = new Set();
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      errors.push(error(`taste_profiles.${index}`, "invalid"));
      continue;
    }
    if (!knownIds.has(item.taste_id)) errors.push(error(`taste_profiles.${index}.taste_id`, "unknown_taste"));
    if (seen.has(item.taste_id)) errors.push(error(`taste_profiles.${index}.taste_id`, "duplicate"));
    seen.add(item.taste_id);
    if (!Number.isFinite(item.weight) || item.weight < 0 || item.weight > 1) {
      errors.push(error(`taste_profiles.${index}.weight`, "invalid_weight"));
    }
  }
}

function assertWeightKey(group, key) {
  if (!WEIGHT_GROUPS.includes(group)) throw new TypeError(`不支持的画像分组：${group}`);
  if (!isTaxonomyValue(group, key)) throw new TypeError(`${group} 包含词表外标签：${key}`);
}

function sortWeights(value) {
  return Object.fromEntries(Object.entries(value).sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0], "zh-CN")));
}

function clampRequired(value, field) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 1) throw new TypeError(`${field} 必须是 0 到 1 的数字`);
  return round(number);
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, Number(value) || 0));
}

function round(value) {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function cleanText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间必须是有效日期");
  return date.toISOString();
}

function error(field, code) {
  return { field, code };
}
