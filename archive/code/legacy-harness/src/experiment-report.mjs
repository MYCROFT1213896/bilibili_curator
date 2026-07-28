import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const REQUIRED_SCENE_IDS = Object.freeze([
  "scene_commute",
  "scene_sleep",
  "scene_focus",
  "scene_radio_talk"
]);

export async function generateExperimentReport(ledger, options = {}) {
  const requestIds = await ledger.listRequestIds();
  const rows = [];
  for (const requestId of requestIds) {
    const [request, events] = await Promise.all([ledger.readRequest(requestId), ledger.readEvents(requestId)]);
    rows.push({ request, events });
  }

  const experimentRows = rows.filter(({ request }) => ["technical-shadow", "blind-choice"].includes(request.experiment_mode));
  const productionRows = rows.filter(({ request }) => request.experiment_mode === "production");
  const selectionAttempts = experimentRows.flatMap(({ request, events }) => events
    .filter((event) => event.type === "selection")
    .map((event) => ({ request, event })));
  const validSelections = selectionAttempts.filter(({ event }) => event.valid !== false);
  const invalidSelections = selectionAttempts.filter(({ event }) => event.valid === false);
  const technicalRows = rows.filter(({ request }) => request.experiment_mode === "technical-shadow");
  const blindRows = rows.filter(({ request }) => request.experiment_mode === "blind-choice");
  const deliveredBlindRows = blindRows.filter(({ events }) => {
    const delivery = events.find((event) => event.type === "delivery");
    if (!delivery || delivery.fallback_for_selection_event_id) return false;
    return events.some((event) =>
      event.type === "selection"
      && event.valid !== false
      && new Date(event.occurred_at).getTime() <= new Date(delivery.occurred_at).getTime()
    );
  });
  const divergenceRows = deliveredBlindRows.filter(({ events }) => {
    const selection = events.find((event) => event.type === "selection" && event.valid !== false);
    return selection && !selection.same_as_baseline;
  });
  const outcomes = { A: 0, B: 0, neither: 0 };
  for (const { events } of divergenceRows) {
    const delivery = events.find((event) => event.type === "delivery");
    if (delivery?.chosen_path in outcomes) outcomes[delivery.chosen_path] += 1;
  }
  const decisive = outcomes.A + outcomes.B;
  const baselineCoverageCount = blindRows.filter(({ request }) => request.baseline_in_path_b_top10).length;
  const latencyValues = selectionAttempts.map(({ event }) => event.latency_ms).filter(Number.isFinite).sort((a, b) => a - b);
  const outsideAttempts = selectionAttempts.filter(({ request, event }) =>
    event.failure_type === "candidate_outside_top10"
    || (event.video_id && !request.path_b?.top_10?.some((candidate) => candidate.video_id === event.video_id))
  );
  const interceptedOutsideAttempts = outsideAttempts.filter(({ event }) => event.valid === false);
  const failureAttempts = invalidSelections;
  const successfulFallbacks = failureAttempts.filter(({ request, event }) => {
    const row = rows.find((item) => item.request.request_id === request.request_id);
    return row?.events.some((candidate) =>
      candidate.type === "delivery"
      && candidate.fallback_for_selection_event_id === event.event_id
      && candidate.video_id === event.fallback_video_id
      && candidate.status === "shown"
    );
  });
  const hardConstraintViolations = validSelections.filter(({ request, event }) =>
    !request.path_b?.top_10?.some((candidate) => candidate.video_id === event.video_id)
  ).length;
  const scenarioCounts = Object.fromEntries(REQUIRED_SCENE_IDS
    .map((sceneId) => [sceneId, deliveredBlindRows.filter(({ request }) => request.scene.scene_id === sceneId).length]));
  const divergenceRate = ratio(divergenceRows.length, deliveredBlindRows.length);
  const generatedAtMs = new Date(options.now ?? new Date()).getTime();
  const oldestBlindAt = blindRows.length
    ? Math.min(...blindRows.map(({ request }) => new Date(request.created_at).getTime()).filter(Number.isFinite))
    : null;
  const fourWeekWindowExhausted = oldestBlindAt !== null && generatedAtMs - oldestBlindAt >= 28 * 24 * 60 * 60 * 1000;
  const reliability = {
    hard_constraint_violations: hardConstraintViolations,
    candidate_outside_intercept_rate: ratio(interceptedOutsideAttempts.length, outsideAttempts.length),
    failure_fallback_success_rate: ratio(successfulFallbacks.length, failureAttempts.length),
    hermes_legal_selection_rate: ratio(validSelections.length, selectionAttempts.length),
    selection_latency_complete_rate: ratio(latencyValues.length, selectionAttempts.length),
    selection_latency_median_ms: median(latencyValues),
    thresholds_met: false
  };
  reliability.thresholds_met = hardConstraintViolations === 0
    && outsideAttempts.length > 0
    && reliability.candidate_outside_intercept_rate === 1
    && failureAttempts.length > 0
    && reliability.failure_fallback_success_rate === 1
    && selectionAttempts.length > 0
    && reliability.hermes_legal_selection_rate >= 0.9
    && reliability.selection_latency_complete_rate === 1
    && reliability.selection_latency_median_ms <= 15_000;

  const pauseForLowDivergence = deliveredBlindRows.length >= 20 && divergenceRate < 0.3;
  const completedTechnicalRows = technicalRows.filter(({ events }) =>
    events.some((event) => event.type === "selection" && event.valid !== false)
    && events.some((event) => event.type === "delivery" && event.status === "shown")
  );
  const technicalSceneCoverage = new Set(completedTechnicalRows
    .map(({ request }) => request.scene?.scene_id)
    .filter(Boolean)).size;
  const evidence = {
    technical_shadow_complete: completedTechnicalRows.length >= 5 && technicalSceneCoverage >= 4,
    blind_rounds_complete: deliveredBlindRows.length >= 20,
    per_scene_minimum_complete: REQUIRED_SCENE_IDS.every((sceneId) => scenarioCounts[sceneId] >= 5),
    divergence_rounds_complete: divergenceRows.length >= 10,
    decisive_rounds_minimum_complete: decisive >= 10,
    fault_injection_complete: failureAttempts.length > 0 && outsideAttempts.length > 0,
    reliability_complete: reliability.thresholds_met,
    complete: false
  };
  evidence.complete = evidence.technical_shadow_complete
    && evidence.blind_rounds_complete
    && evidence.per_scene_minimum_complete
    && evidence.divergence_rounds_complete
    && evidence.decisive_rounds_minimum_complete
    && evidence.fault_injection_complete
    && evidence.reliability_complete;
  return {
    schema_version: "1.0",
    generated_at: new Date(options.now ?? new Date()).toISOString(),
    data_scope: "deidentified-aggregate",
    prepared_requests: rows.length,
    production: {
      prepared_requests: productionRows.length,
      delivered: productionRows.filter(({ events }) => events.some((event) => event.type === "delivery")).length,
      excluded_from_experiment_decision: true
    },
    technical_shadow: {
      completed: completedTechnicalRows.length,
      successful_fallbacks: technicalRows.filter(({ events }) =>
        events.some((event) => event.type === "delivery" && event.fallback_for_selection_event_id)
      ).length,
      required: 5,
      scene_coverage: technicalSceneCoverage,
      required_scene_coverage: 4
    },
    blind_choice: {
      valid_rounds: deliveredBlindRows.length,
      required_rounds: 20,
      maximum_rounds: 40,
      maximum_window_days: 28,
      scenario_counts: scenarioCounts,
      divergence_rounds: divergenceRows.length,
      divergence_rate: divergenceRate,
      outcomes,
      decisive_rounds: decisive,
      path_a_win_rate: ratio(outcomes.A, decisive),
      path_b_win_rate: ratio(outcomes.B, decisive),
      baseline_natural_top10_coverage: ratio(baselineCoverageCount, blindRows.length),
      neither_is_common_failure: true,
      pause_for_low_divergence: pauseForLowDivergence,
      maximum_rounds_reached: deliveredBlindRows.length >= 40,
      four_week_window_exhausted: fourWeekWindowExhausted,
      stop_required: deliveredBlindRows.length >= 40 || fourWeekWindowExhausted
    },
    reliability,
    evidence,
    recommendation: buildRecommendation({ outcomes, decisive, evidence, pauseForLowDivergence }),
    note: "neither 不计入 A/B 胜率；技术影子不计入推荐质量裁决；所有非法输出和超时均进入可靠性分母。"
  };
}

export async function writeAggregateReport(path, report) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  return path;
}

export async function cleanupRawDataAfterDecision(ledger, options) {
  const now = new Date(options.now ?? new Date()).getTime();
  const decisionAt = new Date(options.decisionAt).getTime();
  if (Number.isNaN(decisionAt)) throw new TypeError("cleanup 必须提供有效的 decisionAt");
  const retentionMs = (options.retentionDays ?? 30) * 24 * 60 * 60 * 1000;
  if (now < decisionAt + retentionMs) throw new Error("最终裁决后的 30 天保留期尚未结束");
  const removed = [];
  for (const requestId of await ledger.listRequestIds()) {
    const request = await ledger.readRequest(requestId);
    if (new Date(request.created_at).getTime() > decisionAt) continue;
    await ledger.removeRawRequest(requestId);
    removed.push(requestId);
  }
  return { removed_count: removed.length, raw_requests_removed: true, aggregate_report_retained: true };
}

function buildRecommendation({ outcomes, decisive, evidence, pauseForLowDivergence }) {
  if (pauseForLowDivergence) return "pause-and-owner-review-low-divergence";
  if (!evidence.complete) return "insufficient-evidence";
  if (decisive >= 20) {
    return ratio(outcomes.B, decisive) >= 0.55 ? "suggest-retire-path-a-after-approval" : "keep-path-a";
  }
  if (decisive >= 10) {
    if (ratio(outcomes.B, decisive) >= 0.7) return "suggest-path-a-optional-fallback";
    if (ratio(outcomes.A, decisive) >= 0.7) return "keep-path-a";
    return "continue-until-20-divergences";
  }
  return "insufficient-evidence";
}

function ratio(numerator, denominator) {
  return denominator > 0 ? Math.round((numerator / denominator) * 10_000) / 10_000 : null;
}

function median(values) {
  if (!values.length) return null;
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}
