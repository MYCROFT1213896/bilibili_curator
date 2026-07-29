import { randomInt } from "node:crypto";

export const FEEDBACK_ACTIONS = new Set([
  "opened", "played", "confirmed", "unknown",
  "like", "dislike", "skip", "not_fit_scene", "later",
  "dislike_topic", "already_heard", "too_long", "too_short",
  "visual_dependent"
]);

export async function recordSelectionEvent(ledger, input, options = {}) {
  const request = await ledger.readRequest(input.request_id);
  const events = await ledger.readEvents(input.request_id);
  const candidate = request.path_b?.top_10?.find((item) => item.video_id === input.video_id);
  const reasonText = typeof input.reason === "string" ? input.reason.trim() : "";
  const reasonValid = reasonText.length > 0 && reasonText.length <= 280;
  const latencyMs = finiteNonNegativeOrNull(input.latency_ms);
  const latencyValid = latencyMs !== null;
  const valid = Boolean(candidate && reasonValid && latencyValid && !input.failure_type);
  const occurredAt = toIso(input.occurred_at ?? options.now ?? new Date());
  const baseEvent = {
    schema_version: "1.0",
    event_id: input.event_id,
    type: "selection",
    occurred_at: occurredAt,
    valid,
    video_id: candidate?.video_id ?? input.video_id ?? null,
    reason: reasonValid ? reasonText : null,
    latency_ms: latencyMs,
    failure_type: valid
      ? null
      : input.failure_type ?? (!candidate
        ? "candidate_outside_top10"
        : (!reasonText ? "missing_reason" : (reasonText.length > 280 ? "invalid_output" : "missing_latency"))),
    fallback_video_id: valid ? null : request.path_a?.baseline_top_1?.video_id ?? null
  };
  const existingEvent = events.find((item) => item.event_id === input.event_id);
  if (existingEvent) {
    if (existingEvent.type !== "selection"
      || existingEvent.video_id !== baseEvent.video_id
      || existingEvent.reason !== baseEvent.reason
      || existingEvent.valid !== baseEvent.valid
      || existingEvent.latency_ms !== baseEvent.latency_ms
      || existingEvent.failure_type !== baseEvent.failure_type
      || (input.occurred_at && existingEvent.occurred_at !== baseEvent.occurred_at)) {
      throw new Error(`event_id 已存在但内容不同：${input.event_id}`);
    }
    return existingEvent.valid === false
      ? { ok: false, status: "duplicate", error: existingEvent.failure_type, fallback: request.path_a?.baseline_top_1 ?? null }
      : {
          ok: true,
          status: "duplicate",
          selected: candidate,
          presentation: presentationFromStored(request, existingEvent, candidate),
          fallback: request.path_a?.baseline_top_1 ?? null
        };
  }

  if (!valid) {
    const append = await ledger.appendEvent(input.request_id, baseEvent, { request, events });
    return {
      ok: false,
      status: append.status,
      error: baseEvent.failure_type,
      fallback: request.path_a?.baseline_top_1 ?? null
    };
  }

  const baseline = request.path_a?.baseline_top_1 ?? null;
  const presentation = buildPresentation(request, baseline, candidate, options.randomIndex);
  const event = {
    ...baseEvent,
    baseline_video_id: baseline?.video_id ?? null,
    same_as_baseline: baseline?.video_id === candidate.video_id,
    presentation_mode: presentation.mode,
    blind_mapping: presentation.mapping
  };
  const append = await ledger.appendEvent(input.request_id, event, { request, events });
  return {
    ok: true,
    status: append.status,
    selected: candidate,
    presentation: presentation.public,
    fallback: baseline
  };
}

export async function buildDeliveryEvent(ledger, input, options = {}) {
  const request = await ledger.readRequest(input.request_id);
  const events = await ledger.readEvents(input.request_id);
  const existingEvent = events.find((item) => item.event_id === input.event_id);
  if (existingEvent) {
    assertDeliveryRetry(existingEvent, input);
    return {
      ok: true,
      status: "duplicate",
      event: existingEvent,
      video: existingEvent.video_id ? request.candidate_video_index?.[existingEvent.video_id] ?? null : null
    };
  }
  const selection = [...events].reverse().find((item) => item.type === "selection");
  if (!selection) throw new Error("必须先记录 Hermes 终选或失败事件");
  const resolved = selection.valid === false
    ? resolveFallbackDelivery(request, selection, input)
    : resolveDeliveryChoice(request, selection, input);
  const event = {
    schema_version: "1.0",
    event_id: input.event_id,
    type: "delivery",
    occurred_at: toIso(input.occurred_at ?? options.now ?? new Date()),
    status: resolved.videoId ? "shown" : "neither",
    video_id: resolved.videoId,
    blind_choice: resolved.blindChoice,
    chosen_path: resolved.path,
    fallback_for_selection_event_id: resolved.fallbackForSelectionEventId ?? null,
    accepted: false
  };
  ledger.validateEventAppend(request, events, event);
  if (options.beforeAppend) await options.beforeAppend(resolved.videoId ? request.candidate_video_index?.[resolved.videoId] ?? null : null, event);
  const append = await ledger.appendEvent(input.request_id, event, { request, events });
  return {
    ok: true,
    status: append.status,
    event,
    video: resolved.videoId ? request.candidate_video_index?.[resolved.videoId] ?? null : null
  };
}

function resolveFallbackDelivery(request, selection, input) {
  const expected = selection.fallback_video_id ?? request.path_a?.baseline_top_1?.video_id ?? null;
  if (!expected) throw new Error("Hermes 终选失败且没有可用的 Path A 回退");
  if (input.blind_choice) throw new Error("回退展示不能使用 blind_choice");
  if (input.video_id !== expected) throw new Error("回退展示必须使用本次请求的 Path A baseline");
  return {
    videoId: expected,
    blindChoice: null,
    path: "A",
    fallbackForSelectionEventId: selection.event_id
  };
}

export async function buildFeedbackEvent(ledger, input, options = {}) {
  if (!FEEDBACK_ACTIONS.has(input.action)) throw new Error(`不支持的反馈动作：${input.action}`);
  const request = await ledger.readRequest(input.request_id);
  const events = await ledger.readEvents(input.request_id);
  const existingEvent = events.find((item) => item.event_id === input.event_id);
  if (existingEvent) {
    assertFeedbackRetry(existingEvent, input);
    return {
      ok: true,
      status: "duplicate",
      event: existingEvent,
      video: existingEvent.video_id ? request.candidate_video_index?.[existingEvent.video_id] ?? null : null,
      stateAction: ["opened", "confirmed", "unknown"].includes(existingEvent.action) ? null : existingEvent.action
    };
  }
  const delivery = [...events].reverse().find((item) => item.type === "delivery");
  if (!delivery?.video_id) throw new Error("没有真正展示的视频，不能记录该反馈");
  if (input.video_id && input.video_id !== delivery.video_id) throw new Error("反馈视频与实际展示视频不一致");
  const occurredAt = toIso(input.occurred_at ?? options.now ?? new Date());
  if (input.action === "unknown") {
    const elapsed = new Date(occurredAt).getTime() - new Date(delivery.occurred_at).getTime();
    if (elapsed < 24 * 60 * 60 * 1000) throw new Error("展示未满 24 小时，不能推断 unknown");
    if (events.some((item) => item.type === "feedback" && ["opened", "played", "confirmed"].includes(item.action))) {
      throw new Error("已有明确 accepted 行为，不能改记 unknown");
    }
  }
  const accepted = ["opened", "played", "confirmed"].includes(input.action);
  const event = {
    schema_version: "1.0",
    event_id: input.event_id,
    type: "feedback",
    occurred_at: occurredAt,
    video_id: delivery.video_id,
    action: input.action,
    accepted,
    preference_signal: [
      "like", "dislike", "skip", "not_fit_scene", "later",
      "dislike_topic", "already_heard", "too_long", "too_short",
      "visual_dependent"
    ].includes(input.action)
  };
  const video = request.candidate_video_index?.[delivery.video_id] ?? null;
  ledger.validateEventAppend(request, events, event);
  if (options.beforeAppend) await options.beforeAppend(video, event);
  const append = await ledger.appendEvent(input.request_id, event, { request, events });
  return {
    ok: true,
    status: append.status,
    event,
    video,
    stateAction: ["opened", "confirmed", "unknown"].includes(input.action) ? null : input.action
  };
}

function buildPresentation(request, baseline, selected, randomIndexOverride) {
  if (request.experiment_mode === "technical-shadow") {
    return { mode: "hidden-shadow", mapping: null, public: { mode: "hidden-shadow", display: baseline ? neutralVideo(baseline) : null } };
  }
  if (!baseline || baseline.video_id === selected.video_id) {
    return { mode: "single", mapping: null, public: { mode: "single", display: neutralVideo(selected) } };
  }
  if (request.experiment_mode !== "blind-choice") {
    return { mode: "single", mapping: null, public: { mode: "single", display: neutralVideo(selected) } };
  }
  const randomIndexValue = randomIndexOverride === undefined ? randomInt(2) : Number(randomIndexOverride);
  const first = randomIndexValue === 0 ? baseline : selected;
  const second = randomIndexValue === 0 ? selected : baseline;
  const mapping = { "甲": first.video_id, "乙": second.video_id };
  return {
    mode: "blind-choice",
    mapping,
    public: {
      mode: "blind-choice",
      template: "下面两个都符合当前场景，你更想看哪一个？也可以回答‘都不想看’。",
      options: [
        { label: "甲", ...neutralVideo(first) },
        { label: "乙", ...neutralVideo(second) }
      ]
    }
  };
}

function resolveDeliveryChoice(request, selection, input) {
  if (selection.presentation_mode === "blind-choice") {
    if (input.blind_choice === "neither") return { videoId: null, blindChoice: "neither", path: "neither" };
    if (!["甲", "乙"].includes(input.blind_choice)) throw new Error("匿名双选必须提供 blind_choice：甲、乙或 neither");
    const videoId = selection.blind_mapping?.[input.blind_choice];
    if (!videoId) throw new Error("匿名映射不存在或已损坏");
    if (input.video_id && input.video_id !== videoId) throw new Error("video_id 与 blind_choice 映射冲突");
    return {
      videoId,
      blindChoice: input.blind_choice,
      path: videoId === selection.baseline_video_id ? "A" : "B"
    };
  }

  const expected = selection.presentation_mode === "hidden-shadow"
    ? selection.baseline_video_id
    : selection.video_id;
  if (!expected) throw new Error("没有可展示的视频");
  if (input.video_id !== expected) throw new Error("展示视频不符合当前实验模式");
  return { videoId: expected, blindChoice: null, path: selection.same_as_baseline ? "same" : (selection.presentation_mode === "hidden-shadow" ? "A" : "B") };
}

function neutralVideo(candidate) {
  return {
    video_id: candidate.video_id,
    title: candidate.title,
    up_name: candidate.up_name,
    url: candidate.url,
    duration_seconds: candidate.duration_seconds
  };
}

function presentationFromStored(request, event, selected) {
  const baseline = request.path_a?.baseline_top_1 ?? null;
  if (event.presentation_mode === "hidden-shadow") return { mode: "hidden-shadow", display: baseline ? neutralVideo(baseline) : null };
  if (event.presentation_mode === "single") return { mode: "single", display: neutralVideo(selected) };
  const byId = Object.fromEntries([baseline, selected].filter(Boolean).map((item) => [item.video_id, item]));
  return {
    mode: "blind-choice",
    template: "下面两个都符合当前场景，你更想看哪一个？也可以回答‘都不想看’。",
    options: ["甲", "乙"].map((label) => ({ label, ...neutralVideo(byId[event.blind_mapping[label]]) }))
  };
}

function finiteNonNegativeOrNull(value) {
  const number = Number(value);
  return value !== null && value !== undefined && value !== "" && Number.isFinite(number) && number >= 0
    ? number
    : null;
}

function assertDeliveryRetry(existing, input) {
  if (existing.type !== "delivery"
    || (input.video_id !== undefined && input.video_id !== existing.video_id)
    || (input.blind_choice !== undefined && input.blind_choice !== existing.blind_choice)
    || (input.occurred_at && toIso(input.occurred_at) !== existing.occurred_at)) {
    throw new Error(`event_id 已存在但内容不同：${input.event_id}`);
  }
}

function assertFeedbackRetry(existing, input) {
  if (existing.type !== "feedback"
    || input.action !== existing.action
    || (input.video_id !== undefined && input.video_id !== existing.video_id)
    || (input.occurred_at && toIso(input.occurred_at) !== existing.occurred_at)) {
    throw new Error(`event_id 已存在但内容不同：${input.event_id}`);
  }
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间必须是有效日期");
  return date.toISOString();
}
