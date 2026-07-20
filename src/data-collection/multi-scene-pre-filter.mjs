/**
 * 第一层多场景聚合预过滤器。
 * 只淘汰没有任何场景可接纳的视频，不包含场景 ID 特判。
 */
export function applyMultiScenePreFilter(videos, sceneConfigs) {
  assertInputs(videos, sceneConfigs);
  const durationRanges = sceneConfigs
    .map((scene) => scene?.preferences?.duration_minutes)
    .filter(isDurationRange)
    .map((range) => ({ min: range.min, max: range.max }));
  const excludedTopics = intersectExclusions(sceneConfigs, "excluded_topics");
  const excludedContentTypes = intersectExclusions(sceneConfigs, "excluded_content_types");
  const accepted = [];
  const rejected = [];
  const rejectedReasons = {
    duration_outside_all_scenes: 0,
    excluded_topics_by_all_scenes: 0,
    excluded_content_types_by_all_scenes: 0
  };

  for (const video of videos) {
    const reasons = [];
    const minutes = Number(video?.duration_seconds) / 60;
    if (durationRanges.length > 0 && (!Number.isFinite(minutes) || !durationRanges.some((range) => minutes >= range.min && minutes <= range.max))) {
      reasons.push("duration_outside_all_scenes");
    }
    if (hasOverlap(video?.ai_tags?.topics, excludedTopics)) reasons.push("excluded_topics_by_all_scenes");
    if (hasOverlap(video?.ai_tags?.content_types, excludedContentTypes)) reasons.push("excluded_content_types_by_all_scenes");

    if (reasons.length === 0) accepted.push(video);
    else {
      rejected.push({ video, reasons });
      for (const reason of reasons) rejectedReasons[reason] += 1;
    }
  }

  return {
    accepted,
    rejected,
    stats: {
      input_count: videos.length,
      output_count: accepted.length,
      rejected_count: rejected.length,
      rejection_rate: ratio(rejected.length, videos.length),
      rejected_reasons: rejectedReasons,
      aggregate_constraints: {
        duration_ranges: durationRanges,
        excluded_topics: [...excludedTopics],
        excluded_content_types: [...excludedContentTypes]
      }
    }
  };
}

function intersectExclusions(sceneConfigs, field) {
  if (sceneConfigs.length === 0) return new Set();
  const sets = sceneConfigs.map((scene) => new Set(arrayOfStrings(scene?.hard_constraints?.[field])));
  return sets.slice(1).reduce(
    (intersection, values) => new Set([...intersection].filter((value) => values.has(value))),
    sets[0]
  );
}

function isDurationRange(value) {
  return Number.isFinite(value?.min) && Number.isFinite(value?.max) && value.min >= 0 && value.max >= value.min;
}

function arrayOfStrings(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string" && item) : [];
}

function hasOverlap(values, excluded) {
  return arrayOfStrings(values).some((value) => excluded.has(value));
}

function ratio(numerator, denominator) {
  return denominator === 0 ? 0 : Math.round((numerator / denominator) * 1000) / 1000;
}

function assertInputs(videos, sceneConfigs) {
  if (!Array.isArray(videos)) throw new TypeError("videos 必须是数组");
  if (!Array.isArray(sceneConfigs)) throw new TypeError("sceneConfigs 必须是数组");
}
