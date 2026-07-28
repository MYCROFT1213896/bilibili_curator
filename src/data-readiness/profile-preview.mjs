import { chmod, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { validateBehaviorEvidenceBatch } from "./behavior-evidence.mjs";
import { applyFilterLedger } from "./evidence-filter.mjs";

export const PROFILE_PREVIEW_SCHEMA_VERSION = "3.0";
export const PROFILE_PREVIEW_PROMPT_VERSION = "task-014-initial-profile-insight-v8";
export const PROFILE_PREVIEW_FILTERED_PROMPT_VERSION =
  "task-014-phase-e-initial-profile-insight-v10";
export const HERMES_PROFILE_PREVIEW_CONFIRMATION = "SEND_CURATOR_EVIDENCE_TO_HERMES";
export const DELETE_PROFILE_PREVIEW_CONFIRMATION = "DELETE_CURATOR_PROFILE_PREVIEWS";
export const REJECT_PROFILE_PREVIEW_CONFIRMATION = "REJECT_INACCURATE_PROFILE_PREVIEW";
export const REJECT_PROFILE_PREVIEW_QA_CONFIRMATION = "REJECT_PROFILE_PREVIEW_FAILED_QA";
export const NORMALIZE_PROFILE_PREVIEW_CONFIRMATION = "NORMALIZE_QA_REJECTED_PROFILE_PREVIEW";
export const ACCEPT_PROFILE_PREVIEW_CONFIRMATION = "ACCEPT_PROFILE_PREVIEW_FOR_INITIALIZATION";

// 设计原则：代码提取事实、Hermes 做画像判断、产品负责人持续裁决。
const CLAIM_STRENGTHS = Object.freeze(["strong", "moderate", "tentative"]);
const TEMPORAL_SCOPES = Object.freeze(["stable", "recent", "temporary", "unknown"]);
const CLAIM_BASIS = Object.freeze(["observed", "inferred"]);
const CREATOR_AFFINITY = Object.freeze(["watch_only", "recent_attention", "confirmed"]);
const PROFILE_DIMENSIONS = Object.freeze([
  "stable_interests",
  "emerging_interests",
  "content_form_preferences",
  "scene_preferences",
  "exploration_tendencies",
  "creator_observations"
]);
const INTEREST_DIMENSIONS = Object.freeze([
  "stable_interests",
  "emerging_interests",
  "content_form_preferences",
  "exploration_tendencies"
]);
export function buildInitialProfilePreviewRequest(input = {}) {
  const batchErrors = validateBehaviorEvidenceBatch(input.behaviorEvidenceBatch);
  if (batchErrors.length > 0) {
    throw previewError(
      "INVALID_BEHAVIOR_EVIDENCE_BATCH",
      `行为证据包无效：${batchErrors[0].path}/${batchErrors[0].code}`
    );
  }
  const batch = input.behaviorEvidenceBatch;
  const suppliedEvidence = normalizeSuppliedSemanticEvidence(
    input.semanticEvidenceItems,
    batch
  );
  const semanticEvidence = (suppliedEvidence ?? batch.evidence)
    .map(toHermesEvidenceProjection);
  const createdAt = toDate(input.now ?? new Date()).toISOString();
  const validUntil = new Date(toDate(createdAt).getTime() + 30 * 60_000).toISOString();
  const evidenceRef = `behavior_batch:${batch.batch_id}`;
  const sceneOptions = normalizeSceneOptions(input.sceneCards ?? input.allowedSceneIds);
  const preciseTimeAvailable = batch.evidence.some((item) =>
    typeof item?.watched_at === "string"
  );
  const request = {
    schema_version: "3.0",
    request_type: "InitialProfileInsightRequest",
    request_id: clean(input.requestId, 120)
      || `profile_insight_${sha256(
        `${batch.batch_id}|${createdAt}|${input.analysisMode ?? "full"}`
      ).slice(0, 20)}`,
    profile_id: batch.profile_id,
    batch_id: batch.batch_id,
    created_at: createdAt,
    result_valid_until: validUntil,
    prompt_version: input.promptVersion ?? PROFILE_PREVIEW_PROMPT_VERSION,
    evidence_ref: evidenceRef,
    analysis_input: {
      source_window: structuredClone(batch.source_window),
      analysis_timezone: batch.analysis_timezone ?? null,
      precise_time_available: preciseTimeAvailable,
      population_summary: toHermesPopulationSummary(
        input.analysisPopulationSummary ?? batch.summary.population,
        evidenceRef
      ),
      source_population_summary:
        input.analysisMode === "filtered-population-single-pass-v1"
          ? toSourcePopulationSummary(batch.summary.population, evidenceRef)
          : null,
      core_population_summary: input.corePopulationSummary
        ? toHermesPopulationSummary(
            input.corePopulationSummary,
            `${evidenceRef}:core`
          )
        : null,
      semantic_evidence: semanticEvidence,
      semantic_evidence_count: semanticEvidence.length,
      semantic_evidence_total_count: batch.evidence.length,
      semantic_evidence_window: null,
      creator_relationships: structuredClone(batch.creator_relationships ?? []),
      direct_scene_evidence_available: false,
      truncated_note: batch.summary.truncated_note ?? null,
      allowed_scene_ids: sceneOptions.map((item) => item.scene_id),
      scene_options: sceneOptions,
      filter_summary: structuredClone(input.filterSummary ?? null),
      analysis_mode: input.analysisMode ?? "full-population-single-pass-v1"
    },
    instructions: [
      ...(input.analysisMode === "filtered-population-single-pass-v1"
        ? [
            `semantic_evidence 是从全量 ${batch.evidence.length} 条白名单事实中保守去噪后保留的 ${semanticEvidence.length} 条；不确定和疑似短期记录仍然保留，只有字段直接支持的高置信低参与记录被排除。`,
            "population_summary 只统计保留证据，用于画像语义；source_population_summary 只说明原始覆盖与全量时间范围，不得用它把已排除记录重新推成兴趣。",
            "core_population_summary 只统计 keep_core；stable 结论不能只由 keep_uncertain 或 keep_transient 支撑。",
            "紧凑提示中的 filter_code 只会是 K/U/R，分别表示核心保留、证据不足保留、短期保留；它不是用户厌恶，也不能扩展成自动播放、搜索、后台播放或助眠等未观测原因。"
          ]
        : [
            "semantic_evidence 是本地白名单提取后的全量事实，没有代码信号分级、偏好打分或抽样；请直接做跨记录语义分析。"
          ]),
      "每条结论必须带 basis：observed 表示可由证据直接看到；inferred 表示是推断，必须显式承认不确定。",
      "自行综合标题、创作者、精确观看时间、每日数量分布、时长、观看进度、重复出现和关注关系判断；代码不替你定义信号强弱。",
      "六个维度实行唯一主归属：stable/emerging 只回答看什么，content_form 只回答怎么看，exploration 只回答如何发现和扩展，creator 只回答看谁，scene 只回答有直接场景证据时的已知偏好。",
      "同一证据簇只生成一个主结论；证据可辅助另一条不同结论，但不得把同一行为换一种说法跨维重复。",
      "保留结论前先问：它是否会让下一次推荐产生一个与其他结论不同且合理的动作？不能改变推荐、只描述历史、与已有结论同义或主要解释噪声的内容应省略或写入 uncertainty_notes。",
      "输出前必须做一次跨维语义去重自查，尤其检查系列追看、事件驱动观看、长视频和创作者集中是否被重复表述。",
      "stable 表示在当前可观察窗口内可作为持续推荐依据，不表示终身偏好；形成稳定兴趣前必须检查逐条时间戳和总体、分区、创作者的 temporal_distribution。",
      "1–3 天集中播放、单一事件周期和一次性问题解决不能成为 stable；跨月边界不能自动成为 stable。",
      "即使窗口不足三个月，只要在多个实质分离时段、多日、多内容或多创作者中持续复现，且不由单次事件解释，也可以成为 stable；窗口有限应以较保守置信度和 limitation 表达。",
      ...(input.analysisMode === "filtered-population-single-pass-v1"
        ? [
            "过滤动作只表示证据是否进入画像分析及其可观察支持，不解释发生原因；不得从时间连续或低观看进度推断自动播放、搜索、后台播放或助眠。"
          ]
        : [
            "时间连续、主题或创作者高度重复且伴随低观看进度时，可以表述为短期刷屏或疑似自动播放噪声；时间集中本身不能证明自动播放。"
          ]),
      ...(preciseTimeAvailable
        ? [
            `watched_at 是源自 view_at 的秒级 UTC 时间，analysis_timezone=${batch.analysis_timezone}；ISO 末尾 .000Z 不代表额外的毫秒精度。`
          ]
        : [
            "当前批次只有 watched_date，没有精确时间；必须在 limitations 中写 precise_time_unavailable，不能声称识别同夜连续播放或自动播放。"
          ]),
      "创作者反复出现不等于钟爱；关注只证明关注了创作者；点赞和收藏不作为偏好权重。",
      input.analysisMode === "filtered-population-single-pass-v1"
        ? "不得把过滤动作改写成用户厌恶或任何未观测的消费原因；keep_uncertain 与 keep_transient 只能保守使用，不能单独支撑稳定结论。"
        : "疑似自动播放、短期刷屏或被动信息流消费不得进入任何推荐承载维度；如需审计只写入 uncertainty_notes，并明确“疑似，不能据此推荐该创作者或主题”。",
      "未关注创作者的一次 1–3 天集中系列播放不能仅凭观看量进入 creator_observations；仅因单一系列、单一事件或疑似噪声而集中出现的创作者也应省略。",
      "creator_relationships 中的 followed 是独立的主动关系；缺少时间时 recency_band=unknown，不能写成近期关注。",
      "creator_observations 的 creator_name 必须逐字来自 fact sheet 的 creator_statistics 或 creator_relationships；不得虚构创作者。",
      "当前请求明确没有观看发生场景、用户设置或场景反馈等直接证据，因此 scene_preferences 必须返回空数组；内容可能适合某场景不等于用户在该场景偏好它。",
      "stable_interests 只能容纳 temporal_scope=stable 的结论；近期项目或工具性关注必须放入 emerging_interests，并标 recent/temporary/unknown。",
      "在现有维度内用语义解释区分系列/剧集追看、一次性问题解决需求和长期兴趣；不要把追更系列误写成创作者亲和，也不要把一次性需求写成稳定兴趣。",
      "每条结论的 supporting_refs 必须使用 output_contract 定义的结构化引用对象；优先按创作者名、分类名或关注创作者名引用聚合事实，只有聚合事实不足以支撑时才补充至多 1 个 evidence 下标；不要复制哈希 ID，不要写自由文本。",
      "不得推断政治、健康、宗教、性取向、财务等敏感属性；不得输出 ProfilePatch 或修改正式画像。",
      "overall_summary 是供终选直接使用的推荐指南，依次回答：优先推荐、近期可试、不要据此推荐、数据边界；只写推荐动作，不罗列完整行为报告。",
      "overall_summary 建议控制在 500 字以内；宁可少列正向偏好，也要完整保留“不要据此推荐”和“数据边界”。"
    ],
    output_contract: buildOutputContract(sceneOptions)
  };
  return { profile: null, request };
}

export function buildFilteredProfilePreviewRequest(input = {}) {
  const filtered = applyFilterLedger(input.behaviorEvidenceBatch, input.filterLedger);
  return {
    ...buildInitialProfilePreviewRequest({
      ...input,
      semanticEvidenceItems: filtered.retained_evidence,
      analysisPopulationSummary: filtered.analysis_population_summary,
      corePopulationSummary: filtered.core_population_summary,
      filterSummary: filtered.filter_summary,
      analysisMode: "filtered-population-single-pass-v1",
      promptVersion: PROFILE_PREVIEW_FILTERED_PROMPT_VERSION,
      requestId: input.requestId
        ?? `profile_insight_filtered_${sha256([
          input.behaviorEvidenceBatch.batch_id,
          input.filterLedger.ledger_id,
          input.now ?? ""
        ].join("|")).slice(0, 20)}`
    }),
    filtered
  };
}

export function buildHermesProfilePreviewPrompt(request) {
  const promptRequest = buildCompactHermesPromptRequest(request);
  const isFiltered =
    request?.analysis_input?.analysis_mode === "filtered-population-single-pass-v1";
  return [
    "执行一次 B站个人内容策展多维初始画像分析。",
    `预览提示版本：${request?.prompt_version ?? PROFILE_PREVIEW_PROMPT_VERSION}。`,
    "不得调用任何工具，不得读写文件，不得访问网络，不得索取更多用户数据。",
    isFiltered
      ? "只依据下方请求里的保留证据、保留证据聚合、核心证据聚合、源覆盖摘要、关注关系和 scene_options；源覆盖摘要不得作为兴趣依据。"
      : "只依据下方请求里的总体事实、全量白名单证据、关注关系和 scene_options。",
    "为降低传输与解析开销，fact sheet 使用 columns + rows 表格；每个 row 按同表 columns 对齐。creator/category/relationship 引用逐字复制对应名称，只有 evidence 使用 semantic_evidence.rows 的零基行号。",
    isFiltered
      ? "紧凑投影保留全部未被高置信排除的原始证据。population_summary 是保留证据口径；core_population_summary 是核心证据口径；source_population_summary 只证明全量覆盖和时间边界。"
      : "紧凑投影保留全部证据行；分区/创作者逐日分布不重复传输，因为每条证据的时间、分区和创作者已足以还原，聚合表仍直接给出总量、占比和活跃日数。",
    "semantic_evidence 的 watched_at_or_date 使用紧凑 YYYYMMDDThhmmZ 格式（如 20260708T0418Z）；仅日期无时刻时回退为 YYYYMMDD。Z 表示 UTC，analysis_timezone 用于本地日期聚合。",
    "请求投影省略了 evidence_id、fact_ref 和 relationship_id 等不透明哈希；本地代码会按结构化引用确定性校验并回填，不得自行编造。",
    "严格返回一个符合 output_contract 的语义草案 JSON；不要 Markdown、代码围栏、解释前缀或后缀。",
    "不要输出 profile_id、时间、coverage、generated_by 或其他 bookkeeping；这些字段由本地代码确定性封装。",
    '顶层只能是 {"limitations":[],"dimensions":{"stable_interests":[],"emerging_interests":[],"content_form_preferences":[],"scene_preferences":[],"exploration_tendencies":[],"creator_observations":[]},"overall_summary":"","uncertainty_notes":[]}；六个维度绝不能移到顶层。',
    "先根据标题和 fact sheet 做跨记录语义归纳，不要把分区名称机械改写成兴趣。",
    "先按唯一主归属分维度：stable/emerging=看什么，content_form=怎么看，exploration=如何发现和扩展，creator=看谁，scene=直接场景证据下的已知偏好。",
    "同一证据簇只生成一个主结论；输出前逐项做跨维语义去重，并检查每条结论是否会产生独立、合理的推荐动作。",
    "stable 只表示在当前可观察窗口内可持续用于推荐，不表示终身偏好；窗口不足三个月不自动排除 stable，但必须有多个实质分离时段、多日、多内容或多创作者的复现。",
    "1–3 天集中播放、单一事件周期、一次性问题解决和仅跨相邻月边界不能成为 stable。",
    isFiltered
      ? "不得把 filter_code 改写成用户厌恶或自动播放、搜索、后台播放、助眠等未观测原因；U 与 R 不能单独支撑 stable。"
      : "疑似自动播放、短期刷屏和被动信息流消费不得进入六个推荐承载维度；只可写入 uncertainty_notes，并明确不能据此推荐创作者或主题。",
    "当前请求 direct_scene_evidence_available=false，因此 scene_preferences 必须严格返回 []；不能把内容适配判断伪装成用户场景偏好。",
    "不得在 overall_summary 或任何维度猜测用户的职业、身份或生活状态；即使标题看起来与某职业相关，也只能描述观看行为。",
    "每条结论都要标 basis（observed/inferred）；动机性解释只能是 inferred 并承认不确定。",
    "创作者反复出现不是钟爱；没有投币、关注或项目正向反馈等主动信号不得标 confirmed；点赞和收藏不作为偏好权重。",
    "仅因单一系列、单一事件或疑似噪声集中出现的创作者不得进入 creator_observations。",
    "结论数量由你根据证据决定；证据不足的维度可以返回空数组并在 uncertainty_notes 说明。",
    'supporting_refs 只能使用结构化对象：{"type":"creator","name":"creator_statistics 中的创作者原名"}、{"type":"category","name":"category_statistics 中的分类原名"}、{"type":"relationship","creator_name":"creator_relationships 中的创作者原名"}；只有聚合事实不足时才补充至多 1 个 {"type":"evidence","index":semantic_evidence.rows下标}。不要复制哈希 ID，不要写自由文本。',
    "overall_summary 必须是可独立使用的推荐指南，依次包含“优先推荐”“近期可试”“不要据此推荐”“数据边界”，建议不超过 500 字。",
    "输出前自行确认整个响应可被 JSON.parse 直接解析，字符串中的换行和引号必须正确转义。",
    "",
    JSON.stringify({ request: promptRequest })
  ].join("\n");
}


export function materializeInitialProfileInsight(draft, request) {
  // 只做确定性封装：加 provenance、coverage 和 bookkeeping。
  // 不删除、不降级 Hermes 的任何结论——合法性由 validate 判定，不合格则整体拒绝重来。
  const dimensions = draft?.dimensions
    && typeof draft.dimensions === "object"
    && !Array.isArray(draft.dimensions)
    ? structuredClone(draft.dimensions)
    : {};
  for (const key of PROFILE_DIMENSIONS) {
    if (!Array.isArray(dimensions[key])) dimensions[key] = [];
    dimensions[key] = dimensions[key].map((item) => ({
      ...item,
      supporting_refs: materializeSupportingRefs(item?.supporting_refs, request)
    }));
  }
  const limitations = Array.isArray(draft?.limitations) ? draft.limitations : [];
  const uncertaintyNotes = Array.isArray(draft?.uncertainty_notes)
    ? draft.uncertainty_notes
    : [];
  return {
    schema_version: "3.0",
    contract_type: "InitialProfileInsight",
    generated_by: {
      runtime: "hermes",
      role: "profile_curator",
      prompt_version: request.prompt_version
    },
    profile_id: request.profile_id,
    batch_id: request.batch_id,
    generated_at: request.created_at,
    valid_until: request.result_valid_until,
    evidence_ref: request.evidence_ref,
    coverage: {
      population_event_count: (
        request.analysis_input.source_population_summary
          ?? request.analysis_input.population_summary
      ).valid_event_count,
      population_content_count: (
        request.analysis_input.source_population_summary
          ?? request.analysis_input.population_summary
      ).unique_content_count,
      semantic_evidence_count: request.analysis_input.semantic_evidence.length,
      analysis_mode: request.analysis_input.analysis_mode,
      truncated_note: request.analysis_input.truncated_note ?? null,
      source_window: structuredClone(request.analysis_input.source_window),
      precise_time_available: request.analysis_input.precise_time_available === true,
      analysis_timezone: request.analysis_input.analysis_timezone ?? null,
      limitations: uniqueStrings(limitations.map((item) => clean(item, 400)))
    },
    dimensions,
    overall_summary: clean(draft?.overall_summary, 1200),
    uncertainty_notes: uniqueStrings(uncertaintyNotes.map((item) => clean(item, 400)))
  };
}

export function validateInitialProfileInsightDraft(value, request) {
  const errors = [];
  const allowedTopLevel = new Set([
    "limitations",
    "dimensions",
    "overall_summary",
    "uncertainty_notes"
  ]);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return [finding("", "invalid_object")];
  }
  for (const key of Object.keys(value)) {
    if (!allowedTopLevel.has(key)) errors.push(finding(key, "unexpected_bookkeeping_field"));
  }
  if (!Array.isArray(value.limitations)) {
    errors.push(finding("limitations", "invalid_array"));
  }
  if (!Array.isArray(value.uncertainty_notes)) {
    errors.push(finding("uncertainty_notes", "invalid_array"));
  }
  if (!value.dimensions
    || typeof value.dimensions !== "object"
    || Array.isArray(value.dimensions)) {
    errors.push(finding("dimensions", "invalid_object"));
  } else {
    for (const dimension of PROFILE_DIMENSIONS) {
      if (!Array.isArray(value.dimensions[dimension])) {
        errors.push(finding(`dimensions.${dimension}`, "invalid_array"));
      }
    }
  }
  return uniqueFindings([
    ...errors,
    ...validateInitialProfileInsight(materializeInitialProfileInsight(value, request), request)
  ]);
}

export function parseHermesProfilePreviewOutput(value) {
  const text = String(value ?? "").trim();
  const fencedBlocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/gi)];
  const normalized = (
    fencedBlocks.length === 1
      ? fencedBlocks[0][1]
      : text
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/, "")
  ).trim();
  if (!normalized) throw previewError("EMPTY_HERMES_OUTPUT", "Hermes 没有返回画像草案");
  try {
    return JSON.parse(normalized);
  } catch (error) {
    throw previewError("INVALID_HERMES_JSON", `Hermes 输出不是合法 JSON：${error.message}`);
  }
}

export function resolveInitialProfilePreview(input = {}) {
  const validationErrors = validateInitialProfileInsight(
    input.hermesOutput,
    input.request
  );
  return {
    schema_version: PROFILE_PREVIEW_SCHEMA_VERSION,
    profile_id: input.behaviorEvidenceBatch.profile_id,
    batch_id: input.behaviorEvidenceBatch.batch_id,
    consent_receipt_id: input.behaviorEvidenceBatch.consent_receipt_id,
    generated_at: new Date(input.now ?? new Date()).toISOString(),
    status: validationErrors.length === 0 ? "ready" : "rejected",
    writes_formal_profile: false,
    request_metadata: {
      request_id: input.request.request_id,
      prompt_version: input.request.prompt_version,
      preview_prompt_version: input.request.prompt_version,
      evidence_ref: input.request.evidence_ref,
      population_event_count: (
        input.request.analysis_input.source_population_summary
          ?? input.request.analysis_input.population_summary
      ).valid_event_count,
      semantic_evidence_count: input.request.analysis_input.semantic_evidence.length
    },
    insight: structuredClone(input.hermesOutput),
    analysis_trace: {
      method: input.request.analysis_input.analysis_mode,
      statistically_aggregated_population_item_count:
        input.behaviorEvidenceBatch.summary.valid_event_count,
      semantically_reviewed_evidence_count:
        input.request.analysis_input.semantic_evidence.length,
      semantic_evidence_total_count:
        input.request.analysis_input.semantic_evidence_total_count
          ?? input.behaviorEvidenceBatch.evidence.length,
      semantic_evidence_window: structuredClone(
        input.request.analysis_input.semantic_evidence_window ?? null
      ),
      ...(input.request.analysis_input.filter_summary
        ? {
            filtering: {
              ...structuredClone(input.request.analysis_input.filter_summary),
              analysis_population_event_count:
                input.request.analysis_input.population_summary.valid_event_count,
              core_population_event_count:
                input.request.analysis_input.core_population_summary?.valid_event_count ?? 0
            }
          }
        : {})
    },
    validation_errors: validationErrors,
    product_review: {
      required: false,
      decision: null,
      reasons: []
    }
  };
}

export function validateInitialProfileInsight(value, request) {
  const errors = [];
  const evidence = request?.analysis_input?.semantic_evidence ?? [];
  const relationships = request?.analysis_input?.creator_relationships ?? [];
  const allowedSceneIds = new Set(request?.analysis_input?.allowed_scene_ids ?? []);
  const creatorNames = new Set(
    [
      ...(request?.analysis_input?.population_summary?.creator_statistics ?? [])
        .map((item) => item.creator_name),
      ...relationships.map((item) => item.creator_name)
    ]
  );
  if (value?.schema_version !== "3.0") errors.push(finding("schema_version", "invalid"));
  if (value?.contract_type !== "InitialProfileInsight") {
    errors.push(finding("contract_type", "invalid"));
  }
  if (value?.generated_by?.runtime !== "hermes"
    || value?.generated_by?.role !== "profile_curator"
    || value?.generated_by?.prompt_version !== request?.prompt_version) {
    errors.push(finding("generated_by", "request_mismatch"));
  }
  for (const field of ["profile_id", "batch_id", "generated_at", "valid_until", "evidence_ref"]) {
    const expected = {
      profile_id: request?.profile_id,
      batch_id: request?.batch_id,
      generated_at: request?.created_at,
      valid_until: request?.result_valid_until,
      evidence_ref: request?.evidence_ref
    }[field];
    if (value?.[field] !== expected) errors.push(finding(field, "request_mismatch"));
  }
  const expectedCoverage = {
    population_event_count: (
      request?.analysis_input?.source_population_summary
        ?? request?.analysis_input?.population_summary
    )?.valid_event_count,
    population_content_count: (
      request?.analysis_input?.source_population_summary
        ?? request?.analysis_input?.population_summary
    )?.unique_content_count,
    semantic_evidence_count: evidence.length,
    analysis_mode: request?.analysis_input?.analysis_mode
  };
  for (const [field, expected] of Object.entries(expectedCoverage)) {
    if (value?.coverage?.[field] !== expected) {
      errors.push(finding(`coverage.${field}`, "request_mismatch"));
    }
  }
  if (JSON.stringify(value?.coverage?.source_window) !== JSON.stringify(
    request?.analysis_input?.source_window
  )) {
    errors.push(finding("coverage.source_window", "request_mismatch"));
  }
  if (!Array.isArray(value?.coverage?.limitations)) {
    errors.push(finding("coverage.limitations", "invalid_array"));
  }
  const dimensions = value?.dimensions;
  if (!dimensions || typeof dimensions !== "object" || Array.isArray(dimensions)) {
    errors.push(finding("dimensions", "invalid_object"));
  } else {
    for (const dimension of PROFILE_DIMENSIONS) {
      const claims = dimensions[dimension];
      if (!Array.isArray(claims)) {
        errors.push(finding(`dimensions.${dimension}`, "invalid_array"));
        continue;
      }
      if (dimension === "creator_observations") {
        claims.forEach((claim, index) => validateCreatorObservation(
          claim,
          `${dimension}.${index}`,
          creatorNames,
          request,
          errors
        ));
      } else if (dimension === "scene_preferences") {
        if (request?.analysis_input?.direct_scene_evidence_available !== true
          && claims.length > 0) {
          errors.push(finding(
            "scene_preferences",
            "direct_scene_evidence_unavailable"
          ));
        }
        claims.forEach((claim, index) => validateScenePreference(
          claim, `${dimension}.${index}`, allowedSceneIds, request, errors
        ));
      } else {
        claims.forEach((claim, index) => validateInsightClaim(
          claim, `${dimension}.${index}`, dimension, request, errors
        ));
      }
    }
  }
  if (!clean(value?.overall_summary, 1200)) {
    errors.push(finding("overall_summary", "missing"));
  }
  if (!Array.isArray(value?.uncertainty_notes)
    || value.uncertainty_notes.some((item) => !clean(item, 400))) {
    errors.push(finding("uncertainty_notes", "invalid_array"));
  }
  return uniqueFindings(errors);
}

export class ProfilePreviewStore {
  constructor(directory) {
    this.directory = resolve(directory);
  }

  async write(preview) {
    if (preview?.schema_version !== PROFILE_PREVIEW_SCHEMA_VERSION) {
      throw new TypeError("画像预览 schema_version 无效");
    }
    const filename = `${safeIdentifier(preview.profile_id)}.${safeIdentifier(preview.batch_id)}.json`;
    const path = join(this.directory, filename);
    await atomicPrivateJson(path, preview);
    return { path, preview: structuredClone(preview) };
  }

  async markProductRejected(profileId, batchId, options = {}) {
    if (options.confirm !== REJECT_PROFILE_PREVIEW_CONFIRMATION) {
      throw previewError(
        "PROFILE_PREVIEW_REJECTION_CONFIRMATION_REQUIRED",
        `判废画像预览必须提供确认词 ${REJECT_PROFILE_PREVIEW_CONFIRMATION}`
      );
    }
    const path = this.pathFor(profileId, batchId);
    const preview = JSON.parse(await readFile(path, "utf8"));
    preview.status = "rejected_by_product_owner";
    preview.writes_formal_profile = false;
    preview.product_review = {
      required: true,
      decision: "rejected",
      decided_at: toDate(options.now ?? new Date()).toISOString(),
      reasons: uniqueStrings(options.reasons ?? ["产品负责人判定画像不够准确"])
    };
    await atomicPrivateJson(path, preview);
    return { path, preview: structuredClone(preview) };
  }

  async markProductAccepted(profileId, batchId, options = {}) {
    if (options.confirm !== ACCEPT_PROFILE_PREVIEW_CONFIRMATION) {
      throw previewError(
        "PROFILE_PREVIEW_ACCEPT_CONFIRMATION_REQUIRED",
        `接受画像预览必须提供确认词 ${ACCEPT_PROFILE_PREVIEW_CONFIRMATION}`
      );
    }
    const path = this.pathFor(profileId, batchId);
    const preview = JSON.parse(await readFile(path, "utf8"));
    if (!["ready", "awaiting_product_review"].includes(preview.status)) {
      throw previewError(
        "PROFILE_PREVIEW_NOT_AWAITING_REVIEW",
        `只有 ready 或 awaiting_product_review 才能接受，当前为 ${preview.status}`
      );
    }
    if (!options.adjudication || !options.acceptedInsight) {
      throw previewError(
        "PROFILE_PREVIEW_ACCEPTANCE_INPUT_REQUIRED",
        "接受画像预览必须绑定裁决记录和裁决后的 insight"
      );
    }
    preview.status = "product_accepted";
    preview.writes_formal_profile = false;
    preview.original_insight ??= structuredClone(preview.insight);
    preview.insight = structuredClone(options.acceptedInsight);
    preview.product_review = {
      required: true,
      decision: "accepted",
      decided_at: toDate(options.now ?? new Date()).toISOString(),
      adjudication_at: options.adjudication.adjudicated_at,
      adjudication_summary: structuredClone(options.adjudicationSummary ?? null),
      reasons: []
    };
    await atomicPrivateJson(path, preview);
    return { path, preview: structuredClone(preview) };
  }

  async markQaRejected(profileId, batchId, options = {}) {
    if (options.confirm !== REJECT_PROFILE_PREVIEW_QA_CONFIRMATION) {
      throw previewError(
        "PROFILE_PREVIEW_QA_REJECTION_CONFIRMATION_REQUIRED",
        `QA 判废画像预览必须提供确认词 ${REJECT_PROFILE_PREVIEW_QA_CONFIRMATION}`
      );
    }
    const path = join(
      this.directory,
      `${safeIdentifier(profileId)}.${safeIdentifier(batchId)}.json`
    );
    const preview = JSON.parse(await readFile(path, "utf8"));
    preview.status = "rejected_by_qa";
    preview.writes_formal_profile = false;
    preview.qa_review = {
      decision: "rejected",
      decided_at: toDate(options.now ?? new Date()).toISOString(),
      reasons: uniqueStrings(options.reasons?.length ? options.reasons : [
        "数字与总体统计不一致",
        "观察被越界解释为动机",
        "引用无法命中真实证据"
      ])
    };
    await atomicPrivateJson(path, preview);
    return { path, preview: structuredClone(preview) };
  }

  async read(profileId, batchId) {
    const path = this.pathFor(profileId, batchId);
    return JSON.parse(await readFile(path, "utf8"));
  }

  async readLatestUsable(profileId) {
    const prefix = `${safeIdentifier(profileId)}.`;
    const entries = await readdir(this.directory, { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const previews = [];
    for (const entry of entries) {
      if (!entry.isFile()
        || !entry.name.startsWith(prefix)
        || !entry.name.endsWith(".json")) {
        continue;
      }
      const preview = JSON.parse(await readFile(join(this.directory, entry.name), "utf8"));
      const contractValid = preview?.schema_version === PROFILE_PREVIEW_SCHEMA_VERSION
        && (preview?.validation_errors?.length ?? 0) === 0
        && Boolean(preview?.insight?.dimensions);
      if (!contractValid
        || !["ready", "awaiting_product_review", "product_accepted"].includes(preview.status)) {
        continue;
      }
      previews.push(preview);
    }
    previews.sort((left, right) =>
      Date.parse(right.generated_at ?? right.insight?.generated_at ?? 0)
        - Date.parse(left.generated_at ?? left.insight?.generated_at ?? 0)
    );
    return previews[0] ? structuredClone(previews[0]) : null;
  }

  pathFor(profileId, batchId) {
    const parts = [
      safeIdentifier(profileId),
      safeIdentifier(batchId),
      "json"
    ];
    return join(this.directory, parts.join("."));
  }

  async deletionPreview(profileId) {
    const prefix = `${safeIdentifier(profileId)}.`;
    const entries = await readdir(this.directory, { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const files = entries
      .filter((entry) => entry.isFile() && entry.name.startsWith(prefix) && entry.name.endsWith(".json"))
      .map((entry) => entry.name)
      .sort();
    return {
      profile_id: profileId,
      preview_count: files.length,
      files
    };
  }

  async deleteForProfile(profileId, options = {}) {
    if (options.confirm !== DELETE_PROFILE_PREVIEW_CONFIRMATION) {
      throw previewError(
        "PROFILE_PREVIEW_DELETE_CONFIRMATION_REQUIRED",
        `删除画像预览必须提供确认词 ${DELETE_PROFILE_PREVIEW_CONFIRMATION}`
      );
    }
    const preview = await this.deletionPreview(profileId);
    for (const filename of preview.files) {
      await unlink(join(this.directory, filename));
    }
    return {
      ...preview,
      deleted: true
    };
  }
}

export function summarizeProfilePreview(preview) {
  const dimensions = preview?.insight?.dimensions ?? {};
  return {
    profile_id: preview?.profile_id ?? null,
    batch_id: preview?.batch_id ?? null,
    status: preview?.status ?? "unknown",
    contract_valid: preview?.schema_version === PROFILE_PREVIEW_SCHEMA_VERSION
      && (preview?.validation_errors?.length ?? 0) === 0,
    writes_formal_profile: false,
    coverage: structuredClone(preview?.insight?.coverage ?? {}),
    stable_interests: structuredClone(dimensions.stable_interests ?? []),
    emerging_interests: structuredClone(dimensions.emerging_interests ?? []),
    content_form_preferences: structuredClone(dimensions.content_form_preferences ?? []),
    scene_preferences: structuredClone(dimensions.scene_preferences ?? []),
    exploration_tendencies: structuredClone(dimensions.exploration_tendencies ?? []),
    creator_observations: structuredClone(dimensions.creator_observations ?? []),
    overall_summary: preview?.insight?.overall_summary ?? "",
    uncertainty_notes: structuredClone(preview?.insight?.uncertainty_notes ?? []),
    validation_errors: structuredClone(preview?.validation_errors ?? []),
    product_review: structuredClone(preview?.product_review ?? null),
    qa_review: structuredClone(preview?.qa_review ?? null),
    normalization: structuredClone(preview?.normalization ?? null)
  };
}

function normalizeSceneOptions(value) {
  const cards = Array.isArray(value) ? value : [];
  const seen = new Set();
  const options = [];
  for (const card of cards) {
    const sceneId = clean(card?.scene_id ?? card?.id ?? card, 80);
    if (!sceneId || seen.has(sceneId)) continue;
    seen.add(sceneId);
    options.push({
      scene_id: sceneId,
      name: clean(card?.name ?? card?.label, 80),
      screen_availability: clean(card?.context?.screen_availability, 40),
      intent: clean(card?.intent, 240)
    });
  }
  return options;
}

function toHermesEvidenceProjection(item) {
  return {
    evidence_id: item.evidence_id,
    title: item.title,
    creator_name: item.creator_name,
    category: item.category,
    watched_at: item.watched_at ?? null,
    watched_date: item.watched_date ?? null,
    duration_seconds: item.duration_seconds ?? null,
    watched_duration_seconds: item.watched_duration_seconds ?? null,
    completion_ratio: item.completion_ratio ?? null,
    repeat_count: item.repeat_count,
    explicit_project_feedback: item.explicit_project_feedback ?? null,
    ...(item.filter_action
      ? {
          filter_action: item.filter_action,
          filter_reason: item.filter_reason
        }
      : {}),
    // 只为既有实测证据兼容保留；新数据管道不再生成这些代码分类字段。
    legacy_completion_band: item.completion_band ?? null,
    legacy_recency_band: item.recency_band ?? null
  };
}

function toHermesPopulationSummary(population, evidenceRef) {
  return {
    fact_ref: evidenceRef,
    valid_event_count: population.valid_event_count,
    unique_content_count: population.unique_content_count,
    unique_creator_count: population.unique_creator_count,
    unique_category_count: population.unique_category_count,
    known_completion_count: population.known_completion_count ?? null,
    total_watched_hours: population.total_watched_hours ?? null,
    temporal_distribution: structuredClone(population.temporal_distribution ?? null),
    category_statistics: population.category_statistics.map((item) => ({
      fact_ref: `category_fact_${sha256(item.category).slice(0, 24)}`,
      category: item.category,
      event_count: item.event_count,
      event_share: item.event_share,
      temporal_distribution: structuredClone(item.temporal_distribution ?? null)
    })),
    creator_statistics: population.creator_statistics.map((item) => ({
      fact_ref: `creator_fact_${sha256(item.creator_name).slice(0, 24)}`,
      creator_name: item.creator_name,
      event_count: item.event_count,
      unique_content_count: item.unique_content_count,
      active_day_count: item.active_day_count,
      event_share: item.event_share,
      watched_hours: item.watched_hours,
      temporal_distribution: structuredClone(item.temporal_distribution ?? null)
    }))
  };
}

function toSourcePopulationSummary(population, evidenceRef) {
  return {
    fact_ref: `${evidenceRef}:source`,
    valid_event_count: population.valid_event_count,
    unique_content_count: population.unique_content_count,
    unique_creator_count: population.unique_creator_count,
    unique_category_count: population.unique_category_count,
    known_completion_count: population.known_completion_count ?? null,
    total_watched_hours: population.total_watched_hours ?? null,
    temporal_distribution: structuredClone(population.temporal_distribution ?? null)
  };
}

function buildCompactHermesPromptRequest(request) {
  const analysis = request?.analysis_input ?? {};
  const population = analysis.population_summary ?? {};
  const isFiltered = analysis.analysis_mode === "filtered-population-single-pass-v1";
  const compactPopulation = compactPopulationSummary(population, {
    creatorStatisticsMinEvents: isFiltered ? 2 : 1
  });
  const creatorNamesWithAnalysisEvidence = new Set(
    (population.creator_statistics ?? []).map((item) => item.creator_name)
  );
  const expandedRelationships = isFiltered
    ? (analysis.creator_relationships ?? []).filter((item) =>
        creatorNamesWithAnalysisEvidence.has(item.creator_name)
      )
    : (analysis.creator_relationships ?? []);
  const foldedRelationshipNames = isFiltered
    ? (analysis.creator_relationships ?? [])
      .filter((item) => !creatorNamesWithAnalysisEvidence.has(item.creator_name))
      .map((item) => item.creator_name)
    : [];
  const evidenceColumns = [
    "title",
    "creator_name",
    "category",
    "watched_at_or_date",
    "duration_seconds",
    "watched_duration_seconds",
    "completion_ratio",
    ...(isFiltered ? ["filter_code"] : [])
  ];
  const semanticEvidence = analysis.semantic_evidence ?? [];
  return {
    ...request,
    analysis_input: {
      source_window: structuredClone(analysis.source_window),
      analysis_timezone: analysis.analysis_timezone ?? null,
      precise_time_available: analysis.precise_time_available === true,
      direct_scene_evidence_available: analysis.direct_scene_evidence_available === true,
      population_summary: compactPopulation,
      source_population_summary: compactSourcePopulationSummary(
        analysis.source_population_summary
      ),
      core_population_summary: isFiltered
        ? compactPopulationSummary(analysis.core_population_summary ?? {}, {
            creatorStatisticsMinEvents: 2
          })
        : null,
      semantic_evidence: {
        index_base: 0,
        columns: evidenceColumns,
        rows: semanticEvidence.map((item) => [
          item.title,
          item.creator_name,
          item.category,
          compactProfileTimestamp(item.watched_at ?? item.watched_date ?? null),
          item.duration_seconds ?? null,
          item.watched_duration_seconds ?? null,
          item.completion_ratio ?? null,
          ...(isFiltered ? [toFilterCode(item.filter_action)] : [])
        ])
      },
      semantic_evidence_count: analysis.semantic_evidence_count,
      semantic_evidence_total_count:
        analysis.semantic_evidence_total_count ?? analysis.semantic_evidence_count,
      semantic_evidence_window: structuredClone(
        analysis.semantic_evidence_window ?? null
      ),
      creator_relationships: {
        columns: [
          "source",
          "creator_name",
          "relation",
          "recency_band",
          "public_titles"
        ],
        rows: expandedRelationships.map((item) => [
          item.source,
          item.creator_name,
          item.relation,
          item.recency_band,
          structuredClone(item.public_titles ?? [])
        ]),
        folded_followed_creator_names: foldedRelationshipNames
      },
      truncated_note: analysis.truncated_note ?? null,
      allowed_scene_ids: structuredClone(analysis.allowed_scene_ids ?? []),
      scene_options: structuredClone(analysis.scene_options ?? []),
      filter_summary: structuredClone(analysis.filter_summary ?? null),
      analysis_mode: analysis.analysis_mode
    }
  };
}

function toFilterCode(action) {
  return {
    keep_core: "K",
    keep_uncertain: "U",
    keep_transient: "R"
  }[action] ?? null;
}

function compactPopulationSummary(population, options = {}) {
  const minimumEvents = options.creatorStatisticsMinEvents ?? 1;
  const creatorStatistics = population.creator_statistics ?? [];
  const expandedCreators = creatorStatistics.filter((item) =>
    Number(item.event_count ?? 0) >= minimumEvents
  );
  return {
    valid_event_count: population.valid_event_count ?? 0,
    unique_content_count: population.unique_content_count ?? 0,
    unique_creator_count: population.unique_creator_count ?? 0,
    unique_category_count: population.unique_category_count ?? 0,
    known_completion_count: population.known_completion_count ?? null,
    total_watched_hours: population.total_watched_hours ?? null,
    temporal_distribution_columns: [
      "timezone",
      "first_watched_at",
      "last_watched_at",
      "active_day_count",
      "events_by_local_date_rows"
    ],
    temporal_distribution: compactTemporalDistribution(
      population.temporal_distribution
    ),
    category_statistics: {
      columns: [
        "category",
        "event_count",
        "event_share",
        "active_day_count",
        "first_watched_at",
        "last_watched_at"
      ],
      rows: (population.category_statistics ?? []).map((item) => [
        item.category,
        item.event_count,
        item.event_share,
        item.temporal_distribution?.active_day_count ?? null,
        item.temporal_distribution?.first_watched_at ?? null,
        item.temporal_distribution?.last_watched_at ?? null
      ])
    },
    creator_statistics: {
      columns: [
        "creator_name",
        "event_count",
        "unique_content_count",
        "active_day_count",
        "event_share",
        "watched_hours",
        "first_watched_at",
        "last_watched_at"
      ],
      rows: expandedCreators.map((item) => [
        item.creator_name,
        item.event_count,
        item.unique_content_count,
        item.active_day_count,
        item.event_share,
        item.watched_hours,
        item.temporal_distribution?.first_watched_at ?? null,
        item.temporal_distribution?.last_watched_at ?? null
      ]),
      omitted_single_event_creator_count: creatorStatistics.length - expandedCreators.length
    }
  };
}

function compactSourcePopulationSummary(population) {
  if (!population) return null;
  return {
    valid_event_count: population.valid_event_count,
    unique_content_count: population.unique_content_count,
    unique_creator_count: population.unique_creator_count,
    unique_category_count: population.unique_category_count,
    known_completion_count: population.known_completion_count ?? null,
    total_watched_hours: population.total_watched_hours ?? null,
    temporal_distribution_columns: [
      "timezone",
      "first_watched_at",
      "last_watched_at",
      "active_day_count",
      "events_by_local_date_rows"
    ],
    temporal_distribution: compactTemporalDistribution(
      population.temporal_distribution
    )
  };
}

function normalizeSuppliedSemanticEvidence(value, batch) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length === 0) {
    throw previewError(
      "INVALID_SUPPLIED_SEMANTIC_EVIDENCE",
      "过滤后的语义证据必须是非空数组"
    );
  }
  const allowed = new Set(batch.evidence.map((item) => item.evidence_id));
  const seen = new Set();
  for (const item of value) {
    if (!allowed.has(item?.evidence_id)) {
      throw previewError(
        "SUPPLIED_EVIDENCE_OUTSIDE_BATCH",
        "过滤后的语义证据包含批次外记录"
      );
    }
    if (seen.has(item.evidence_id)) {
      throw previewError(
        "DUPLICATE_SUPPLIED_EVIDENCE",
        "过滤后的语义证据包含重复记录"
      );
    }
    seen.add(item.evidence_id);
  }
  return value;
}


function compactTemporalDistribution(value) {
  if (!value) return null;
  return [
    value.timezone ?? null,
    value.first_watched_at ?? null,
    value.last_watched_at ?? null,
    value.active_day_count ?? null,
    (value.events_by_local_date ?? []).map((item) => [
      item.date,
      item.event_count
    ])
  ];
}


function buildOutputContract(sceneOptions) {
  return {
    required_top_level_fields: [
      "limitations",
      "dimensions",
      "overall_summary",
      "uncertainty_notes"
    ],
    forbidden_top_level_fields: [
      "schema_version",
      "contract_type",
      "generated_by",
      "profile_id",
      "batch_id",
      "generated_at",
      "valid_until",
      "evidence_ref",
      "coverage"
    ],
    limitations: "字符串数组；没有额外限制时可以为空",
    dimension_fields: PROFILE_DIMENSIONS,
    claim_shape: {
      label: "非空字符串",
      confidence: "0 到 1 的数字",
      basis: CLAIM_BASIS,
      strength: CLAIM_STRENGTHS,
      temporal_scope: TEMPORAL_SCOPES,
      explanation: "非空字符串",
      supporting_refs: {
        requirement: "非空结构化引用对象数组；优先使用 creator/category/relationship 名称，evidence 下标仅在必要时使用；不要复制哈希，不接受自由文本",
        allowed_shapes: [
          { type: "creator", name: "逐字命中 population_summary.creator_statistics.rows 中 creator_name 列" },
          { type: "category", name: "逐字命中 population_summary.category_statistics.rows 中 category 列" },
          { type: "evidence", index: "semantic_evidence.rows 中从 0 开始的整数行号" },
          { type: "relationship", creator_name: "逐字命中 creator_relationships.rows 中 creator_name 列" }
        ]
      }
    },
    scene_preference_shape: {
      scene_id: `必须来自 allowed_scene_ids：${sceneOptions.map((item) => item.scene_id).join("、") || "（无）"}`,
      basis: CLAIM_BASIS,
      confidence: "0 到 1 的数字",
      recommendation: "该场景推荐什么主题、形式、时长、节奏或可听性",
      explanation: "非空字符串",
      supporting_refs: "与 claim_shape.supporting_refs 相同的非空结构化引用对象数组"
    },
    creator_observation_shape: {
      creator_name: "必须逐字来自 population_summary.creator_statistics 或 creator_relationships",
      affinity: CREATOR_AFFINITY,
      confidence: "0 到 1 的数字",
      explanation: "解释综合判断依据",
      supporting_refs: "与 claim_shape.supporting_refs 相同的非空结构化引用对象数组"
    },
    scene_preferences_for_this_request: "direct_scene_evidence_available=false，必须返回空数组",
    overall_summary: "不超过约 500 字的独立推荐指南，依次写优先推荐、近期可试、不要据此推荐、数据边界"
  };
}

function validateInsightClaim(claim, path, dimension, request, errors) {
  if (!clean(claim?.label, 120)) errors.push(finding(`${path}.label`, "missing"));
  validateScore(claim?.confidence, `${path}.confidence`, errors);
  if (!CLAIM_BASIS.includes(claim?.basis)) errors.push(finding(`${path}.basis`, "invalid_enum"));
  if (!CLAIM_STRENGTHS.includes(claim?.strength)) {
    errors.push(finding(`${path}.strength`, "invalid_enum"));
  }
  if (!TEMPORAL_SCOPES.includes(claim?.temporal_scope)) {
    errors.push(finding(`${path}.temporal_scope`, "invalid_enum"));
  }
  if (dimension === "stable_interests" && claim?.temporal_scope !== "stable") {
    errors.push(finding(`${path}.temporal_scope`, "stable_dimension_scope_mismatch"));
  }
  if (dimension === "emerging_interests" && claim?.temporal_scope === "stable") {
    errors.push(finding(`${path}.temporal_scope`, "emerging_dimension_scope_mismatch"));
  }
  if (!clean(claim?.explanation, 600)) errors.push(finding(`${path}.explanation`, "missing"));
  validateSupportingRefs(claim?.supporting_refs, path, request, errors);
}

function validateScenePreference(claim, path, allowedSceneIds, request, errors) {
  if (!allowedSceneIds.has(clean(claim?.scene_id, 80))) {
    errors.push(finding(`${path}.scene_id`, "outside_allowed_scenes"));
  }
  if (!CLAIM_BASIS.includes(claim?.basis)) errors.push(finding(`${path}.basis`, "invalid_enum"));
  if (claim?.basis === "observed") {
    errors.push(finding(`${path}.basis`, "direct_scene_evidence_unavailable"));
  }
  validateScore(claim?.confidence, `${path}.confidence`, errors);
  if (!clean(claim?.recommendation, 400)) errors.push(finding(`${path}.recommendation`, "missing"));
  if (!clean(claim?.explanation, 600)) errors.push(finding(`${path}.explanation`, "missing"));
  validateSupportingRefs(claim?.supporting_refs, path, request, errors);
}

function validateCreatorObservation(
  observation,
  path,
  creatorNames,
  request,
  errors
) {
  const creatorName = clean(observation?.creator_name, 100);
  if (!creatorNames.has(creatorName)) {
    errors.push(finding(`${path}.creator_name`, "creator_not_in_fact_sheet"));
  }
  if (!CREATOR_AFFINITY.includes(observation?.affinity)) {
    errors.push(finding(`${path}.affinity`, "invalid_enum"));
  }
  validateScore(observation?.confidence, `${path}.confidence`, errors);
  if (!clean(observation?.explanation, 600)) errors.push(finding(`${path}.explanation`, "missing"));
  validateSupportingRefs(observation?.supporting_refs, path, request, errors);
  if (Array.isArray(observation?.supporting_refs)
    && !observation.supporting_refs.some((reference) =>
      supportingRefMatchesCreator(reference, creatorName, request)
    )) {
    errors.push(finding(`${path}.supporting_refs`, "creator_observation_reference_mismatch"));
  }
}

function supportingRefMatchesCreator(reference, creatorName, request) {
  if (!reference || typeof reference !== "object" || Array.isArray(reference)) return false;
  if (reference.type === "creator") {
    if (reference.name === creatorName) return true;
    if (Number.isInteger(reference.index)) {
      return request?.analysis_input?.population_summary
        ?.creator_statistics?.[reference.index]?.creator_name === creatorName;
    }
  }
  if (reference.type === "relationship") {
    if (reference.creator_name === creatorName) return true;
    if (Number.isInteger(reference.index)) {
      return request?.analysis_input?.creator_relationships
        ?.[reference.index]?.creator_name === creatorName;
    }
  }
  return false;
}

function validateSupportingRefs(value, path, request, errors) {
  if (!Array.isArray(value) || value.length === 0) {
    errors.push(finding(`${path}.supporting_refs`, "non_empty_array_required"));
    return;
  }
  for (let index = 0; index < value.length; index += 1) {
    validateSupportingRef(
      value[index],
      `${path}.supporting_refs.${index}`,
      request,
      errors
    );
  }
}

function validateSupportingRef(value, path, request, errors) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    errors.push(finding(path, "invalid_reference_object"));
    return;
  }
  const population = request?.analysis_input?.population_summary ?? {};
  const evidence = request?.analysis_input?.semantic_evidence ?? [];
  const relationships = request?.analysis_input?.creator_relationships ?? [];
  if (value.type === "creator") {
    const creators = population.creator_statistics ?? [];
    if (Number.isInteger(value.index)) {
      validateReferenceKeys(value, path, ["type", "index", "name", "fact_ref"], errors);
      if (value.index < 0 || value.index >= creators.length) {
        errors.push(finding(path, "creator_index_out_of_range"));
      } else if ((value.name !== undefined && value.name !== creators[value.index]?.creator_name)
        || (value.fact_ref !== undefined && value.fact_ref !== creators[value.index]?.fact_ref)) {
        errors.push(finding(path, "creator_reference_mismatch"));
      }
    } else if (typeof value.name === "string") {
      // 名称是新提示的首选形态；index 仅兼容已生成的实验预览。
      validateReferenceKeys(value, path, ["type", "name", "fact_ref"], errors);
      const creator = creators.find((item) => item.creator_name === value.name);
      if (!creator) {
        errors.push(finding(path, "creator_reference_not_found"));
      } else if (value.fact_ref !== undefined && value.fact_ref !== creator.fact_ref) {
        errors.push(finding(path, "creator_reference_mismatch"));
      }
    } else {
      validateReferenceKeys(value, path, ["type", "index"], errors);
      errors.push(finding(path, "creator_reference_not_found"));
    }
    return;
  }
  if (value.type === "category") {
    const categories = population.category_statistics ?? [];
    if (Number.isInteger(value.index)) {
      validateReferenceKeys(value, path, ["type", "index", "name", "fact_ref"], errors);
      if (value.index < 0 || value.index >= categories.length) {
        errors.push(finding(path, "category_index_out_of_range"));
      } else if ((value.name !== undefined && value.name !== categories[value.index]?.category)
        || (value.fact_ref !== undefined && value.fact_ref !== categories[value.index]?.fact_ref)) {
        errors.push(finding(path, "category_reference_mismatch"));
      }
    } else if (typeof value.name === "string") {
      validateReferenceKeys(value, path, ["type", "name", "fact_ref"], errors);
      const category = categories.find((item) => item.category === value.name);
      if (!category) {
        errors.push(finding(path, "category_reference_not_found"));
      } else if (value.fact_ref !== undefined && value.fact_ref !== category.fact_ref) {
        errors.push(finding(path, "category_reference_mismatch"));
      }
    } else {
      validateReferenceKeys(value, path, ["type", "index"], errors);
      errors.push(finding(path, "category_reference_not_found"));
    }
    return;
  }
  if (value.type === "evidence") {
    validateReferenceKeys(value, path, ["type", "index", "evidence_id"], errors);
    if (!Number.isInteger(value.index) || value.index < 0 || value.index >= evidence.length) {
      errors.push(finding(path, "evidence_index_out_of_range"));
      return;
    }
    if (value.evidence_id !== undefined
      && value.evidence_id !== evidence[value.index]?.evidence_id) {
      errors.push(finding(path, "evidence_id_mismatch"));
    }
    return;
  }
  if (value.type === "relationship") {
    if (Number.isInteger(value.index)) {
      validateReferenceKeys(
        value,
        path,
        ["type", "index", "creator_name", "relationship_id"],
        errors
      );
      if (value.index < 0 || value.index >= relationships.length) {
        errors.push(finding(path, "relationship_index_out_of_range"));
      } else if ((value.creator_name !== undefined
          && value.creator_name !== relationships[value.index]?.creator_name)
        || (value.relationship_id !== undefined
          && value.relationship_id !== relationships[value.index]?.relationship_id)) {
        errors.push(finding(path, "relationship_reference_mismatch"));
      }
    } else if (typeof value.creator_name === "string") {
      validateReferenceKeys(
        value,
        path,
        ["type", "creator_name", "relationship_id"],
        errors
      );
      const relationship = relationships.find(
        (item) => item.creator_name === value.creator_name
      );
      if (!relationship) {
        errors.push(finding(path, "relationship_reference_not_found"));
      } else if (value.relationship_id !== undefined
        && value.relationship_id !== relationship.relationship_id) {
        errors.push(finding(path, "relationship_reference_mismatch"));
      }
    } else {
      validateReferenceKeys(value, path, ["type", "index"], errors);
      errors.push(finding(path, "relationship_reference_not_found"));
    }
    return;
  }
  errors.push(finding(path, "invalid_reference_type"));
}

function validateReferenceKeys(value, path, allowedKeys, errors) {
  const allowed = new Set(allowedKeys);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    errors.push(finding(path, "unexpected_reference_field"));
  }
}

function materializeSupportingRefs(value, request) {
  if (!Array.isArray(value)) return value;
  const population = request?.analysis_input?.population_summary ?? {};
  const evidence = request?.analysis_input?.semantic_evidence ?? [];
  const relationships = request?.analysis_input?.creator_relationships ?? [];
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const reference = structuredClone(item);
    if (reference.type === "creator"
      && Number.isInteger(reference.index)
      && reference.index >= 0
      && reference.index < (population.creator_statistics?.length ?? 0)) {
      const creator = population.creator_statistics[reference.index];
      reference.name = creator.creator_name;
      reference.fact_ref = creator.fact_ref;
    }
    if (reference.type === "creator"
      && typeof reference.name === "string"
      && !Number.isInteger(reference.index)) {
      const creator = (population.creator_statistics ?? []).find(
        (item) => item.creator_name === reference.name
      );
      if (creator) reference.fact_ref = creator.fact_ref;
    }
    if (reference.type === "category"
      && Number.isInteger(reference.index)
      && reference.index >= 0
      && reference.index < (population.category_statistics?.length ?? 0)) {
      const category = population.category_statistics[reference.index];
      reference.name = category.category;
      reference.fact_ref = category.fact_ref;
    }
    if (reference.type === "category"
      && typeof reference.name === "string"
      && !Number.isInteger(reference.index)) {
      const category = (population.category_statistics ?? []).find(
        (item) => item.category === reference.name
      );
      if (category) reference.fact_ref = category.fact_ref;
    }
    if (reference.type === "evidence"
      && Number.isInteger(reference.index)
      && reference.index >= 0
      && reference.index < evidence.length) {
      reference.evidence_id = evidence[reference.index]?.evidence_id;
    }
    if (reference.type === "relationship"
      && Number.isInteger(reference.index)
      && reference.index >= 0
      && reference.index < relationships.length) {
      const relationship = relationships[reference.index];
      reference.creator_name = relationship.creator_name;
      reference.relationship_id = relationship.relationship_id;
    }
    if (reference.type === "relationship"
      && typeof reference.creator_name === "string"
      && !Number.isInteger(reference.index)) {
      const relationship = relationships.find(
        (item) => item.creator_name === reference.creator_name
      );
      if (relationship) reference.relationship_id = relationship.relationship_id;
    }
    return reference;
  });
}


function validateScore(value, path, errors) {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    errors.push(finding(path, "invalid_score"));
  }
}

async function atomicPrivateJson(path, value) {
  const absolutePath = resolve(path);
  const temporaryPath = `${absolutePath}.${process.pid}.tmp`;
  await mkdir(dirname(absolutePath), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600
    });
    await rename(temporaryPath, absolutePath);
    await chmod(absolutePath, 0o600);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

function safeIdentifier(value) {
  const cleaned = clean(value, 160);
  if (!/^[0-9A-Za-z_-]+$/.test(cleaned)) throw new TypeError("标识符格式无效");
  return cleaned;
}

function clean(value, maximum) {
  return typeof value === "string" ? value.trim().slice(0, maximum) : "";
}

function toDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间无效");
  return date;
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function finding(path, code, detail) {
  return detail ? { path, code, detail } : { path, code };
}

function uniqueFindings(values) {
  const seen = new Set();
  return values.filter((item) => {
    const key = `${item.path}/${item.code}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function uniqueStrings(values) {
  return [...new Set(values.map((item) => clean(item, 400)).filter(Boolean))];
}

function previewError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function compactProfileTimestamp(value) {
  if (!value || typeof value !== "string") return null;
  // 保留年份和 UTC 标识，避免跨年窗口碰撞或时区误读。
  // "2026-07-08T04:18:37.000Z" → "20260708T0418Z"
  // "2026-07-08" → "20260708"
  const iso = value.trim();
  if (iso.length >= 16 && iso[4] === "-" && iso[7] === "-") {
    const date = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
    if (iso.length >= 13 && iso[10] === "T") {
      const zone = iso.endsWith("Z") ? "Z" : "";
      return `${date}T${iso.slice(11, 13)}${iso.slice(14, 16)}${zone}`;
    }
    return date;
  }
  return value;
}
