import { checksumValue } from "./state-store.mjs";
import { hostError } from "./errors.mjs";

export const HOST_MAINTENANCE_SCHEMA_VERSION = "host-maintenance-daily.v1";
export const HOST_MAINTENANCE_MAX_ATTEMPTS = 2;

const DEFAULT_QUEUE_DEPTH = 5;
const MIN_QUEUE_DEPTH = 3;
const MAX_QUEUE_DEPTH = 10;
const DEFAULT_QUEUE_TTL_MS = 24 * 60 * 60_000;
const MAX_QUEUE_TTL_MS = 48 * 60 * 60_000;

export class HostMaintenanceStore {
  constructor(dependencies, options = {}) {
    this.stateStore = dependencies.stateStore;
    this.behaviorStore = dependencies.behaviorStore;
    this.profileStore = dependencies.profileStore;
    this.sceneStore = dependencies.sceneStore;
    this.contentStore = dependencies.contentStore;
    this.queueStore = dependencies.queueStore;
    this.contentCollector = dependencies.contentCollector;
    this.clock = options.clock ?? (() => new Date());
    this.hooks = options.maintenanceHooks ?? {};
  }

  async daily(input = {}) {
    const normalized = normalizeDailyInput(input, this.clock);
    return this.stateStore.withLock(`maintenance_${normalized.run_id}`, async () => {
      const path = jobPath(normalized.run_id);
      let job = (await this.stateStore.readRecord(path, {
        allowMissing: true,
        recover: false
      })).value;
      if (!job) {
        if (normalized.submission) {
          throw hostError("HOST_MAINTENANCE_RUN_NOT_FOUND", "维护运行不存在，不能直接提交 Hermes 输出");
        }
        return this.#start(normalized, path);
      }
      job = validateJob(job);
      if (job.request_hash !== normalized.request_hash) {
        throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一维护运行 ID 对应了不同配置");
      }
      if ((normalized.queue_depth_provided && normalized.queue_depth !== job.queue_depth)
        || (normalized.queue_valid_until_provided
          && normalized.queue_valid_until !== job.queue_valid_until)) {
        throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一维护运行 ID 对应了不同队列配置");
      }
      if (normalized.behavior_import
        && checksumValue(normalized.behavior_import) !== job.behavior_import_hash) {
        throw hostError("HOST_IDEMPOTENCY_CONFLICT", "同一维护运行 ID 对应了不同的行为增量");
      }
      if (["completed", "degraded", "skipped"].includes(job.status)) {
        return publicJob(job, true);
      }
      if (!normalized.submission) {
        if (job.stage === "collecting_content") {
          return this.#refreshContentAndPrepareQueues(job, path);
        }
        if (job.stage === "preparing_queues") {
          return this.#prepareQueues(job, path);
        }
        if (job.stage === "publishing_queue") {
          return this.#publishQueues(job, path);
        }
        return publicJob(job, true);
      }
      if (job.stage === "awaiting_profile") {
        return this.#resolveProfile(job, path, normalized.submission);
      }
      if (job.stage === "awaiting_queue") {
        return this.#resolveQueue(job, path, normalized.submission);
      }
      throw hostError("HOST_MAINTENANCE_SUBMISSION_UNEXPECTED", "当前维护阶段不接受 Hermes 输出");
    });
  }

  async inspect() {
    const names = (await this.stateStore.listRecordNames("jobs/daily"))
      .filter((name) => name.endsWith(".job.json"));
    if (names.length === 0) {
      return {
        configured: false,
        run_count: 0,
        latest_run_id: null,
        latest_status: null,
        latest_stage: null
      };
    }
    const jobs = [];
    for (const name of names) {
      jobs.push(validateJob((await this.stateStore.readRecord(`jobs/daily/${name}`, {
        recover: false
      })).value));
    }
    jobs.sort((left, right) => left.created_at.localeCompare(right.created_at)
      || left.run_id.localeCompare(right.run_id));
    const latest = jobs.at(-1);
    return {
      configured: true,
      run_count: jobs.length,
      latest_run_id: latest.run_id,
      latest_status: latest.status,
      latest_stage: latest.stage,
      latest_finished_at: latest.finished_at ?? null
    };
  }

  async #start(normalized, path) {
    let behaviorResult = null;
    if (normalized.behavior_import) {
      if (normalized.behavior_import.profile_id !== normalized.profile_id) {
        throw hostError("HOST_MAINTENANCE_PROFILE_MISMATCH", "行为增量与维护画像不一致");
      }
      behaviorResult = await this.behaviorStore.importIncrement(normalized.behavior_import);
    }
    const behavior = await this.behaviorStore.inspect();
    const profile = await this.profileStore.inspect();
    const job = baseJob(normalized, behaviorResult);
    if (!profile.configured && !behavior.configured) {
      const skipped = {
        ...job,
        status: "skipped",
        stage: "finished",
        finished_at: toIso(this.clock()),
        result: {
          reason_code: "PROFILE_AND_BEHAVIOR_UNAVAILABLE",
          previous_queue_preserved: true
        }
      };
      await this.stateStore.writeRecord(path, skipped, { preservePrevious: false });
      return publicJob(skipped, false);
    }
    const profileNeedsMaintenance = !profile.configured
      || behavior.version > Number(profile.source_behavior_version ?? 0);
    if (profileNeedsMaintenance) {
      let prepared;
      try {
        prepared = await this.profileStore.prepare({
          request_id: profileRequestId(job),
          profile_id: job.profile_id,
          base_version: profile.version,
          idempotency_key: `maint_profile_prepare_${job.run_hash}`,
          now: job.created_at
        });
      } catch (error) {
        const degraded = degradedJob(job, errorCode(error), "profile_prepare", this.clock);
        await this.stateStore.writeRecord(path, degraded, { preservePrevious: false });
        return publicJob(degraded, false);
      }
      const awaiting = {
        ...job,
        status: "action_required",
        stage: "awaiting_profile",
        next_action: profileAction(prepared, 1, null)
      };
      await this.stateStore.writeRecord(path, awaiting, { preservePrevious: false });
      return publicJob(awaiting, false);
    }
    await this.stateStore.writeRecord(path, {
      ...job,
      status: "in_progress",
      stage: "collecting_content"
    }, { preservePrevious: false });
    return this.#refreshContentAndPrepareQueues(job, path);
  }

  async #resolveProfile(job, path, submission) {
    if (submission.type !== "profile_proposal" || !submission.proposal) {
      throw hostError("HOST_MAINTENANCE_SUBMISSION_INVALID", "当前需要 profile_proposal");
    }
    const attempt = job.profile_attempts + 1;
    try {
      const result = await this.profileStore.resolve({
        request_id: profileRequestId(job),
        idempotency_key: `maint_profile_resolve_${job.run_hash}_${attempt}`,
        proposal: submission.proposal
      });
      job = {
        ...job,
        profile_attempts: attempt,
        profile_result: result,
        status: "in_progress",
        stage: "collecting_content",
        next_action: null
      };
      await this.stateStore.writeRecord(path, job);
      return this.#refreshContentAndPrepareQueues(job, path);
    } catch (error) {
      if (errorCode(error) === "HOST_PROFILE_PROPOSAL_INVALID"
        && attempt < HOST_MAINTENANCE_MAX_ATTEMPTS) {
        const retry = {
          ...job,
          profile_attempts: attempt,
          status: "action_required",
          next_action: profileAction(job.next_action.request, attempt + 1, errorCode(error))
        };
        await this.stateStore.writeRecord(path, retry);
        return publicJob(retry, false);
      }
      const degraded = degradedJob({ ...job, profile_attempts: attempt }, errorCode(error), "profile_resolve", this.clock);
      await this.stateStore.writeRecord(path, degraded);
      return publicJob(degraded, false);
    }
  }

  async #refreshContentAndPrepareQueues(job, path) {
    let contentInput;
    const inputPath = contentInputPath(job.run_id);
    const existing = (await this.stateStore.readRecord(inputPath, {
      allowMissing: true,
      recover: false
    })).value;
    let createdInput = false;
    try {
      if (existing) {
        contentInput = validateContentInput(existing);
      } else {
        const collected = await this.contentCollector.collect({ now: toIso(this.clock()) });
        const currentContent = await this.contentStore.inspect();
        contentInput = {
          schema_version: "host-maintenance-content-input.v1",
          base_version: currentContent.version,
          idempotency_key: `maint_content_${job.run_hash}`,
          pool_id: `${collected.pool_id}_${job.run_hash.slice(0, 8)}`,
          source_kind: collected.source_kind,
          generated_at: collected.generated_at,
          items: collected.items,
          diagnostics: sanitizeCollectionDiagnostics(collected.diagnostics)
        };
        await this.stateStore.writeImmutableRecord(inputPath, contentInput);
        createdInput = true;
      }
    } catch (error) {
      const degraded = degradedJob(job, errorCode(error), "content_collection", this.clock);
      await this.stateStore.writeRecord(path, degraded);
      return publicJob(degraded, false);
    }
    if (createdInput) await this.hooks.afterContentInput?.({ run_id: job.run_id });
    try {
      const contentResult = await this.contentStore.refresh({
        base_version: contentInput.base_version,
        idempotency_key: contentInput.idempotency_key,
        pool_id: contentInput.pool_id,
        source_kind: contentInput.source_kind,
        generated_at: contentInput.generated_at,
        items: contentInput.items
      });
      job = {
        ...job,
        content_result: contentResult,
        content_diagnostics: contentInput.diagnostics,
        status: "in_progress",
        stage: "preparing_queues",
        queue_prepared_at: job.queue_prepared_at ?? toIso(this.clock())
      };
      await this.stateStore.writeRecord(path, job);
    } catch (error) {
      const degraded = degradedJob(job, errorCode(error), "content_refresh", this.clock);
      await this.stateStore.writeRecord(path, degraded);
      return publicJob(degraded, false);
    }
    await this.hooks.afterContentPublish?.({ run_id: job.run_id });
    return this.#prepareQueues(job, path);
  }

  async #prepareQueues(job, path) {
    try {
      if (Date.parse(job.queue_valid_until) <= Date.parse(job.queue_prepared_at)) {
        throw hostError("HOST_QUEUE_EXPIRY_INVALID", "维护队列在准备前已经过期");
      }
      const scenes = (await this.sceneStore.list()).scenes.filter((item) => item.active);
      const activeQueue = await this.queueStore.inspect();
      const queues = [];
      for (const [index, scene] of scenes.entries()) {
        const requestId = queueRequestId(job, index);
        const prepared = await this.queueStore.prepare({
          request_id: requestId,
          profile_id: job.profile_id,
          scene_id: scene.scene_id,
          idempotency_key: `maint_queue_prepare_${job.run_hash}_${index}`,
          queue_depth: job.queue_depth,
          now: job.queue_prepared_at,
          queue_valid_until: job.queue_valid_until
        });
        queues.push({
          request_id: requestId,
          scene_id: scene.scene_id,
          status: prepared.status === "empty" ? "resolved" : "awaiting_hermes",
          attempts: 0,
          request: prepared.request
        });
      }
      job = {
        ...job,
        queue_base_version: activeQueue.version,
        queues,
        status: "in_progress",
        stage: "preparing_queues"
      };
      const pending = queues.find((item) => item.status === "awaiting_hermes");
      if (pending) {
        const awaiting = {
          ...job,
          status: "action_required",
          stage: "awaiting_queue",
          next_action: queueAction(pending, null)
        };
        await this.stateStore.writeRecord(path, awaiting);
        return publicJob(awaiting, false);
      }
      const publishing = { ...job, stage: "publishing_queue" };
      await this.stateStore.writeRecord(path, publishing);
      return this.#publishQueues(publishing, path);
    } catch (error) {
      const degraded = degradedJob(job, errorCode(error), "queue_prepare", this.clock);
      await this.stateStore.writeRecord(path, degraded);
      return publicJob(degraded, false);
    }
  }

  async #resolveQueue(job, path, submission) {
    const pending = job.queues.find((item) => item.status === "awaiting_hermes");
    if (submission.type !== "queue_selection"
      || submission.request_id !== pending?.request_id
      || !submission.queue_selection) {
      throw hostError("HOST_MAINTENANCE_SUBMISSION_INVALID", "当前需要匹配 request_id 的 queue_selection");
    }
    let result;
    try {
      result = await this.queueStore.resolve({
        request_id: pending.request_id,
        idempotency_key: `maint_queue_resolve_${job.run_hash}_${job.queues.indexOf(pending)}_${pending.attempts + 1}`,
        queue_selection: submission.queue_selection
      });
    } catch (error) {
      const degraded = degradedJob(job, errorCode(error), "queue_resolve", this.clock);
      await this.stateStore.writeRecord(path, degraded);
      return publicJob(degraded, false);
    }
    const queues = job.queues.map((item) => item.request_id === pending.request_id
      ? {
        ...item,
        attempts: result.attempt,
        status: result.status === "resolved" ? "resolved" : item.status
      }
      : item);
    if (result.status === "retry_required") {
      const current = queues.find((item) => item.request_id === pending.request_id);
      const retry = {
        ...job,
        queues,
        status: "action_required",
        next_action: queueAction(current, result.validation_errors)
      };
      await this.stateStore.writeRecord(path, retry);
      return publicJob(retry, false);
    }
    if (result.status !== "resolved") {
      const degraded = degradedJob({ ...job, queues }, "HOST_QUEUE_SELECTION_REJECTED", "queue_resolve", this.clock);
      await this.stateStore.writeRecord(path, degraded);
      return publicJob(degraded, false);
    }
    const next = queues.find((item) => item.status === "awaiting_hermes");
    job = { ...job, queues, next_action: null, status: "in_progress" };
    if (next) {
      const awaiting = {
        ...job,
        status: "action_required",
        stage: "awaiting_queue",
        next_action: queueAction(next, null)
      };
      await this.stateStore.writeRecord(path, awaiting);
      return publicJob(awaiting, false);
    }
    const publishing = { ...job, stage: "publishing_queue" };
    await this.stateStore.writeRecord(path, publishing);
    return this.#publishQueues(publishing, path);
  }

  async #publishQueues(job, path) {
    let result;
    try {
      result = await this.queueStore.publish({
        generation_id: `gen_daily_${job.run_hash}`,
        profile_id: job.profile_id,
        base_version: job.queue_base_version,
        idempotency_key: `maint_queue_publish_${job.run_hash}`,
        selection_request_ids: job.queues.map((item) => item.request_id),
        valid_until: job.queue_valid_until,
        now: toIso(this.clock())
      });
    } catch (error) {
      const degraded = degradedJob(job, errorCode(error), "queue_publish", this.clock);
      await this.stateStore.writeRecord(path, degraded);
      return publicJob(degraded, false);
    }
    await this.hooks.afterQueuePublish?.({ run_id: job.run_id, generation_id: result.generation_id });
    const completed = {
      ...job,
      status: "completed",
      stage: "finished",
      next_action: null,
      finished_at: toIso(this.clock()),
      result: {
        reason_code: "DAILY_COMPLETED",
        previous_queue_preserved: false,
        generation: result
      }
    };
    await this.stateStore.writeRecord(path, completed);
    return publicJob(completed, false);
  }
}

function normalizeDailyInput(input, clock) {
  const runId = safeIdentifier(input.run_id, "HOST_MAINTENANCE_RUN_ID_INVALID", "维护运行 ID 格式无效");
  const profileId = safeIdentifier(input.profile_id, "HOST_PROFILE_ID_INVALID", "画像 ID 格式无效");
  const idempotencyKey = safeIdentifier(
    input.idempotency_key,
    "HOST_IDEMPOTENCY_KEY_INVALID",
    "维护幂等键格式无效"
  );
  const queueDepth = input.queue_depth === undefined ? DEFAULT_QUEUE_DEPTH : Number(input.queue_depth);
  if (!Number.isInteger(queueDepth) || queueDepth < MIN_QUEUE_DEPTH || queueDepth > MAX_QUEUE_DEPTH) {
    throw hostError("HOST_QUEUE_DEPTH_INVALID", "queue_depth 必须是 3～10 的整数");
  }
  const createdAt = toIso(input.now ?? clock());
  const queueValidUntil = toIso(
    input.queue_valid_until ?? new Date(Date.parse(createdAt) + DEFAULT_QUEUE_TTL_MS)
  );
  const ttl = Date.parse(queueValidUntil) - Date.parse(createdAt);
  if (ttl <= 0 || ttl > MAX_QUEUE_TTL_MS) {
    throw hostError("HOST_QUEUE_EXPIRY_INVALID", "维护队列有效期必须晚于创建时间且不超过 48 小时");
  }
  const requestConfig = {
    run_id: runId,
    profile_id: profileId,
    idempotency_key: idempotencyKey
  };
  return {
    ...requestConfig,
    created_at: createdAt,
    request_hash: checksumValue(requestConfig),
    queue_depth: queueDepth,
    queue_valid_until: queueValidUntil,
    queue_depth_provided: input.queue_depth !== undefined,
    queue_valid_until_provided: input.queue_valid_until !== undefined,
    behavior_import: input.behavior_import ?? null,
    submission: input.submission ?? null
  };
}

function baseJob(normalized, behaviorResult) {
  const runHash = checksumValue({
    run_id: normalized.run_id,
    profile_id: normalized.profile_id,
    idempotency_key: normalized.idempotency_key
  }).slice(0, 24);
  return {
    schema_version: HOST_MAINTENANCE_SCHEMA_VERSION,
    run_id: normalized.run_id,
    run_hash: runHash,
    profile_id: normalized.profile_id,
    idempotency_key: normalized.idempotency_key,
    request_hash: normalized.request_hash,
    behavior_import_hash: normalized.behavior_import ? checksumValue(normalized.behavior_import) : null,
    queue_depth: normalized.queue_depth,
    queue_valid_until: normalized.queue_valid_until,
    created_at: normalized.created_at,
    status: "in_progress",
    stage: "starting",
    profile_attempts: 0,
    behavior_result: behaviorResult,
    profile_result: null,
    content_result: null,
    content_diagnostics: null,
    queue_prepared_at: null,
    queue_base_version: null,
    queues: [],
    next_action: null,
    result: null
  };
}

function profileAction(request, attempt, previousError) {
  const cleanRequest = structuredClone(request);
  delete cleanRequest.replayed;
  return {
    type: "hermes_generation",
    role: "profile_curator",
    submission_type: "profile_proposal",
    request_id: request.request_id,
    attempt,
    attempts_remaining: HOST_MAINTENANCE_MAX_ATTEMPTS - attempt,
    ...(previousError ? { previous_error_code: previousError } : {}),
    request: cleanRequest
  };
}

function queueAction(queue, validationErrors) {
  return {
    type: "hermes_generation",
    role: "final_curator",
    submission_type: "queue_selection",
    request_id: queue.request_id,
    attempt: queue.attempts + 1,
    attempts_remaining: HOST_MAINTENANCE_MAX_ATTEMPTS - queue.attempts - 1,
    ...(validationErrors ? { validation_errors: structuredClone(validationErrors) } : {}),
    request: structuredClone(queue.request)
  };
}

function degradedJob(job, errorCodeValue, failedStage, clock) {
  return {
    ...job,
    status: "degraded",
    stage: "finished",
    next_action: null,
    finished_at: toIso(clock()),
    result: {
      reason_code: "DAILY_DEGRADED",
      failed_stage: failedStage,
      error_code: errorCodeValue,
      previous_queue_preserved: true
    }
  };
}

function publicJob(job, replayed) {
  return {
    schema_version: "host-maintenance-result.v1",
    run_id: job.run_id,
    profile_id: job.profile_id,
    status: job.status,
    stage: job.stage,
    created_at: job.created_at,
    finished_at: job.finished_at ?? null,
    profile_attempts: job.profile_attempts,
    queue_scene_count: job.queues.length,
    queue_resolved_count: job.queues.filter((item) => item.status === "resolved").length,
    behavior_result: job.behavior_result ? structuredClone(job.behavior_result) : null,
    profile_result: job.profile_result ? structuredClone(job.profile_result) : null,
    content_result: job.content_result ? structuredClone(job.content_result) : null,
    content_diagnostics: job.content_diagnostics ? structuredClone(job.content_diagnostics) : null,
    next_action: job.next_action ? structuredClone(job.next_action) : null,
    result: job.result ? structuredClone(job.result) : null,
    replayed
  };
}

function validateJob(value) {
  if (value?.schema_version !== HOST_MAINTENANCE_SCHEMA_VERSION
    || typeof value.run_id !== "string"
    || typeof value.request_hash !== "string"
    || !["in_progress", "action_required", "completed", "degraded", "skipped"].includes(value.status)
    || !Array.isArray(value.queues)) {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "维护运行状态 Schema 不兼容");
  }
  return value;
}

function validateContentInput(value) {
  if (value?.schema_version !== "host-maintenance-content-input.v1"
    || !Number.isInteger(value.base_version)
    || !Array.isArray(value.items)) {
    throw hostError("HOST_STATE_SCHEMA_MISMATCH", "维护内容输入 Schema 不兼容");
  }
  return value;
}

function jobPath(runId) {
  return `jobs/daily/${runId}.job.json`;
}

function contentInputPath(runId) {
  return `jobs/daily/${runId}.content.json`;
}

function profileRequestId(job) {
  return `maint_${job.run_hash}_profile`;
}

function queueRequestId(job, index) {
  return `maint_${job.run_hash}_queue_${String(index + 1).padStart(2, "0")}`;
}

function errorCode(error) {
  return /^[A-Z][A-Z0-9_]{1,100}$/.test(String(error?.code ?? ""))
    ? error.code
    : "HOST_INTERNAL_ERROR";
}

function sanitizeCollectionDiagnostics(value) {
  const source = value && typeof value === "object" ? value : {};
  const output = {};
  for (const field of ["raw_count", "published_count", "rejected_count", "source_failure_count"]) {
    if (Number.isInteger(source[field]) && source[field] >= 0) output[field] = source[field];
  }
  output.partial = source.partial === true;
  output.failures = Array.isArray(source.failures)
    ? source.failures.slice(0, 50).map((item) => ({
      source: /^[a-z0-9_-]{1,80}$/i.test(String(item?.source ?? ""))
        ? String(item.source)
        : "unknown",
      code: /^[A-Z0-9_]{1,80}$/.test(String(item?.code ?? ""))
        ? String(item.code)
        : "COLLECTION_FAILED"
    }))
    : [];
  return output;
}

function safeIdentifier(value, code, message) {
  const text = String(value ?? "").trim();
  if (!/^[0-9A-Za-z._-]{1,120}$/.test(text)) throw hostError(code, message);
  return text;
}

function toIso(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw hostError("HOST_TIME_INVALID", "时间格式无效");
  return date.toISOString();
}
