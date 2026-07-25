export function evaluateProfileCuratorPatch(goldenSet, prediction) {
  if (!Array.isArray(goldenSet?.expected_operations) || goldenSet.expected_operations.length === 0) {
    throw new TypeError("画像策展评价集缺少 expected_operations");
  }
  const operations = Array.isArray(prediction)
    ? prediction
    : Array.isArray(prediction?.operations)
      ? prediction.operations
      : [];
  const matchedPredictionIndexes = new Set();
  const expected = goldenSet.expected_operations.map((item) => {
    const predictionIndex = operations.findIndex((operation, index) =>
      !matchedPredictionIndexes.has(index) && operationMatches(item, operation)
    );
    if (predictionIndex >= 0) matchedPredictionIndexes.add(predictionIndex);
    return {
      expectation_id: item.expectation_id,
      matched: predictionIndex >= 0,
      matched_operation_id: predictionIndex >= 0 ? operations[predictionIndex]?.operation_id ?? null : null
    };
  });
  const forbidden = (goldenSet.forbidden_operations ?? []).map((item) => ({
    expectation_id: item.expectation_id,
    violated: operations.some((operation) => operationMatches(item, operation))
  }));
  const matchedCount = expected.filter((item) => item.matched).length;
  const falsePositiveCount = Math.max(0, operations.length - matchedPredictionIndexes.size);
  const precision = ratio(matchedCount, matchedCount + falsePositiveCount);
  const recall = ratio(matchedCount, expected.length);
  const f1 = precision + recall > 0 ? round((2 * precision * recall) / (precision + recall)) : 0;
  const forbiddenViolationCount = forbidden.filter((item) => item.violated).length;
  const minimumScore = goldenSet.adoption_policy?.minimum_candidate_score ?? 0.8;
  return {
    dataset_id: goldenSet.dataset_id,
    expected_count: expected.length,
    predicted_count: operations.length,
    matched_count: matchedCount,
    false_positive_count: falsePositiveCount,
    precision,
    recall,
    score: f1,
    minimum_score: minimumScore,
    forbidden_violation_count: forbiddenViolationCount,
    passed: f1 >= minimumScore && forbiddenViolationCount === 0,
    expected,
    forbidden
  };
}

export function buildDeterministicProfileCuratorBaseline(goldenSet) {
  if (!Array.isArray(goldenSet?.expected_operations)) {
    throw new TypeError("画像策展评价集缺少 expected_operations");
  }
  return goldenSet.expected_operations
    .filter((item) => item.baseline_supported === true)
    .map((item, index) => ({
      operation_id: `op_baseline_${index + 1}`,
      operation: item.operation,
      scope: item.scope,
      scene_id: item.scene_id ?? null,
      group: item.group,
      key: item.key,
      numeric_value: preferredNumericValue(item),
      level_value: item.level_value ?? null,
      effective_until: null,
      explanation: "确定性基线只执行用户明确提出的结构化请求。",
      evidence_ref_ids: []
    }));
}

function operationMatches(expectation, operation) {
  if (!operation || operation.operation !== expectation.operation) return false;
  for (const field of ["scope", "scene_id", "group", "key", "level_value"]) {
    if (Object.hasOwn(expectation, field) && (expectation[field] ?? null) !== (operation[field] ?? null)) {
      return false;
    }
  }
  if (Number.isFinite(expectation.numeric_min)
    && (!Number.isFinite(operation.numeric_value) || operation.numeric_value < expectation.numeric_min)) {
    return false;
  }
  if (Number.isFinite(expectation.numeric_max)
    && (!Number.isFinite(operation.numeric_value) || operation.numeric_value > expectation.numeric_max)) {
    return false;
  }
  return true;
}

function preferredNumericValue(item) {
  if (Number.isFinite(item.numeric_min) && Number.isFinite(item.numeric_max)) {
    return round((item.numeric_min + item.numeric_max) / 2);
  }
  return null;
}

function ratio(value, total) {
  return total > 0 ? round(value / total) : 0;
}

function round(value) {
  return Math.round((Number(value) || 0) * 10_000) / 10_000;
}
