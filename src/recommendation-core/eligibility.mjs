import { ORDINAL_LEVELS } from "./schema.mjs";

const FEEDBACK_SCHEMA_VERSION = "3.0";
const SKIP_ROUNDS = 3;

export const RECENT_RECOMMENDATION_ROUNDS = 50;

export const ELIGIBILITY_MODES = Object.freeze({
  REALTIME_HARD: "realtime-hard-v2",
  LEGACY: "legacy-v1"
});

export const DEFAULT_ELIGIBILITY_MODE = ELIGIBILITY_MODES.REALTIME_HARD;

export const DEFAULT_ELIGIBILITY_PROFILE = Object.freeze({
  profile_id: "profile_neutral",
  avoidance: Object.freeze({ blocked_creators: Object.freeze([]) })
});

export function createEmptyFeedbackState(profileId = DEFAULT_ELIGIBILITY_PROFILE.profile_id) {
  return {
    schema_version: FEEDBACK_SCHEMA_VERSION,
    profile_id: profileId,
    recommendation_round: 0,
    last_recommended_by_scene: {},
    applied_harness_event_ids: [],
    videos: {}
  };
}

export function normalizeFeedbackState(
  value,
  profileId = value?.profile_id ?? DEFAULT_ELIGIBILITY_PROFILE.profile_id
) {
  if (value?.schema_version === FEEDBACK_SCHEMA_VERSION && value?.videos && typeof value.videos === "object") {
    return {
      schema_version: FEEDBACK_SCHEMA_VERSION,
      profile_id: value.profile_id ?? profileId,
      recommendation_round: Math.max(0, Number(value.recommendation_round) || 0),
      last_recommended_by_scene: structuredCloneSafe(value.last_recommended_by_scene ?? {}),
      applied_harness_event_ids: [...new Set(
        Array.isArray(value.applied_harness_event_ids)
          ? value.applied_harness_event_ids.filter((item) => typeof item === "string" && item.length > 0)
          : []
      )].slice(-5000),
      videos: Object.fromEntries(
        Object.entries(value.videos).map(([videoId, record]) => [videoId, normalizeVideoState(record)])
      )
    };
  }

  const migrated = createEmptyFeedbackState(profileId);
  for (const videoId of value?.liked ?? []) {
    migrated.videos[videoId] = { ...createVideoState(), content_feedback: "like" };
  }
  for (const videoId of value?.disliked ?? []) {
    migrated.videos[videoId] = { ...createVideoState(), content_feedback: "dislike" };
  }
  for (const [sceneId, videoIds] of Object.entries(value?.skippedByScene ?? {})) {
    for (const videoId of videoIds) {
      const record = migrated.videos[videoId] ?? createVideoState();
      record.delivery_status = "skipped";
      record.skip_remaining = SKIP_ROUNDS;
      record.last_recommended_scene = sceneId;
      migrated.videos[videoId] = record;
    }
  }
  for (const [sceneId, videoIds] of Object.entries(value?.badSceneFitByScene ?? {})) {
    for (const videoId of videoIds) {
      const record = migrated.videos[videoId] ?? createVideoState();
      record.scene_feedback[sceneId] = "not_fit_scene";
      migrated.videos[videoId] = record;
    }
  }
  return migrated;
}

/**
 * Path A 与 Path B 共用的唯一资格判断。运行时硬排除只允许在这里定义。
 * 新宿主通过 hardEligibilityContext 提供显式设置；旧调用方在迁移期仍可使用
 * userProfile.avoidance.blocked_creators。
 */
export function evaluateEligibility(
  video,
  scene,
  userProfile = DEFAULT_ELIGIBILITY_PROFILE,
  feedbackState = null,
  options = {}
) {
  const eligibilityMode = normalizeEligibilityMode(options.eligibilityMode);
  const profile = normalizeEligibilityProfile(userProfile, options.hardEligibilityContext);
  const state = options.normalized
    ? feedbackState
    : (feedbackState
      ? normalizeFeedbackState(feedbackState, profile.profile_id)
      : createEmptyFeedbackState(profile.profile_id));
  assertProfileState(state, profile.profile_id);
  const tags = options.tags ?? normalizeTags(video?.ai_tags);

  if (eligibilityMode === ELIGIBILITY_MODES.REALTIME_HARD && video?.availability !== "available") {
    return rejected("视频当前不可用", "content_unavailable");
  }
  if (eligibilityMode === ELIGIBILITY_MODES.LEGACY
    && video?.availability
    && video.availability !== "available") {
    return rejected("视频当前不可用", "content_unavailable");
  }
  if (video?.is_ad === true
    || (video?.origin === "bilibili" && (video.content_kind !== "video" || video.is_ad !== false))) {
    return rejected("非普通视频内容", "non_video_or_ad");
  }
  if (profile.avoidance.blocked_creators.includes(video?.up_name)) {
    return rejected("UP 主已被用户屏蔽", "globally_blocked_creator");
  }

  const record = state.videos[video?.video_id];
  if (record?.content_feedback === "dislike") return rejected("该视频已被不喜欢", "user_disliked");
  if (record?.scene_feedback?.[scene?.scene_id] === "not_fit_scene") {
    return rejected("该视频不适合当前场景", "scene_feedback_not_fit");
  }
  if (record?.delivery_status === "saved") return rejected("该视频已稍后看", "delivery_saved");
  if (record?.delivery_status === "skipped" && record.skip_remaining > 0) {
    return rejected("该视频仍在换一个抑制期", "delivery_skip_suppressed");
  }
  if (eligibilityMode === ELIGIBILITY_MODES.REALTIME_HARD) {
    if (record?.delivery_status === "played" || (record?.playback_count ?? 0) > 0) {
      return rejected("该视频已经播放过", "already_played");
    }
    const lastRound = Number(record?.last_recommended_round);
    const roundsSinceRecommendation = state.recommendation_round - lastRound;
    if (record?.delivery_status === "recommended"
      && Number.isInteger(lastRound)
      && lastRound >= 0
      && roundsSinceRecommendation >= 0
      && roundsSinceRecommendation <= RECENT_RECOMMENDATION_ROUNDS) {
      return rejected("该视频在近期已经推荐过", "recently_recommended");
    }
  }
  if (eligibilityMode === ELIGIBILITY_MODES.LEGACY) {
    return { eligible: true, reason: null, code: null, policy_version: eligibilityMode };
  }

  const preferences = scene?.preferences ?? {};
  const hardConstraints = scene?.hard_constraints ?? {};
  const durationRange = preferences.duration_minutes;
  if (hasValidDurationRange(durationRange)) {
    if (!Number.isFinite(video?.duration_seconds) || video.duration_seconds <= 0) {
      return rejected("视频时长无法验证", "scene_duration_unknown");
    }
    const minutes = video.duration_seconds / 60;
    if (minutes < durationRange.min || minutes > durationRange.max) {
      return rejected("视频时长不符合当前场景", "scene_duration_out_of_range");
    }
  }
  if (hasOverlap(tags.topics, hardConstraints.excluded_topics ?? [])) {
    return rejected("视频主题被当前场景排除", "scene_excluded_topic");
  }
  if (hasOverlap(tags.contentTypes, hardConstraints.excluded_content_types ?? [])) {
    return rejected("视频内容类型被当前场景排除", "scene_excluded_content_type");
  }
  const minimumQuality = hardConstraints.minimum_quality;
  if (Number.isFinite(minimumQuality)
    && (!Number.isFinite(video?.quality_score) || video.quality_score < minimumQuality)) {
    return rejected("视频质量低于当前场景门槛", "scene_quality_below_minimum");
  }

  if (scene?.context?.screen_availability === "none") {
    const listenabilityConfidence = fieldConfidence(tags, "listenability");
    if (listenabilityConfidence !== "known") {
      return rejected("可听性证据不足，需复审后才能进入无屏幕场景", "listenability_review_required");
    }
    if (levelIndex(tags.listenability) < levelIndex(preferences.minimum_listenability ?? "very_low")) {
      return rejected("可听性低于无屏幕场景门槛", "listenability_below_minimum");
    }
    const visualDependencyConfidence = fieldConfidence(tags, "visual_dependency");
    if (visualDependencyConfidence !== "known") {
      return rejected("画面依赖证据不足，需复审后才能进入无屏幕场景", "visual_dependency_review_required");
    }
    if (levelIndex(tags.visualDependency) > levelIndex(preferences.maximum_visual_dependency ?? "very_high")) {
      return rejected("画面依赖高于无屏幕场景上限", "visual_dependency_above_maximum");
    }
  }
  return { eligible: true, reason: null, code: null, policy_version: eligibilityMode };
}

export function normalizeTags(tags = {}) {
  const normalized = {
    topics: tags.topics ?? [],
    contentTypes: tags.content_types ?? (tags.content_type ? [tags.content_type] : []),
    creatorStyles: tags.creator_styles ?? [],
    durationBucket: tags.duration_bucket ?? "medium",
    informationDensity: tags.information_density ?? "medium",
    listenability: tags.listenability ?? scoreToLevel(tags.listenability_score ?? tags.audio_score),
    visualDependency: tags.visual_dependency ?? "medium",
    emotionalIntensity: tags.emotional_intensity ?? "medium",
    pace: tags.pace ?? "steady",
    suitableScenes: tags.suitable_scenes ?? [],
    taggingMetadata: tags.tagging_metadata ?? null
  };
  for (const [field, value] of Object.entries({
    information_density: normalized.informationDensity,
    listenability: normalized.listenability,
    visual_dependency: normalized.visualDependency,
    emotional_intensity: normalized.emotionalIntensity
  })) {
    if (!ORDINAL_LEVELS.includes(value)) throw new Error(`未知等级标签 ${field}=${String(value)}`);
  }
  return normalized;
}

export function normalizeFeedbackAction(action) {
  if (action === "bad_scene_fit") return "not_fit_scene";
  if (action === "dislike_topic") return "dislike";
  if (action === "already_heard") return "played";
  if (["too_long", "too_short", "visual_dependent"].includes(action)) return "not_fit_scene";
  return action;
}

export function createVideoState(video = null) {
  return {
    content_feedback: null,
    scene_feedback: {},
    delivery_status: "available",
    skip_remaining: 0,
    recommendation_count: 0,
    playback_count: 0,
    signals: extractSignals(video)
  };
}

export function normalizeVideoState(value = {}) {
  return {
    ...createVideoState(),
    ...structuredCloneSafe(value),
    content_feedback: ["like", "dislike"].includes(value.content_feedback) ? value.content_feedback : null,
    scene_feedback: Object.fromEntries(
      Object.entries(value.scene_feedback ?? {})
        .filter(([, action]) => normalizeFeedbackAction(action) === "not_fit_scene")
        .map(([sceneId]) => [sceneId, "not_fit_scene"])
    ),
    delivery_status: ["available", "recommended", "played", "skipped", "saved"].includes(value.delivery_status)
      ? value.delivery_status
      : "available",
    skip_remaining: Math.max(0, Number(value.skip_remaining) || 0),
    signals: normalizeSignals(value.signals)
  };
}

export function extractSignals(video) {
  const metadata = video?.ai_tags?.tagging_metadata;
  const confidence = metadata?.field_confidence ?? {};
  return normalizeSignals(video ? {
    up_name: video.up_name,
    topics: confidence.topics === "unknown" ? [] : video.ai_tags?.topics,
    content_types: confidence.content_types === "unknown" ? [] : video.ai_tags?.content_types,
    creator_styles: confidence.creator_styles === "unknown" ? [] : video.ai_tags?.creator_styles
  } : {});
}

export function fieldConfidence(tags, field) {
  return tags.taggingMetadata?.field_confidence?.[field] ?? "known";
}

export function assertProfileState(state, profileId) {
  if (state?.profile_id !== profileId) {
    throw new Error(`反馈状态属于 ${state?.profile_id}，不能用于 ${profileId}`);
  }
}

export function levelIndex(value) {
  const index = ORDINAL_LEVELS.indexOf(value);
  if (index < 0) throw new Error(`未知等级标签：${String(value)}`);
  return index;
}

export function hasOverlap(left = [], right = []) {
  const rightSet = new Set(right);
  return left.some((value) => rightSet.has(value));
}

function normalizeEligibilityProfile(value, hardEligibilityContext) {
  const profileId = String(value?.profile_id ?? DEFAULT_ELIGIBILITY_PROFILE.profile_id);
  if (hardEligibilityContext?.profile_id && hardEligibilityContext.profile_id !== profileId) {
    throw new Error("硬资格设置与请求画像不一致");
  }
  const source = hardEligibilityContext
    ? hardEligibilityContext.blocked_creators
    : value?.avoidance?.blocked_creators;
  const blockedCreators = Array.isArray(source)
    ? [...new Set(source.filter((item) => typeof item === "string" && item.length > 0))]
    : [];
  return {
    profile_id: profileId,
    avoidance: { blocked_creators: blockedCreators }
  };
}

function normalizeSignals(value = {}) {
  return {
    up_name: value.up_name ?? null,
    topics: [...(value.topics ?? [])],
    content_types: [...(value.content_types ?? [])],
    creator_styles: [...(value.creator_styles ?? [])]
  };
}

function hasValidDurationRange(value) {
  return Number.isFinite(value?.min)
    && Number.isFinite(value?.max)
    && value.min >= 0
    && value.max >= value.min;
}

function normalizeEligibilityMode(value = DEFAULT_ELIGIBILITY_MODE) {
  if (!Object.values(ELIGIBILITY_MODES).includes(value)) {
    throw new Error(`不支持的资格策略：${String(value)}`);
  }
  return value;
}

function scoreToLevel(value = 0.5) {
  return ORDINAL_LEVELS[Math.round(clamp01(value) * (ORDINAL_LEVELS.length - 1))];
}

function rejected(reason, code = "ineligible") {
  return { eligible: false, reason, code };
}

function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}

function structuredCloneSafe(value) {
  return JSON.parse(JSON.stringify(value));
}
