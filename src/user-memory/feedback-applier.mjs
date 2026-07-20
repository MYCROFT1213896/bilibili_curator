import { createHash } from "node:crypto";
import { isTaxonomyValue } from "../recommendation-core/taxonomy.mjs";
import { composeInterestWeights, migrateProfileToV3, WEIGHT_GROUPS } from "./profile-schema.mjs";

export const FEEDBACK_DELTAS = Object.freeze({ like: 0.05, dislike: -0.15 });

export function applyFeedbackToProfile(value, feedbackState, options = {}) {
  const profile = migrateProfileToV3(value, options);
  if (!feedbackState || typeof feedbackState !== "object") throw new TypeError("反馈状态必须是对象");
  if (feedbackState.profile_id && feedbackState.profile_id !== profile.profile_id) {
    throw new Error(`反馈状态属于 ${feedbackState.profile_id}，不能用于 ${profile.profile_id}`);
  }

  const desiredEffects = buildDesiredEffects(feedbackState);
  const previousEffects = profile.profile_metadata.feedback_effects ?? {};
  const allVideoIds = new Set([...Object.keys(previousEffects), ...Object.keys(desiredEffects)]);
  let changed = 0;
  const appliedIds = new Set(profile.profile_metadata.applied_feedback_ids);

  for (const videoId of allVideoIds) {
    const previous = previousEffects[videoId];
    const desired = desiredEffects[videoId];
    if (sameEffect(previous, desired)) continue;
    if (desired) {
      const eventId = feedbackEventId(videoId, desired);
      desired.feedback_id = eventId;
      appliedIds.add(eventId);
      previousEffects[videoId] = desired;
    } else {
      delete previousEffects[videoId];
    }
    changed += 1;
  }

  profile.feedback_adjustments = adjustmentsFromEffects(previousEffects);
  profile.profile_metadata.feedback_effects = previousEffects;
  profile.profile_metadata.applied_feedback_ids = [...appliedIds].slice(-5000);
  profile.profile_metadata.scene_penalties = deriveScenePenalties(feedbackState);
  if (changed > 0) profile.profile_metadata.last_feedback_applied_at = toIso(options.now ?? new Date());
  profile.interest_weights = composeInterestWeights(profile);
  return { profile, appliedCount: changed, skippedCount: Math.max(0, allVideoIds.size - changed) };
}

function buildDesiredEffects(feedbackState) {
  const output = {};
  for (const [videoId, record] of Object.entries(feedbackState.videos ?? {})) {
    const action = record?.content_feedback;
    if (!Object.hasOwn(FEEDBACK_DELTAS, action)) continue;
    const signals = normalizeSignals(record?.signals);
    if (WEIGHT_GROUPS.every((group) => signals[group].length === 0)) continue;
    output[videoId] = { action, delta: FEEDBACK_DELTAS[action], signals };
  }
  return output;
}

function normalizeSignals(value = {}) {
  const output = {};
  for (const group of WEIGHT_GROUPS) {
    output[group] = [...new Set((Array.isArray(value?.[group]) ? value[group] : [])
      .filter((key) => isTaxonomyValue(group, key)))];
  }
  return output;
}

function adjustmentsFromEffects(effects) {
  const adjustments = { topics: {}, content_types: {}, creator_styles: {} };
  for (const effect of Object.values(effects)) {
    applyEffect(adjustments, effect);
  }
  for (const group of WEIGHT_GROUPS) {
    for (const key of Object.keys(adjustments[group])) adjustments[group][key] = clamp(round(adjustments[group][key]), -1, 1);
  }
  return adjustments;
}

function applyEffect(adjustments, effect) {
  for (const group of WEIGHT_GROUPS) {
    for (const key of effect.signals[group]) {
      adjustments[group][key] = (adjustments[group][key] ?? 0) + effect.delta;
    }
  }
}

function deriveScenePenalties(feedbackState) {
  const penalties = {};
  for (const [videoId, record] of Object.entries(feedbackState.videos ?? {})) {
    for (const [sceneId, action] of Object.entries(record?.scene_feedback ?? {})) {
      if (action !== "not_fit_scene") continue;
      penalties[sceneId] ??= { sample_count: 0, video_ids: [], topics: {}, content_types: {}, creator_styles: {} };
      const target = penalties[sceneId];
      target.sample_count += 1;
      target.video_ids.push(videoId);
      const signals = normalizeSignals(record?.signals);
      for (const group of WEIGHT_GROUPS) {
        for (const key of signals[group]) target[group][key] = (target[group][key] ?? 0) + 1;
      }
    }
  }
  return penalties;
}

function feedbackEventId(videoId, effect) {
  const signature = JSON.stringify({ videoId, action: effect.action, signals: effect.signals });
  return `feedback_${createHash("sha256").update(signature).digest("hex").slice(0, 20)}`;
}

function sameEffect(left, right) {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return left.action === right.action && JSON.stringify(left.signals) === JSON.stringify(right.signals);
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

function round(value) {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间必须是有效日期");
  return date.toISOString();
}
