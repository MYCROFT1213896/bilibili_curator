const STRENGTHS = new Set(["weak", "medium", "strong"]);
const CONFIDENCES = new Set(["low", "medium", "high"]);
const MAXIMUMS = Object.freeze({
  stable_interests: 20,
  recent_interests: 12,
  creator_and_series_affinity: 20,
  exploration: 12,
  avoidance: 12,
  uncertainties: 12,
  manual_corrections: 100
});
const SENSITIVE_PATTERNS = [
  /年龄(?:是|为|约|大概|可能)/,
  /性别(?:是|为|可能)/,
  /职业(?:是|为|可能)/,
  /收入(?:是|为|约|大概|可能)/,
  /教育程度(?:是|为|可能)/,
  /居住地(?:是|为|可能)/,
  /健康状况(?:是|为|可能)/,
  /宗教信仰(?:是|为|可能)/,
  /政治立场(?:是|为|可能)/,
  /用户.{0,8}(?:是|为|从事).{0,16}(?:程序员|工程师|设计师|导演|摄影师|教师|学生|医生|律师|创业者|自由职业)/,
  /\b(?:age|gender|occupation|income|religion|political stance|health status)\b/i
];

export function assertMinimalProfile(value, context = {}) {
  const errors = [];
  if (!isPlainObject(value)) {
    throw validationError([{ path: "$", code: "invalid_object" }]);
  }
  rejectExtraKeys(value, [
    "schema_version",
    "generated_at",
    "data_coverage",
    "summary",
    "stable_interests",
    "recent_interests",
    "content_preferences",
    "creator_and_series_affinity",
    "exploration",
    "avoidance",
    "uncertainties",
    "manual_corrections"
  ], "$", errors);
  if (value.schema_version !== "minimal-profile.v1") {
    errors.push(finding("$.schema_version", "invalid_literal"));
  }
  if (!isIso(value.generated_at)) {
    errors.push(finding("$.generated_at", "invalid_datetime"));
  }
  validateDataCoverage(value.data_coverage, errors);
  validateText(value.summary, "$.summary", 1, 1_500, errors);
  validateInterestList(value.stable_interests, "$.stable_interests", MAXIMUMS.stable_interests, errors);
  validateInterestList(value.recent_interests, "$.recent_interests", MAXIMUMS.recent_interests, errors);
  validateContentPreferences(value.content_preferences, errors);
  for (const field of [
    "creator_and_series_affinity",
    "exploration",
    "avoidance",
    "uncertainties",
    "manual_corrections"
  ]) {
    validateTextList(value[field], `$.${field}`, MAXIMUMS[field], errors);
  }
  const expectedCorrections = Array.isArray(context.manualCorrections)
    ? context.manualCorrections
    : [];
  if (JSON.stringify(value.manual_corrections ?? []) !== JSON.stringify(expectedCorrections)) {
    errors.push(finding("$.manual_corrections", "manual_corrections_mismatch"));
  }
  if (context.facts) validateCoverageMatchesFacts(value.data_coverage, context.facts, errors);
  scanSensitive(value, "$", errors);
  if (errors.length > 0) throw validationError(errors);
  return value;
}

function validateCoverageMatchesFacts(coverage, facts, errors) {
  if (!isPlainObject(coverage) || !isPlainObject(facts?.data_coverage)) return;
  const expected = {
    sources: facts.data_coverage.sources,
    from: facts.data_coverage.watch_from,
    to: facts.data_coverage.watch_to,
    watch_count: facts.data_coverage.watch_rows_parsed,
    follow_count: facts.data_coverage.follow_count,
    limitations: facts.data_coverage.limitations
  };
  for (const [field, expectedValue] of Object.entries(expected)) {
    if (JSON.stringify(coverage[field]) !== JSON.stringify(expectedValue)) {
      errors.push(finding(`$.data_coverage.${field}`, "coverage_mismatch"));
    }
  }
}

export function minimalProfileJsonSchema() {
  const textArray = (maximum) => ({
    type: "array",
    maxItems: maximum,
    items: { type: "string", minLength: 1, maxLength: 300 }
  });
  const interestArray = (maximum) => ({
    type: "array",
    maxItems: maximum,
    items: {
      type: "object",
      additionalProperties: false,
      required: ["label", "strength", "confidence", "why"],
      properties: {
        label: { type: "string", minLength: 1, maxLength: 100 },
        strength: { enum: [...STRENGTHS] },
        confidence: { enum: [...CONFIDENCES] },
        why: { type: "string", minLength: 1, maxLength: 500 }
      }
    }
  });
  return {
    type: "object",
    additionalProperties: false,
    required: [
      "schema_version",
      "generated_at",
      "data_coverage",
      "summary",
      "stable_interests",
      "recent_interests",
      "content_preferences",
      "creator_and_series_affinity",
      "exploration",
      "avoidance",
      "uncertainties",
      "manual_corrections"
    ],
    properties: {
      schema_version: { const: "minimal-profile.v1" },
      generated_at: { type: "string", format: "date-time" },
      data_coverage: {
        type: "object",
        additionalProperties: false,
        required: ["sources", "from", "to", "watch_count", "follow_count", "limitations"],
        properties: {
          sources: textArray(8),
          from: { type: ["string", "null"], format: "date-time" },
          to: { type: ["string", "null"], format: "date-time" },
          watch_count: { type: "integer", minimum: 0 },
          follow_count: { type: "integer", minimum: 0 },
          limitations: textArray(20)
        }
      },
      summary: { type: "string", minLength: 1, maxLength: 1_500 },
      stable_interests: interestArray(MAXIMUMS.stable_interests),
      recent_interests: interestArray(MAXIMUMS.recent_interests),
      content_preferences: {
        type: "object",
        additionalProperties: false,
        required: ["duration", "forms", "narrative", "learning", "contextual"],
        properties: {
          duration: textArray(12),
          forms: textArray(12),
          narrative: textArray(12),
          learning: textArray(12),
          contextual: textArray(12)
        }
      },
      creator_and_series_affinity: textArray(MAXIMUMS.creator_and_series_affinity),
      exploration: textArray(MAXIMUMS.exploration),
      avoidance: textArray(MAXIMUMS.avoidance),
      uncertainties: textArray(MAXIMUMS.uncertainties),
      manual_corrections: textArray(MAXIMUMS.manual_corrections)
    }
  };
}

function validateDataCoverage(value, errors) {
  const path = "$.data_coverage";
  if (!isPlainObject(value)) {
    errors.push(finding(path, "invalid_object"));
    return;
  }
  rejectExtraKeys(value, [
    "sources", "from", "to", "watch_count", "follow_count", "limitations"
  ], path, errors);
  validateTextList(value.sources, `${path}.sources`, 8, errors);
  for (const field of ["from", "to"]) {
    if (value[field] !== null && !isIso(value[field])) {
      errors.push(finding(`${path}.${field}`, "invalid_datetime"));
    }
  }
  for (const field of ["watch_count", "follow_count"]) {
    if (!Number.isInteger(value[field]) || value[field] < 0) {
      errors.push(finding(`${path}.${field}`, "invalid_non_negative_integer"));
    }
  }
  validateTextList(value.limitations, `${path}.limitations`, 20, errors);
}

function validateInterestList(value, path, maximum, errors) {
  if (!Array.isArray(value) || value.length > maximum) {
    errors.push(finding(path, "invalid_array"));
    return;
  }
  value.forEach((item, index) => {
    const itemPath = `${path}.${index}`;
    if (!isPlainObject(item)) {
      errors.push(finding(itemPath, "invalid_object"));
      return;
    }
    rejectExtraKeys(item, ["label", "strength", "confidence", "why"], itemPath, errors);
    validateText(item.label, `${itemPath}.label`, 1, 100, errors);
    validateText(item.why, `${itemPath}.why`, 1, 500, errors);
    if (!STRENGTHS.has(item.strength)) {
      errors.push(finding(`${itemPath}.strength`, "invalid_enum"));
    }
    if (!CONFIDENCES.has(item.confidence)) {
      errors.push(finding(`${itemPath}.confidence`, "invalid_enum"));
    }
  });
}

function validateContentPreferences(value, errors) {
  const path = "$.content_preferences";
  if (!isPlainObject(value)) {
    errors.push(finding(path, "invalid_object"));
    return;
  }
  const fields = ["duration", "forms", "narrative", "learning", "contextual"];
  rejectExtraKeys(value, fields, path, errors);
  fields.forEach((field) => validateTextList(value[field], `${path}.${field}`, 12, errors));
}

function validateTextList(value, path, maximum, errors) {
  if (!Array.isArray(value) || value.length > maximum) {
    errors.push(finding(path, "invalid_array"));
    return;
  }
  value.forEach((item, index) =>
    validateText(item, `${path}.${index}`, 1, 300, errors)
  );
}

function validateText(value, path, minimum, maximum, errors) {
  if (typeof value !== "string"
    || value.trim().length < minimum
    || value.length > maximum) {
    errors.push(finding(path, "invalid_text"));
  }
}

function rejectExtraKeys(value, allowed, path, errors) {
  if (!isPlainObject(value)) return;
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) errors.push(finding(`${path}.${key}`, "additional_property"));
  }
}

function scanSensitive(value, path, errors) {
  if (typeof value === "string") {
    if (SENSITIVE_PATTERNS.some((pattern) => pattern.test(value))) {
      errors.push(finding(path, "sensitive_inference"));
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanSensitive(item, `${path}.${index}`, errors));
    return;
  }
  if (isPlainObject(value)) {
    Object.entries(value).forEach(([key, item]) => scanSensitive(item, `${path}.${key}`, errors));
  }
}

function isIso(value) {
  return typeof value === "string"
    && value.includes("T")
    && !Number.isNaN(new Date(value).getTime());
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function finding(path, code) {
  return { path, code };
}

function validationError(errors) {
  const error = new TypeError("minimal-profile.v1 校验失败");
  error.code = "MINIMAL_PROFILE_INVALID";
  error.errors = errors;
  return error;
}
