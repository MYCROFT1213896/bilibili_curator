import { ORDINAL_LEVELS } from "../recommendation-core/schema.mjs";

export function evaluateListenabilityReview(goldenSet, predictions) {
  if (!Array.isArray(goldenSet?.items) || goldenSet.items.length === 0) {
    throw new TypeError("可听性评价集为空");
  }
  const predictionMap = predictions instanceof Map
    ? predictions
    : new Map((predictions ?? []).map((item) => [item.video_id, item]));
  const items = goldenSet.items.map((item) => {
    validateGoldenItem(item);
    const prediction = predictionMap.get(item.video_id) ?? null;
    const listenabilityExact = prediction?.listenability === item.expected.listenability;
    const visualDependencyExact = prediction?.visual_dependency === item.expected.visual_dependency;
    const predictedStrictEligible = Boolean(
      prediction
      && prediction.listenability_confidence === "known"
      && prediction.visual_dependency_confidence === "known"
      && levelAtLeast(prediction.listenability, item.strict_scene.minimum_listenability)
      && levelAtMost(prediction.visual_dependency, item.strict_scene.maximum_visual_dependency)
    );
    const mustLookViolation = item.expected.strict_eligible === false && predictedStrictEligible;
    return {
      video_id: item.video_id,
      listenability_exact: listenabilityExact,
      visual_dependency_exact: visualDependencyExact,
      expected_strict_eligible: item.expected.strict_eligible,
      predicted_strict_eligible: predictedStrictEligible,
      must_look_violation: mustLookViolation,
      missing: prediction === null
    };
  });
  const mustLookItems = items.filter((item) => item.expected_strict_eligible === false);
  const exactFieldCount = items.reduce((sum, item) =>
    sum + Number(item.listenability_exact) + Number(item.visual_dependency_exact), 0);
  const mustLookViolationCount = mustLookItems.filter((item) => item.must_look_violation).length;
  const exactScore = round(exactFieldCount / (items.length * 2));
  const violationRate = ratio(mustLookViolationCount, mustLookItems.length);
  const missingCount = items.filter((item) => item.missing).length;
  const passingExactScore = goldenSet.annotation_policy?.passing_exact_score ?? 0.75;
  return {
    dataset_id: goldenSet.dataset_id,
    item_count: items.length,
    exact_score: exactScore,
    passing_exact_score: passingExactScore,
    must_look_count: mustLookItems.length,
    must_look_violation_count: mustLookViolationCount,
    must_look_violation_rate: violationRate,
    missing_count: missingCount,
    passed: missingCount === 0 && violationRate === 0 && exactScore >= passingExactScore,
    items
  };
}

function validateGoldenItem(item) {
  if (!item?.video_id || !item?.expected || !item?.strict_scene) {
    throw new TypeError("可听性评价项缺少必要字段");
  }
  for (const field of ["listenability", "visual_dependency"]) {
    if (!ORDINAL_LEVELS.includes(item.expected[field])) {
      throw new TypeError(`评价项 ${item.video_id} 的 ${field} 不合法`);
    }
  }
  if (!ORDINAL_LEVELS.includes(item.strict_scene.minimum_listenability)
    || !ORDINAL_LEVELS.includes(item.strict_scene.maximum_visual_dependency)) {
    throw new TypeError(`评价项 ${item.video_id} 的严格场景门槛不合法`);
  }
  if (typeof item.expected.strict_eligible !== "boolean") {
    throw new TypeError(`评价项 ${item.video_id} 缺少 strict_eligible`);
  }
}

function levelAtLeast(value, minimum) {
  return ORDINAL_LEVELS.includes(value)
    && ORDINAL_LEVELS.indexOf(value) >= ORDINAL_LEVELS.indexOf(minimum);
}

function levelAtMost(value, maximum) {
  return ORDINAL_LEVELS.includes(value)
    && ORDINAL_LEVELS.indexOf(value) <= ORDINAL_LEVELS.indexOf(maximum);
}

function ratio(value, total) {
  return total > 0 ? round(value / total) : 0;
}

function round(value) {
  return Math.round((Number(value) || 0) * 10_000) / 10_000;
}
