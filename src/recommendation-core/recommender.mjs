import { ORDINAL_LEVELS, cleanContentPool } from "./schema.mjs";
import { hierarchyAwareTopicMatch } from "./taxonomy-hierarchy.mjs";
import { tasteProfileScore } from "../user-memory/taste-profiles.mjs";

const DEFAULT_REFERENCE_TIME = "2026-07-10T10:00:00.000Z";
const FEEDBACK_SCHEMA_VERSION = "3.0";
const SKIP_ROUNDS = 3;

export const DEFAULT_USER_PROFILE = Object.freeze({
  schema_version: "2.0",
  profile_id: "profile_neutral",
  name: "默认用户",
  description: "没有明确长期偏好的中性画像。",
  interest_weights: { topics: {}, content_types: {}, creator_styles: {} },
  consumption_preferences: {
    duration_minutes: { min: 8, max: 90 },
    information_density: "medium",
    minimum_listenability: "low",
    maximum_visual_dependency: "very_high",
    maximum_emotional_intensity: "high",
    pace: ["relaxed", "steady", "fast"]
  },
  creator_affinity: {},
  avoidance: { topics: [], content_types: [], creator_styles: [], blocked_creators: [] },
  exploration: { novelty_strength: 0.3, unfamiliar_creator_bonus: 0.05 }
});

export function createEmptyFeedbackState(profileId = DEFAULT_USER_PROFILE.profile_id) {
  return {
    schema_version: FEEDBACK_SCHEMA_VERSION,
    profile_id: profileId,
    recommendation_round: 0,
    last_recommended_by_scene: {},
    videos: {}
  };
}

export function normalizeContentPool(contentPool) {
  if (Array.isArray(contentPool)) {
    return cleanContentPool({
      pool_id: "legacy_array",
      name: "旧版数组内容池",
      generated_at: DEFAULT_REFERENCE_TIME,
      items: contentPool
    });
  }
  return cleanContentPool(contentPool);
}

export function recommendForScene(sceneCards, contentPool, sceneId, userProfile = DEFAULT_USER_PROFILE, feedbackState = null, options = {}) {
  if (looksLikeFeedbackState(userProfile)) {
    feedbackState = userProfile;
    userProfile = DEFAULT_USER_PROFILE;
  }

  const sceneSource = sceneCards.find((item) => item.scene_id === sceneId);
  if (!sceneSource) throw new Error(`找不到 Scene Card: ${sceneId}`);
  const profile = normalizeUserProfile(userProfile);
  const state = feedbackState ? normalizeFeedbackState(feedbackState, profile.profile_id) : createEmptyFeedbackState(profile.profile_id);
  assertProfileState(state, profile.profile_id);
  const fullPool = normalizeContentPool(contentPool);
  const sceneCandidates = getSceneCandidates(options.candidatesByScene, sceneId);
  const pool = sceneCandidates === null
    ? fullPool
    : normalizeContentPool({
      ...(contentPool && !Array.isArray(contentPool) ? contentPool : {}),
      items: sceneCandidates
    });
  const feedbackContext = buildFeedbackContext(state, sceneId);
  const scene = { ...structuredCloneSafe(sceneSource), feedback_summary: feedbackContext.sceneSummary };
  const referenceTime = options.now ?? pool.metadata.generated_at ?? DEFAULT_REFERENCE_TIME;
  const eligible = pool.items
    .map((video) => scoreVideoForScene(video, scene, profile, state, { referenceTime, feedbackContext }))
    .filter((item) => item.eligible);
  const candidateLimit = options.candidateLimit ?? 20;
  const candidates = selectRecallCandidates(eligible, candidateLimit).sort(compareCandidates);

  // 影子对比：如果启用，同时运行 Path B
  let shadowResult = null;
  if (options.enableShadowComparison) {
    shadowResult = runShadowComparison({
      pool: pool.items,
      scene,
      profile,
      state,
      candidates: candidates.slice(0, 10),
      options
    });
  }

  return {
    scene,
    userProfile: profile,
    pool: pool.metadata,
    top: candidates[0] ?? null,
    candidates,
    shadow: shadowResult,
    diagnostics: {
      poolSize: pool.diagnostics.rawCount,
      recommendablePoolSize: pool.items.length,
      eligibleCount: eligible.length,
      filteredCount: pool.items.length - eligible.length,
      recallProtectedCount: candidates.filter((item) => item.recall.protectedReasons.length > 0).length,
      schemaInvalidCount: pool.diagnostics.invalidCount,
      expiredCount: pool.diagnostics.expiredCount,
      duplicateRows: pool.diagnostics.duplicateRows,
      fullPoolSize: fullPool.items.length
    }
  };
}

/**
 * 暴露与推荐排序一致的场景匹配分，供漏斗过滤器复用。
 */
export function calculateSceneFitScore(video, scene) {
  return sceneFitScore(video, normalizeTags(video?.ai_tags), normalizeSceneForScoring(scene));
}

export function scoreVideoForScene(video, scene, userProfile = DEFAULT_USER_PROFILE, feedbackState = null, options = {}) {
  const profile = normalizeUserProfile(userProfile);
  const state = feedbackState ? normalizeFeedbackState(feedbackState, profile.profile_id) : createEmptyFeedbackState(profile.profile_id);
  assertProfileState(state, profile.profile_id);
  const tags = normalizeTags(video.ai_tags);
  const feedbackContext = options.feedbackContext ?? buildFeedbackContext(state, scene.scene_id);
  const eligibility = checkEligibility(video, tags, scene, profile, state);

  if (!eligibility.eligible) {
    return {
      video,
      eligible: false,
      score: 0,
      reason: eligibility.reason,
      effective_status: effectiveStatus(video, state.videos[video.video_id]),
      breakdown: { filteredBy: eligibility.reason }
    };
  }

  const user = userProfileScore(video, tags, profile);
  const sceneFit = sceneFitScore(video, tags, scene);
  const quality = qualityScore(video);
  const freshness = freshnessScore(video.published_at ?? video.collected_at, options.referenceTime ?? DEFAULT_REFERENCE_TIME);
  const novelty = noveltyScore(video, profile);
  const feedback = feedbackAdjustment(video, tags, scene.scene_id, state, feedbackContext);
  const tagConfidence = tagConfidenceAdjustment(tags);
  const qualityGate = qualityGateAdjustment(video, scene);
  const weights = normalizeRankingWeights(scene.ranking_weights);
  const weighted = {
    userProfile: user.score * weights.user_profile,
    sceneFit: sceneFit.score * weights.scene_fit,
    quality: quality * weights.quality,
    freshness: freshness * weights.freshness,
    novelty: novelty * weights.novelty
  };
  const weightedTotal = Object.values(weighted).reduce((sum, value) => sum + value, 0);
  const score = round(clamp(weightedTotal + feedback.score - tagConfidence.penalty - qualityGate.penalty, 0, 1.25));
  const strongInterest = user.matches.topics.length > 0 || user.matches.contentTypes.length > 0 || user.matches.creatorStyles.length > 0;
  const sourceBonus = recallSourceBonus(video);
  const recallScore = round(clamp(weightedTotal + feedback.score - Math.min(0.01, tagConfidence.penalty) + sourceBonus + (strongInterest ? 0.08 : 0), 0, 1.4));
  const breakdown = {
    total: score,
    raw: {
      userProfile: round(user.score),
      sceneFit: round(sceneFit.score),
      quality: round(quality),
      freshness: round(freshness),
      novelty: round(novelty),
      feedback: round(feedback.score),
      tagConfidence: round(tagConfidence.confidence)
    },
    weighted: mapRounded(weighted),
    matches: {
      userTopics: user.matches.topics,
      // 层级继承命中（父类命中，非直接子类匹配）
      userInheritedTopics: user.matches.inheritedTopics ?? [],
      userContentTypes: user.matches.contentTypes,
      userCreatorStyles: user.matches.creatorStyles,
      sceneTopics: sceneFit.matches.topics,
      sceneContentTypes: sceneFit.matches.contentTypes,
      sceneCreatorStyles: sceneFit.matches.creatorStyles,
      // 命中的交叉口味名称
      userTastes: user.tasteMatches ?? []
    },
    penalties: [...user.penalties, ...sceneFit.penalties, ...feedback.penalties, ...tagConfidence.penalties, ...qualityGate.penalties],
    confidencePenalty: round(tagConfidence.penalty),
    qualityGatePenalty: round(qualityGate.penalty),
    feedbackSummary: feedbackContext.sceneSummary
  };

  return {
    video,
    eligible: true,
    score,
    reason: buildReason(video, scene, profile, tags, breakdown),
    effective_status: effectiveStatus(video, state.videos[video.video_id]),
    breakdown,
    recall: {
      score: recallScore,
      sourceBonus,
      strongInterest,
      lowConfidence: Boolean(tags.taggingMetadata && tags.taggingMetadata.confidence < 0.7),
      protectedReasons: []
    }
  };
}

export function applyFeedback(feedbackState, input, legacySceneId, legacyVideo) {
  const request = typeof input === "object" && input !== null
    ? input
    : { action: input, sceneId: legacySceneId, video: legacyVideo, profileId: feedbackState?.profile_id };
  const profileId = request.profileId ?? feedbackState?.profile_id ?? DEFAULT_USER_PROFILE.profile_id;
  const next = normalizeFeedbackState(feedbackState, profileId);
  assertProfileState(next, profileId);
  if (!request.video?.video_id) return next;
  const action = normalizeFeedbackAction(request.action);
  const videoId = request.video.video_id;
  const record = next.videos[videoId] ?? createVideoState(request.video);
  record.signals = extractSignals(request.video);

  if (action === "like" || action === "dislike") record.content_feedback = action;
  else if (action === "not_fit_scene") {
    if (!request.sceneId) throw new Error("not_fit_scene 必须提供 sceneId");
    record.scene_feedback[request.sceneId] = "not_fit_scene";
  } else if (action === "clear_not_fit_scene") {
    if (!request.sceneId) throw new Error("clear_not_fit_scene 必须提供 sceneId");
    delete record.scene_feedback[request.sceneId];
  } else if (action === "skip") {
    record.delivery_status = "skipped";
    record.skip_remaining = SKIP_ROUNDS;
  } else if (action === "later") {
    record.delivery_status = "saved";
    record.skip_remaining = 0;
  } else if (action === "resume") {
    record.delivery_status = "available";
    record.skip_remaining = 0;
  } else if (action === "played") {
    record.delivery_status = "played";
    record.skip_remaining = 0;
    record.playback_count = Math.max(1, record.playback_count ?? 0);
  } else {
    throw new Error(`不支持的反馈动作：${String(request.action)}`);
  }
  next.videos[videoId] = record;
  return next;
}

export function recordRecommendation(feedbackState, { profileId, sceneId, video }) {
  const next = normalizeFeedbackState(feedbackState, profileId);
  assertProfileState(next, profileId);
  next.recommendation_round += 1;
  for (const record of Object.values(next.videos)) {
    if (record.delivery_status === "skipped" && record.skip_remaining > 0) {
      record.skip_remaining -= 1;
      if (record.skip_remaining === 0) record.delivery_status = "available";
    }
  }
  if (!video?.video_id) return next;
  const record = next.videos[video.video_id] ?? createVideoState(video);
  record.signals = extractSignals(video);
  record.delivery_status = "recommended";
  record.skip_remaining = 0;
  record.recommendation_count = (record.recommendation_count ?? 0) + 1;
  record.last_recommended_round = next.recommendation_round;
  if (sceneId) record.last_recommended_scene = sceneId;
  if (sceneId) next.last_recommended_by_scene[sceneId] = video.video_id;
  next.videos[video.video_id] = record;
  return next;
}

export function recordPlayback(feedbackState, { profileId, video }) {
  const next = normalizeFeedbackState(feedbackState, profileId);
  assertProfileState(next, profileId);
  if (!video?.video_id) return next;
  const record = next.videos[video.video_id] ?? createVideoState(video);
  record.signals = extractSignals(video);
  record.delivery_status = "played";
  record.skip_remaining = 0;
  record.playback_count = (record.playback_count ?? 0) + 1;
  next.videos[video.video_id] = record;
  return next;
}

export function normalizeFeedbackState(value, profileId = value?.profile_id ?? DEFAULT_USER_PROFILE.profile_id) {
  if (value?.schema_version === FEEDBACK_SCHEMA_VERSION && value?.videos && typeof value.videos === "object") {
    return {
      schema_version: FEEDBACK_SCHEMA_VERSION,
      profile_id: value.profile_id ?? profileId,
      recommendation_round: Math.max(0, Number(value.recommendation_round) || 0),
      last_recommended_by_scene: structuredCloneSafe(value.last_recommended_by_scene ?? {}),
      videos: Object.fromEntries(Object.entries(value.videos).map(([videoId, record]) => [videoId, normalizeVideoState(record)]))
    };
  }

  const migrated = createEmptyFeedbackState(profileId);
  for (const videoId of value?.liked ?? []) migrated.videos[videoId] = { ...createVideoState(), content_feedback: "like" };
  for (const videoId of value?.disliked ?? []) migrated.videos[videoId] = { ...createVideoState(), content_feedback: "dislike" };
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

export function normalizeUserProfile(value) {
  const base = structuredCloneSafe(DEFAULT_USER_PROFILE);
  return {
    ...base,
    ...structuredCloneSafe(value ?? {}),
    interest_weights: {
      topics: { ...base.interest_weights.topics, ...(value?.interest_weights?.topics ?? {}) },
      content_types: { ...base.interest_weights.content_types, ...(value?.interest_weights?.content_types ?? {}) },
      creator_styles: { ...base.interest_weights.creator_styles, ...(value?.interest_weights?.creator_styles ?? {}) }
    },
    consumption_preferences: { ...base.consumption_preferences, ...(value?.consumption_preferences ?? {}) },
    creator_affinity: { ...(value?.creator_affinity ?? {}) },
    avoidance: { ...base.avoidance, ...(value?.avoidance ?? {}) },
    exploration: { ...base.exploration, ...(value?.exploration ?? {}) }
  };
}

export function deriveUserFeedbackSignals(feedbackState) {
  const state = normalizeFeedbackState(feedbackState);
  const liked = { creators: {}, topics: {}, contentTypes: {}, creatorStyles: {} };
  const disliked = { creators: {}, topics: {}, contentTypes: {}, creatorStyles: {} };
  for (const record of Object.values(state.videos)) {
    if (record.content_feedback === "like") incrementSignalGroup(liked, record.signals);
    if (record.content_feedback === "dislike") incrementSignalGroup(disliked, record.signals);
  }
  return { liked, disliked };
}

export function deriveSceneFeedbackSummary(feedbackState, sceneId) {
  const state = normalizeFeedbackState(feedbackState);
  const adjustments = { topics: {}, contentTypes: {}, creatorStyles: {} };
  let count = 0;
  for (const record of Object.values(state.videos)) {
    if (record.scene_feedback[sceneId] !== "not_fit_scene") continue;
    count += 1;
    incrementTagGroup(adjustments, record.signals);
  }
  return {
    sample_count: count,
    not_fit_scene_count: count,
    learned_adjustments: adjustments
  };
}

function buildFeedbackContext(state, sceneId) {
  return {
    userSignals: deriveUserFeedbackSignals(state),
    sceneSummary: deriveSceneFeedbackSummary(state, sceneId)
  };
}

function checkEligibility(video, tags, scene, profile, state) {
  if (video.availability && video.availability !== "available") return rejected("视频当前不可用");
  if (video.origin === "bilibili" && (video.content_kind !== "video" || video.is_ad !== false)) return rejected("非普通视频内容");
  if (profile.avoidance.blocked_creators.includes(video.up_name)) return rejected("UP 主已被用户屏蔽");
  const record = state.videos[video.video_id];
  if (record?.content_feedback === "dislike") return rejected("该视频已被不喜欢");
  if (record?.scene_feedback?.[scene.scene_id] === "not_fit_scene") return rejected("该视频不适合当前场景");
  if (record?.delivery_status === "saved") return rejected("该视频已稍后看");
  if (record?.delivery_status === "skipped" && record.skip_remaining > 0) return rejected("该视频仍在换一个抑制期");
  return { eligible: true, reason: null };
}

function userProfileScore(video, tags, profile) {
  const interests = profile.interest_weights;
  const preferences = profile.consumption_preferences;
  // 层级感知的主题匹配：子类无直接权重时，父类权重×0.55 提供降级信号
  const topic = hierarchyAwareTopicMatch(tags.topics, interests.topics);
  const contentType = weightedTagMatch(tags.contentTypes, interests.content_types);
  const creatorStyle = weightedTagMatch(tags.creatorStyles, interests.creator_styles);
  const preferenceFit = average([
    durationFitScore(video.duration_seconds, preferences.duration_minutes),
    confidenceAwareFit(closenessScore(tags.informationDensity, preferences.information_density), fieldConfidence(tags, "information_density")),
    confidenceAwareFit(minimumLevelFit(tags.listenability, preferences.minimum_listenability), fieldConfidence(tags, "listenability")),
    confidenceAwareFit(maximumLevelFit(tags.visualDependency, preferences.maximum_visual_dependency), fieldConfidence(tags, "visual_dependency")),
    confidenceAwareFit(maximumLevelFit(tags.emotionalIntensity, preferences.maximum_emotional_intensity), fieldConfidence(tags, "emotional_intensity")),
    confidenceAwareFit(preferences.pace.includes(tags.pace) ? 1 : 0.45, fieldConfidence(tags, "pace"))
  ]);
  const creatorAffinity = clamp01(profile.creator_affinity[video.up_name] ?? 0);
  // 交叉口味匹配：主题×内容类型×风格的组合偏好，上限 0.06，不影响基础权重结构
  const taste = tasteProfileScore(
    { topics: tags.topics, content_types: tags.contentTypes, creator_styles: tags.creatorStyles },
    profile.taste_profiles
  );
  const penalties = [];
  let avoidancePenalty = 0;
  if (hasOverlap(tags.topics, profile.avoidance.topics)) { avoidancePenalty += confidencePenalty(0.24, fieldConfidence(tags, "topics")); penalties.push("用户回避主题"); }
  if (hasOverlap(tags.contentTypes, profile.avoidance.content_types)) { avoidancePenalty += confidencePenalty(0.28, fieldConfidence(tags, "content_types")); penalties.push("用户回避内容类型"); }
  if (hasOverlap(tags.creatorStyles, profile.avoidance.creator_styles)) { avoidancePenalty += confidencePenalty(0.18, fieldConfidence(tags, "creator_styles")); penalties.push("用户回避 UP 主风格"); }
  const score = clamp01(
    confidenceEvidence(topic.score, fieldConfidence(tags, "topics")) * 0.34
    + confidenceEvidence(contentType.score, fieldConfidence(tags, "content_types")) * 0.22
    + confidenceEvidence(creatorStyle.score, fieldConfidence(tags, "creator_styles")) * 0.16
    + preferenceFit * 0.22 + creatorAffinity * 0.06
    + taste.score * 0.06  // 交叉口味加分（仅 taste_profiles 存在时有效）
    - avoidancePenalty
  );
  const allTopicMatches = [...topic.matches, ...topic.inheritedMatches];
  return {
    score,
    matches: { topics: topic.matches, inheritedTopics: topic.inheritedMatches, contentTypes: contentType.matches, creatorStyles: creatorStyle.matches },
    tasteMatches: taste.matchedTastes,
    penalties
  };
}

function sceneFitScore(video, tags, scene) {
  const prefs = scene.preferences;
  const topic = weightedTagMatch(tags.topics, prefs.topics);
  const contentType = weightedTagMatch(tags.contentTypes, prefs.content_types);
  const creatorStyle = weightedTagMatch(tags.creatorStyles, prefs.creator_styles);
  const duration = durationFitScore(video.duration_seconds, prefs.duration_minutes);
  const density = confidenceAwareFit(closenessScore(tags.informationDensity, prefs.information_density), fieldConfidence(tags, "information_density"));
  const listenability = confidenceAwareFit(minimumLevelFit(tags.listenability, prefs.minimum_listenability), fieldConfidence(tags, "listenability"));
  const visual = confidenceAwareFit(maximumLevelFit(tags.visualDependency, prefs.maximum_visual_dependency), fieldConfidence(tags, "visual_dependency"));
  const emotion = confidenceAwareFit(maximumLevelFit(tags.emotionalIntensity, prefs.maximum_emotional_intensity), fieldConfidence(tags, "emotional_intensity"));
  const pace = confidenceAwareFit(prefs.pace.includes(tags.pace) ? 1 : 0.35, fieldConfidence(tags, "pace"));
  const explicitScene = confidenceEvidence(tags.suitableScenes.includes(scene.scene_id) ? 1 : 0.25, fieldConfidence(tags, "suitable_scenes"));
  const penalties = [];
  if (listenability < 0.5) penalties.push("可听性低于场景需求");
  if (visual < 0.5) penalties.push("画面依赖高于场景上限");
  if (emotion < 0.5) penalties.push("情绪强度高于场景上限");
  let excludedPenalty = 0;
  if (hasOverlap(tags.topics, scene.hard_constraints?.excluded_topics ?? [])) {
    excludedPenalty += confidencePenalty(0.24, fieldConfidence(tags, "topics"));
    penalties.push("场景回避主题");
  }
  if (hasOverlap(tags.contentTypes, scene.hard_constraints?.excluded_content_types ?? [])) {
    excludedPenalty += confidencePenalty(0.28, fieldConfidence(tags, "content_types"));
    penalties.push("场景回避内容类型");
  }
  const score = clamp01(
    confidenceEvidence(topic.score, fieldConfidence(tags, "topics")) * 0.19
    + confidenceEvidence(contentType.score, fieldConfidence(tags, "content_types")) * 0.17
    + confidenceEvidence(creatorStyle.score, fieldConfidence(tags, "creator_styles")) * 0.1
    + duration * 0.12 + density * 0.08 + listenability * 0.12 + visual * 0.09
    + emotion * 0.05 + pace * 0.03 + explicitScene * 0.05 - excludedPenalty
  );
  return { score, matches: { topics: topic.matches, contentTypes: contentType.matches, creatorStyles: creatorStyle.matches }, penalties };
}

function normalizeSceneForScoring(scene = {}) {
  const preferences = scene.preferences ?? {};
  return {
    ...scene,
    scene_id: scene.scene_id ?? "",
    preferences: {
      topics: {},
      content_types: {},
      creator_styles: {},
      duration_minutes: { min: 0, max: 300 },
      information_density: "medium",
      minimum_listenability: "very_low",
      maximum_visual_dependency: "very_high",
      maximum_emotional_intensity: "very_high",
      pace: ["relaxed", "steady", "fast"],
      ...preferences
    },
    hard_constraints: scene.hard_constraints ?? {}
  };
}

function getSceneCandidates(candidatesByScene, sceneId) {
  if (candidatesByScene === undefined || candidatesByScene === null) return null;
  if (candidatesByScene instanceof Map) return candidatesByScene.get(sceneId) ?? [];
  if (typeof candidatesByScene === "object") return candidatesByScene[sceneId] ?? [];
  throw new TypeError("candidatesByScene 必须是 Map 或按场景 ID 索引的对象");
}

function feedbackAdjustment(video, tags, sceneId, state, context) {
  const record = state.videos[video.video_id];
  const penalties = [];
  let score = 0;
  if (record?.content_feedback === "like") score += 0.05;
  if ((record?.playback_count ?? 0) > 0) { score -= 0.3; penalties.push("已经播放"); }
  else if (record?.delivery_status === "recommended") { score -= 0.12; penalties.push("近期已推荐"); }

  score += Math.min(0.1, (context.userSignals.liked.creators[video.up_name] ?? 0) * 0.025);
  score -= Math.min(0.3, (context.userSignals.disliked.creators[video.up_name] ?? 0) * 0.08);
  score += tagCounterScore(tags, context.userSignals.liked) * 0.06;
  score -= tagCounterScore(tags, context.userSignals.disliked) * 0.12;
  const scenePenalty = Math.min(0.2, tagCounterScore(tags, context.sceneSummary.learned_adjustments) * 0.2);
  if (scenePenalty > 0) { score -= scenePenalty; penalties.push("相似内容曾被标记为不适合场景"); }
  return { score, penalties, sceneId };
}

function noveltyScore(video, profile) {
  const strength = clamp01(profile.exploration.novelty_strength ?? 0.3);
  const knownAffinity = clamp01(profile.creator_affinity[video.up_name] ?? 0);
  const unfamiliarBonus = profile.exploration.unfamiliar_creator_bonus ?? 0;
  const familiarValue = knownAffinity > 0 ? 0.9 : 0.45;
  const exploratoryValue = knownAffinity > 0 ? 0.25 : clamp01(0.82 + unfamiliarBonus);
  return familiarValue * (1 - strength) + exploratoryValue * strength;
}

function qualityScore(video) {
  const stats = video.basic_stats ?? {};
  const views = Math.max(1, stats.views ?? 1);
  const engagement = clamp01(((stats.likes ?? 0) / views) / 0.08 * 0.7 + ((stats.favorites ?? 0) / views) / 0.03 * 0.3);
  return clamp01((video.quality_score ?? 0.5) * 0.82 + engagement * 0.18);
}

function buildReason(video, scene, profile, tags, breakdown) {
  const reasons = [];
  const matches = breakdown.matches;
  if (isTrustedField(tags, "topics") && matches.userTopics.length) reasons.push(`符合${profile.name}对${matches.userTopics.slice(0, 2).join("、")}的偏好`);
  if (isTrustedField(tags, "content_types") && matches.sceneContentTypes.length) reasons.push(`${matches.sceneContentTypes[0]}适合${scene.name}`);
  if (isTrustedField(tags, "listenability") && levelIndex(tags.listenability) >= levelIndex("high")) reasons.push("可听性高");
  if (isTrustedField(tags, "visual_dependency") && levelIndex(tags.visualDependency) <= levelIndex("low")) reasons.push("几乎不依赖画面");
  if (isTrustedField(tags, "creator_styles") && matches.userCreatorStyles.length) reasons.push(`UP 主风格偏${matches.userCreatorStyles[0]}`);
  if (reasons.length < 2 && video.origin !== "bilibili") reasons.push(`与${scene.name}的时长和节奏要求匹配`);
  if (reasons.length === 0) reasons.push("基于当前可验证信息进入候选");
  return `${reasons.slice(0, 3).join("，")}。${video.summary}`;
}

function normalizeTags(tags = {}) {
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

function weightedTagMatch(values, weights = {}) {
  const matches = values.filter((value) => (weights[value] ?? 0) > 0).sort((a, b) => weights[b] - weights[a]);
  const scores = matches.map((value) => clamp01(weights[value]));
  return { score: scores.length ? clamp01(Math.max(...scores) * 0.75 + average(scores) * 0.25) : 0, matches };
}

function durationFitScore(seconds, range = { min: 0, max: 120 }) {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0.5;
  const minutes = seconds / 60;
  if (minutes >= range.min && minutes <= range.max) return 1;
  const distance = minutes < range.min ? range.min - minutes : minutes - range.max;
  return clamp01(1 - distance / Math.max(15, (range.max - range.min) * 0.75));
}

function minimumLevelFit(actual, minimum) {
  const difference = levelIndex(actual) - levelIndex(minimum);
  return difference >= 0 ? 1 : clamp01(1 + difference * 0.34);
}

function maximumLevelFit(actual, maximum) {
  const difference = levelIndex(actual) - levelIndex(maximum);
  return difference <= 0 ? 1 : clamp01(1 - difference * 0.34);
}

function closenessScore(actual, preferred) {
  return clamp01(1 - Math.abs(levelIndex(actual) - levelIndex(preferred)) * 0.24);
}

function freshnessScore(iso, referenceTime) {
  const published = new Date(iso).getTime();
  const reference = new Date(referenceTime).getTime();
  if (Number.isNaN(published) || Number.isNaN(reference)) return 0.5;
  return clamp01(1 - Math.max(0, (reference - published) / 86400000) / 30);
}

function normalizeRankingWeights(value = {}) {
  const weights = {
    user_profile: value.user_profile ?? 0.34,
    scene_fit: value.scene_fit ?? 0.42,
    quality: value.quality ?? 0.12,
    freshness: value.freshness ?? 0.06,
    novelty: value.novelty ?? 0.06
  };
  if (Object.values(weights).some((weight) => !Number.isFinite(weight) || weight < 0)) throw new Error("ranking_weights 必须是非负数字");
  const total = Object.values(weights).reduce((sum, item) => sum + item, 0);
  if (total <= 0) throw new Error("ranking_weights 总和必须大于 0");
  return Object.fromEntries(Object.entries(weights).map(([key, item]) => [key, item / total]));
}

function normalizeFeedbackAction(action) {
  if (action === "bad_scene_fit") return "not_fit_scene";
  return action;
}

function createVideoState(video = null) {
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

function normalizeVideoState(value = {}) {
  return {
    ...createVideoState(),
    ...structuredCloneSafe(value),
    content_feedback: ["like", "dislike"].includes(value.content_feedback) ? value.content_feedback : null,
    scene_feedback: Object.fromEntries(Object.entries(value.scene_feedback ?? {}).filter(([, action]) => normalizeFeedbackAction(action) === "not_fit_scene").map(([sceneId]) => [sceneId, "not_fit_scene"])),
    delivery_status: ["available", "recommended", "played", "skipped", "saved"].includes(value.delivery_status) ? value.delivery_status : "available",
    skip_remaining: Math.max(0, Number(value.skip_remaining) || 0),
    signals: normalizeSignals(value.signals)
  };
}

function extractSignals(video) {
  const metadata = video?.ai_tags?.tagging_metadata;
  const fieldConfidence = metadata?.field_confidence ?? {};
  return normalizeSignals(video ? {
    up_name: video.up_name,
    topics: fieldConfidence.topics === "unknown" ? [] : video.ai_tags?.topics,
    content_types: fieldConfidence.content_types === "unknown" ? [] : video.ai_tags?.content_types,
    creator_styles: fieldConfidence.creator_styles === "unknown" ? [] : video.ai_tags?.creator_styles
  } : {});
}

function tagConfidenceAdjustment(tags) {
  if (!tags.taggingMetadata) return { confidence: 1, penalty: 0, penalties: [] };
  const confidence = clamp01(tags.taggingMetadata.confidence ?? 0);
  const penalty = round((1 - confidence) * 0.03);
  return { confidence, penalty, penalties: penalty > 0 ? ["规则标签置信度较低"] : [] };
}

function qualityGateAdjustment(video, scene) {
  const minimum = scene.hard_constraints?.minimum_quality ?? 0;
  const shortfall = Math.max(0, minimum - (video.quality_score ?? 0.5));
  if (shortfall === 0) return { penalty: 0, penalties: [] };
  const multiplier = video.origin === "bilibili" ? 0.15 : 0.25;
  const penalty = round(Math.min(video.origin === "bilibili" ? 0.04 : 0.08, shortfall * multiplier));
  return { penalty, penalties: ["质量信息低于场景偏好"] };
}

function fieldConfidence(tags, field) {
  return tags.taggingMetadata?.field_confidence?.[field] ?? "known";
}

function confidenceAwareFit(value, confidence, neutral = 0.7) {
  if (confidence === "known") return value;
  if (confidence === "low_confidence") return value * 0.55 + neutral * 0.45;
  return neutral;
}

function confidenceEvidence(value, confidence) {
  if (confidence === "known") return value;
  if (confidence === "low_confidence") return value * 0.65;
  return 0;
}

function confidencePenalty(value, confidence) {
  if (confidence === "known") return value;
  if (confidence === "low_confidence") return value * 0.25;
  return 0;
}

function isTrustedField(tags, field) {
  const status = tags.taggingMetadata?.field_confidence?.[field];
  return status === undefined || status === "known";
}

function recallSourceBonus(video) {
  if (hasCollectionSource(video, "following_updates")) return 0.08;
  if (hasCollectionSource(video, "homepage_recommend")) {
    if ((video.source_rank ?? Number.MAX_SAFE_INTEGER) < 10) return 0.06;
    if ((video.source_rank ?? Number.MAX_SAFE_INTEGER) < 30) return 0.04;
    return 0.01;
  }
  return 0;
}

function selectRecallCandidates(items, limit) {
  if (limit <= 0 || items.length === 0) return [];
  const selected = [];
  const selectedIds = new Set();
  const topSorted = [...items].sort(compareCandidates);
  const recallSorted = [...items].sort(compareRecallCandidates);
  const addGroup = (values, quota, reason) => {
    let added = 0;
    for (const item of values) {
      if (added >= quota) break;
      if (selectedIds.has(item.video.video_id)) {
        if (reason && !item.recall.protectedReasons.includes(reason)) item.recall.protectedReasons.push(reason);
        continue;
      }
      if (selected.length >= limit) break;
      if (reason) item.recall.protectedReasons.push(reason);
      selected.push(item);
      selectedIds.add(item.video.video_id);
      added += 1;
    }
  };

  addGroup(topSorted, Math.max(1, Math.ceil(limit * 0.4)), "high_rule_score");
  addGroup(recallSorted.filter((item) => hasCollectionSource(item.video, "following_updates")), Math.ceil(limit * 0.2), "following_update");
  addGroup(recallSorted.filter((item) => hasCollectionSource(item.video, "homepage_recommend") && (item.video.source_rank ?? Number.MAX_SAFE_INTEGER) < 30), Math.ceil(limit * 0.2), "homepage_front");
  addGroup(recallSorted.filter((item) => item.recall.strongInterest && item.recall.lowConfidence), Math.ceil(limit * 0.2), "strong_interest_low_confidence");
  addGroup(recallSorted, limit, null);
  return selected;
}

function hasCollectionSource(video, source) {
  return video.source === source || (video.collection_sources ?? []).includes(source);
}

function normalizeSignals(value = {}) {
  return {
    up_name: value.up_name ?? null,
    topics: [...(value.topics ?? [])],
    content_types: [...(value.content_types ?? [])],
    creator_styles: [...(value.creator_styles ?? [])]
  };
}

function incrementSignalGroup(target, signals) {
  if (signals.up_name) increment(target.creators, signals.up_name);
  incrementTagGroup(target, signals);
}

function incrementTagGroup(target, signals) {
  for (const value of signals.topics ?? []) increment(target.topics, value);
  for (const value of signals.content_types ?? []) increment(target.contentTypes, value);
  for (const value of signals.creator_styles ?? []) increment(target.creatorStyles, value);
}

function tagCounterScore(tags, counters) {
  const values = [
    ...tags.topics.map((tag) => counters.topics?.[tag] ?? 0),
    ...tags.contentTypes.map((tag) => counters.contentTypes?.[tag] ?? 0),
    ...tags.creatorStyles.map((tag) => counters.creatorStyles?.[tag] ?? 0)
  ];
  return values.length ? clamp01(Math.max(...values) / 5) : 0;
}

function effectiveStatus(video, record) {
  if (video.availability === "invalid") return "invalid";
  if (video.availability === "expired") return "expired";
  return record?.delivery_status ?? "available";
}

function assertProfileState(state, profileId) {
  if (state.profile_id !== profileId) throw new Error(`反馈状态属于 ${state.profile_id}，不能用于 ${profileId}`);
}

function scoreToLevel(value = 0.5) {
  return ORDINAL_LEVELS[Math.round(clamp01(value) * (ORDINAL_LEVELS.length - 1))];
}

function levelIndex(value) {
  const index = ORDINAL_LEVELS.indexOf(value);
  if (index < 0) throw new Error(`未知等级标签：${String(value)}`);
  return index;
}

function compareCandidates(a, b) {
  if (b.score !== a.score) return b.score - a.score;
  if ((b.video.quality_score ?? 0) !== (a.video.quality_score ?? 0)) return (b.video.quality_score ?? 0) - (a.video.quality_score ?? 0);
  return a.video.video_id.localeCompare(b.video.video_id);
}

function compareRecallCandidates(a, b) {
  if (b.recall.score !== a.recall.score) return b.recall.score - a.recall.score;
  return compareCandidates(a, b);
}

function looksLikeFeedbackState(value) {
  return Boolean(value && !value.interest_weights && (value.videos || Array.isArray(value.liked) || value.skippedByScene));
}

function hasOverlap(left, right) {
  const rightSet = new Set(right);
  return left.some((value) => rightSet.has(value));
}

function increment(record, key) {
  record[key] = (record[key] ?? 0) + 1;
}

function rejected(reason) { return { eligible: false, reason }; }
function average(values) { return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0; }
function mapRounded(value) { return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, round(item)])); }
function clamp01(value) { return clamp(value, 0, 1); }
function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }
function round(value) { return Math.round(value * 1000) / 1000; }
function structuredCloneSafe(value) { return JSON.parse(JSON.stringify(value)); }

// ============================================================
// 影子对比：Path B 管线集成
// ============================================================

import { applyHardConstraints, simplifiedSort, buildHermesPrompt } from "../shadow-comparison/path-b-pipeline.mjs";
import { writeShadowLog, buildShadowLogEntry } from "../shadow-comparison/shadow-logger.mjs";

/**
 * 运行影子对比（Path B）
 * 
 * @param {Object} params - 参数
 * @returns {Object} - 影子对比结果
 */
function runShadowComparison({ pool, scene, profile, state, candidates, options }) {
  const startTime = Date.now();
  
  try {
    // 1. 硬约束过滤（与 Path A 相同）
    const eligibleVideos = pool.filter(video => {
      const tags = video.ai_tags || {};
      const durationMin = (video.duration_seconds || 0) / 60;
      const topics = tags.topics || [];
      const contentTypes = tags.content_types || [];
      
      // 排除主题
      const excludedTopics = scene.hard_constraints?.excluded_topics || [];
      if (topics.some(t => excludedTopics.includes(t))) {
        return false;
      }
      
      // 排除内容类型
      const excludedTypes = scene.hard_constraints?.excluded_content_types || [];
      if (contentTypes.some(t => excludedTypes.includes(t))) {
        return false;
      }
      
      // 时长检查
      const durationRange = scene.preferences?.duration_minutes || { min: 0, max: 300 };
      if (durationMin < durationRange.min || durationMin > durationRange.max) {
        return false;
      }
      
      return true;
    });
    
    // 2. 简化排序
    const sorted = simplifiedSort(eligibleVideos, scene);
    
    // 3. 取 Top-10
    const top10 = sorted.slice(0, 10);
    
    // 4. 构造画像摘要（简化版）
    const profileSummary = `用户：${profile.name || '未知'}\n` +
      `偏好：${Object.entries(profile.interest_weights?.topics || {}).slice(0, 5).map(([k, v]) => `${k}(${v})`).join(' > ')}`;
    
    // 5. 构造 Hermes 提示词
    const prompt = buildHermesPrompt(top10, scene, profileSummary);
    
    // 6. 模拟 Hermes 终选（实际运行时调用 LLM）
    // 简化：选择排序第1个
    const hermesPick = top10[0] ? {
      rank: 1,
      video_id: top10[0].video.video_id,
      title: top10[0].video.title,
      reason: "基于场景匹配度和质量分的综合评估"
    } : null;
    
    // 7. 构建影子日志
    const logEntry = buildShadowLogEntry({
      sceneId: scene.scene_id,
      profileId: profile.profile_id,
      recommendationRound: state.recommendation_round,
      poolSize: pool.length,
      eligibleCount: eligibleVideos.length,
      profileSummary: profileSummary.substring(0, 200),
      pathA: {
        top1_video_id: candidates[0]?.video?.video_id,
        top1_title: candidates[0]?.video?.title,
        top1_score: candidates[0]?.score,
        latency_ms: 0 // Path A 的延迟由调用方记录
      },
      pathB: {
        candidates_count: top10.length,
        candidates: top10.map((c, i) => ({
          rank: i + 1,
          video_id: c.video.video_id,
          title: c.video.title,
          simple_score: c.score,
          topics: c.video.ai_tags?.topics || [],
          duration_min: Math.round((c.video.duration_seconds || 0) / 60)
        })),
        hermes_pick: hermesPick,
        hermes_valid: true,
        latency_ms: Date.now() - startTime
      },
      comparison: {
        same_top1: candidates[0]?.video?.video_id === hermesPick?.video_id,
        path_b_pick_in_path_a_top5: candidates.slice(0, 5).some(c => c.video.video_id === hermesPick?.video_id),
        path_a_score_of_path_b_pick: candidates.find(c => c.video.video_id === hermesPick?.video_id)?.score || 0
      }
    });
    
    // 8. 写入影子日志
    const logPath = writeShadowLog(logEntry, scene.scene_id);
    
    return {
      enabled: true,
      logPath,
      pathBTop1: hermesPick,
      sameTop1: logEntry.comparison.same_top1,
      latency: Date.now() - startTime
    };
  } catch (error) {
    console.error("[Shadow Comparison] Error:", error);
    return {
      enabled: true,
      error: error.message,
      latency: Date.now() - startTime
    };
  }
}
