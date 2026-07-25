export const JOINT_CURATION_OUTCOME_TYPES = Object.freeze([
  "shown",
  "accepted",
  "switch_requested",
  "played"
]);

export function createJointCurationRunRecord(resolution) {
  if (!resolution?.request_id) throw new TypeError("终选结果缺少 request_id");
  return {
    schema_version: "1.0",
    request_id: resolution.request_id,
    candidate_count: resolution.candidate_snapshot?.count ?? 0,
    eligible_count: resolution.candidate_snapshot?.eligible_count ?? 0,
    candidate_coverage_rate: resolution.telemetry?.candidate_coverage_rate ?? null,
    selected_count: resolution.telemetry?.selected_count ?? 0,
    selection_latency_ms: resolution.telemetry?.selection_latency_ms ?? null,
    model_cost_usd: resolution.telemetry?.model_cost_usd ?? null,
    fallback_used: resolution.telemetry?.fallback_used === true,
    fallback_succeeded: resolution.telemetry?.fallback_succeeded,
    hard_constraint_violation_count: resolution.telemetry?.hard_constraint_violation_count ?? 0,
    outcome_events: []
  };
}

export function applyJointCurationOutcome(recordValue, event) {
  const record = structuredClone(recordValue);
  if (!record?.request_id || !Array.isArray(record.outcome_events)) {
    throw new TypeError("终选运行记录格式无效");
  }
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(event?.event_id ?? "")) {
    throw new TypeError("outcome event_id 格式无效");
  }
  if (!JOINT_CURATION_OUTCOME_TYPES.includes(event?.type)) {
    throw new TypeError(`不支持的终选结果事件：${String(event?.type)}`);
  }
  const existing = record.outcome_events.find((item) => item.event_id === event.event_id);
  if (existing) {
    const suppliedOccurredAt = event.occurred_at === undefined ? null : toIso(event.occurred_at);
    if (existing.type !== event.type
      || (suppliedOccurredAt !== null && existing.occurred_at !== suppliedOccurredAt)) {
      throw new TypeError(`event_id 已存在但内容不同：${event.event_id}`);
    }
    return record;
  }
  const occurredAt = toIso(event.occurred_at ?? new Date());
  record.outcome_events.push({
    event_id: event.event_id,
    type: event.type,
    occurred_at: occurredAt
  });
  return record;
}

export function evaluateJointCurationMetrics(recordsValue) {
  if (!Array.isArray(recordsValue)) throw new TypeError("records 必须是数组");
  const records = recordsValue.map((record, index) => validateRecord(record, index));
  const shown = records.filter((record) => hasEvent(record, "shown"));
  const accepted = shown.filter((record) => hasEvent(record, "accepted"));
  const switched = shown.filter((record) => hasEvent(record, "switch_requested"));
  const played = shown.filter((record) => hasEvent(record, "played"));
  const fallbacks = records.filter((record) => record.fallback_used);
  const latencies = records.map((record) => record.selection_latency_ms)
    .filter(Number.isFinite)
    .sort((left, right) => left - right);
  const costs = records.map((record) => record.model_cost_usd).filter(Number.isFinite);
  const coverage = records.map((record) => record.candidate_coverage_rate).filter(Number.isFinite);
  return {
    schema_version: "1.0",
    data_scope: "deidentified-aggregate",
    runs: records.length,
    shown_runs: shown.length,
    candidate_coverage_average: average(coverage),
    final_selection_acceptance_rate: ratio(accepted.length, shown.length),
    switch_request_rate: ratio(switched.length, shown.length),
    playback_rate: ratio(played.length, shown.length),
    selection_latency_complete_rate: ratio(latencies.length, records.length),
    selection_latency_median_ms: percentile(latencies, 0.5),
    selection_latency_p95_ms: percentile(latencies, 0.95),
    model_cost_complete_rate: ratio(costs.length, records.length),
    model_cost_total_usd: costs.length ? round(costs.reduce((sum, item) => sum + item, 0)) : null,
    model_cost_average_usd: average(costs),
    fallback_rate: ratio(fallbacks.length, records.length),
    fallback_success_rate: ratio(
      fallbacks.filter((record) => record.fallback_succeeded === true).length,
      fallbacks.length
    ),
    hard_constraint_violation_count: records.reduce(
      (sum, record) => sum + record.hard_constraint_violation_count,
      0
    ),
    average_selected_count: average(records.map((record) => record.selected_count))
  };
}

function validateRecord(value, index) {
  if (!value?.request_id || !Array.isArray(value.outcome_events)) {
    throw new TypeError(`records.${index} 格式无效`);
  }
  for (const field of ["candidate_count", "eligible_count", "selected_count", "hard_constraint_violation_count"]) {
    if (!Number.isInteger(value[field]) || value[field] < 0) {
      throw new TypeError(`records.${index}.${field} 必须是非负整数`);
    }
  }
  for (const field of ["candidate_coverage_rate"]) {
    if (value[field] !== null
      && (!Number.isFinite(value[field]) || value[field] < 0 || value[field] > 1)) {
      throw new TypeError(`records.${index}.${field} 必须是 0～1 或 null`);
    }
  }
  for (const field of ["selection_latency_ms", "model_cost_usd"]) {
    if (value[field] !== null && (!Number.isFinite(value[field]) || value[field] < 0)) {
      throw new TypeError(`records.${index}.${field} 必须是非负数字或 null`);
    }
  }
  if (typeof value.fallback_used !== "boolean"
    || ![true, false, null].includes(value.fallback_succeeded)) {
    throw new TypeError(`records.${index} 回退字段格式无效`);
  }
  const eventIds = new Set();
  for (let eventIndex = 0; eventIndex < value.outcome_events.length; eventIndex += 1) {
    const event = value.outcome_events[eventIndex];
    if (!/^[A-Za-z0-9._-]{1,120}$/.test(event?.event_id ?? "")
      || !JOINT_CURATION_OUTCOME_TYPES.includes(event?.type)
      || !isCanonicalIso(event?.occurred_at)
      || eventIds.has(event.event_id)) {
      throw new TypeError(`records.${index}.outcome_events.${eventIndex} 格式无效`);
    }
    eventIds.add(event.event_id);
  }
  return structuredClone(value);
}

function hasEvent(record, type) {
  return record.outcome_events.some((event) => event.type === type);
}

function average(values) {
  return values.length
    ? round(values.reduce((sum, item) => sum + item, 0) / values.length)
    : null;
}

function ratio(value, total) {
  return total > 0 ? round(value / total) : null;
}

function percentile(values, quantile) {
  if (values.length === 0) return null;
  const index = Math.min(values.length - 1, Math.ceil(values.length * quantile) - 1);
  return values[index];
}

function round(value) {
  return Math.round((Number(value) || 0) * 10_000) / 10_000;
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间必须是有效日期");
  return date.toISOString();
}

function isCanonicalIso(value) {
  if (typeof value !== "string") return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}
