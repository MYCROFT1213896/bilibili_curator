# TASK-019：轻量单 Agent 与用户画像运行时

> **已被 TASK-022 吸收，不再独立实施。** 本卡只保留需求与审查历史；其中仓库内 Agent Runtime、
> Packet/MCP 和旧画像迁移方案不进入批准的 Hermes 宿主架构。

**状态**：SUPERSEDED（由 TASK-022 吸收）
**当前负责人**：待分配
**创建日期**：2026-07-29

## 用户问题

当前推荐链路虽然使用 Hermes、提示词和四个语义角色，但运行顺序由代码固定。
Hermes 不能根据候选质量自主决定是否继续搜索、补证据、复审或结束；本机 API
固定场景路径实际使用确定性终选，不能实现轻量 Agent 的动态策展能力。

当前画像链路已经能分析用户授权的观看历史和关注列表，但执行顺序仍是固定的
“切片 → 逐批过滤 → 单次画像 → 预览”。用户希望只提供行为数据，后续由 Agent
自主生成并持续维护可用于推荐的用户画像。

## 目标与价值

实现一个受约束的单 Curator Agent Runtime，支持：

- `profile_maintenance/initial_bootstrap`：从观看历史和关注列表生成初始画像；
- `profile_maintenance/incremental_refresh|full_rebuild|user_correction`：根据增量行为、
  明确反馈和用户修正维护画像；
- `recommendation`：自主选择召回、搜索、取证、复审、终选或停止。

Agent 对语义解释和执行路径拥有真实决策权，本地代码负责授权、契约、版本、硬约束、
存储和回滚。

## 范围

### 本次要做

- 抽出可由旧 Runtime 与新 Agent 共用的上下文、召回、终选守卫和投递服务；
- 定义 Agent state、action、observation 和 budget 契约；
- 实现持久、可恢复、有步数和成本上限的单 Agent 循环；
- 把现有授权、行为证据、Phase E 过滤和画像预览封装为画像 tools；
- 定义统一、可直接供推荐使用的 `ProfileChangeSet`；
- 让 Agent 决定画像结论、证据充分性、更新或 `no_change`；
- 合法画像自动成为 active profile，不要求用户逐条审核；
- 保留用户查看、修正、撤销授权、删除和版本回滚能力；
- 把现有场景编译、联合召回、内容复审和终选约束封装为受限 tools；
- 新增受限的公开候选搜索和公开证据获取 tool；
- 固定场景走零模型场景装配，自然语言临时场景才调用场景编译；
- 画像维护异步运行，在线推荐只读取当前 active profile；
- 通过 feature flag 影子运行并与当前推荐结果比较；
- 更新 Hermes Skill，使其按 Agent action 执行，而不是按固定角色顺序执行。

### 明确不做

- 多 Agent；
- 每次推荐都更新长期画像；
- Agent 直接读取未经白名单处理的原始导出文件；
- 把关注关系直接等同于喜欢该创作者全部内容；
- 预生成推荐队列和 cron 调度；
- 修改正式画像或内容写入的独立部署闸门；
- 移除 `realtime-hard-v2`、确定性回退或当前投递前可用性检查；
- 让 Agent 直接读写 JSON 状态文件。

## 当前代码证据

- `src/production-runtime/runtime.mjs`
  - `PRODUCTION_NODE_ORDER` 固定六节点；
  - `advanceAutomatic()` 按 `stage` 硬编码推进；
  - `continue()` 只接收当前控制器指定的 role。
- `src/api/recommendation-service.mjs`
  - 固定 `max_content_reviews: 0`；
  - 对 `final_curator` 提交空输出，触发确定性终选。
- `src/joint-curation/joint-curation.mjs`
  - 已有合法候选快照、六路召回、候选哈希和终选约束，可直接复用。
- `src/recommendation-core/recommender.mjs`
  - `evaluateEligibility()` 是必须保留的唯一硬资格判断。
- `src/data-readiness/behavior-evidence.mjs`
  - 已实现观看历史和关注列表的授权白名单事实、去重、时间与统计结构；
  - `buildFilterInputSlices()` 已实现升序、会话边界优先的证据切片。
- `src/data-readiness/evidence-filter.mjs`
  - 当前 Hermes 对每个切片执行 K/U/R/D 语义去噪；
  - 本地验证行数、顺序、动作原因和高置信排除的事实依据。
- `src/data-readiness/profile-preview.mjs`
  - 当前 Hermes 根据保留证据生成 `InitialProfileInsight`；
  - 画像结果包含六个语义维度、证据引用、置信度和不确定性。
- `src/data-readiness/profile-settings.mjs`
  - `applyReadyInsightOverlay()` 会挂载 ready insight，但当前主要写入
    `profile_metadata`，不足以让结构化推荐权重完全由 Agent 维护。
  - 当前 ready preview 会在运行时隐式影响推荐，目标架构需要改成明确
    `shadow/active/rejected/superseded` 状态，避免“预览即生效”的模糊边界。
- `src/profile-curator/profile-curator.mjs`
  - 已有受控 `ProfilePatch`、基础版本绑定、手动覆盖保护和确定性合并。

## 成功标准

### 可自动验证

- 同一 Agent 能完成画像路径：
  - `authorized_sources → evidence → profile_snapshot`；
  - `current_profile + incremental_evidence → profile_patch`；
  - `current_profile + weak_or_duplicate_evidence → no_change`；
  - `current_profile + contradictory_evidence → lower_confidence/retire_recent_claim`。
- 初始 `ProfileChangeSet` 同时包含可读摘要和机器可消费的兴趣、内容形式、创作者、
  场景及探索投影；
- 每个画像结论绑定 evidence refs、时间范围、置信度和 basis；
- 手动偏好、明确回避和删除数据不会被 Agent 恢复或覆盖；
- profile base version 漂移时拒绝旧 patch；
- Agent 非法、超时或失败时继续使用上一份 active profile；
- 同一 Agent 根据 fixture 状态走出至少四种路径：
  - `recall → select`；
  - `recall → fetch_evidence/review → select`；
  - `recall → search → recall/review → select`；
  - `recall → stop(no_selection)`。
- Agent 能根据 observation 改变下一动作，不由固定 stage 推进；
- 非法 action、未授权 tool、错误参数和候选集外选择均被拒绝；
- 最大 8 步、搜索最多 2 次、深度复审最多 3 个候选；
- 超时、预算耗尽、Hermes 不可用和输出非法时安全降级；
- 任何选择最终都通过当前资格、候选哈希、来源版本和可用性守卫；
- 现有 API 和 feedback 契约保持兼容；
- 全量测试通过，新增 Agent 专项测试无真实个人数据和真实凭据。

### 必须实机验证

- 使用授权的观看历史和关注列表生成一份完整可用画像；
- 新增一批行为后，Agent 能做出更新和 `no_change` 两种不同决定；
- 用户修正某项偏好后，后续维护不会把它恢复成被否定的版本；
- Agent 中断后能从画像 evidence/action journal 继续，而不是重跑全部批次；
- Hermes 能完成四种 Agent 路径中的至少三种；
- Hermes 中断后能从持久 action history 和 pending action 恢复；
- 对真实候选的非法选择、循环、超时和工具失败能够安全停止；
- 影子运行期间不写 `shown`，不影响用户反馈状态。

### 用户可感知结果

- 用户只需提供观看历史和关注列表，即可获得初始画像；
- 用户无需逐条审核，合法画像会自动用于后续推荐；
- 用户可以查看“系统认为我喜欢什么”、修正错误结论或删除画像；
- Agent 会区分长期兴趣、近期兴趣、内容形式、探索倾向和创作者关系；
- 证据充分时直接推荐；
- 证据不足时 Agent 能主动补证据而不是机械走完整链；
- 候选不足时可以搜索或明确无结果；
- 推荐理由来自实际候选证据，不编造视频。

## 隐私边界

- 原始观看历史和关注列表只由本地白名单解析器读取，不直接交给 Agent；
- 只向 Hermes 提供授权后的 `BehaviorEvidenceBatch`、最小画像、公开候选字段和证据引用；
- 用户只提供数据不等于无限期授权；仍需保存用途、字段和期限明确的 consent receipt；
- 画像不得推断职业、身份、政治、健康、宗教、财务等敏感属性；
- 关注只表示已关注，单次观看、低完播、时间集中和沉默不能自动解释成喜欢或讨厌；
- `search_candidates` 只使用 B站公开接口，不读取 Cookie、首页推荐或关注动态；
- `fetch_public_evidence` 不保存完整字幕到 Agent state，只保存受控摘要和证据版本；
- action history 不保存隐藏思维过程，只保存动作、参数摘要、结果码和短决策摘要；
- 正式画像、证据和运行数据继续使用 `0700/0600` 权限和现有删除边界。

## 需要产品负责人决定

- Agent 在线总 deadline 的正式值；建议在线 20 秒、离线 120 秒；
- 合法 Agent 画像是自动设为 active，还是先经过一次整体预览确认；建议自动 active、允许事后修正；
- 画像维护触发条件；建议首次导入立即运行，后续按新增批次或每周异步运行；
- 是否启用月度 full rebuild 校准长期累积漂移；建议影子运行验证后启用；
- 画像快照和派生证据的保留期限；
- Agent 搜索和深度证据获取允许使用的公开数据范围；
- 影子灰度达到哪些指标后切换为默认；
- 自然语言 `explicit_request` 无法在 deadline 内完成时，返回无结果还是接受确定性降级。

## 技术方案

### 1. 先做无行为变化的服务抽取

新增或等价实现：

- `RecommendationContextService`
  - 从 `ProductionRuntime.loadSourceContext/loadEffectiveContext` 抽取；
  - 返回有效画像、反馈、场景、内容池和输入版本。
- `CandidateRecallService`
  - 封装 `buildJointRecallSnapshot()`；
  - 继续使用 `realtime-hard-v2` 和六路召回。
- `SelectionGuard`
  - 统一执行候选成员关系、快照哈希、来源漂移、当前资格和 B站可用性检查。
- `DeliveryService`
  - 统一创建 delivery ledger、记录 selection、`shown` 和后续反馈；
  - 模型不能直接调用文件写入。
- `BehaviorEvidenceService`
  - 封装授权检查、观看历史与关注列表解析、去重、白名单投影和证据存储；
  - Agent 只能读取生成后的 evidence batch 或切片。
- `ProfileVersionService`
  - 统一 active pointer、base version、手动覆盖保护、快照、原子发布和回滚。

旧 `ProductionRuntime` 先改为调用这些服务，使用 characterization tests 保证结果不变。

### 2. Agent 契约

最小 state：

```json
{
  "goal": {
    "type": "profile_maintenance | recommendation",
    "subtype": "initial_bootstrap | incremental_refresh | full_rebuild | user_correction"
  },
  "profile": {
    "active_version": "",
    "summary": "",
    "protected_fields": []
  },
  "evidence_state": {},
  "recommendation_state": {},
  "action_history": [],
  "budget": {
    "steps_remaining": 8,
    "searches_remaining": 2,
    "reviews_remaining": 3,
    "deadline_at": ""
  }
}
```

允许的 action：

- `inspect_profile`
- `load_evidence_slice`
- `submit_evidence_decisions`
- `build_profile_context`
- `propose_profile_snapshot`
- `propose_profile_patch`
- `keep_profile_unchanged`
- `publish_profile`
- `compile_scene`
- `recall_candidates`
- `search_candidates`
- `fetch_public_evidence`
- `review_candidate`
- `select_candidate`
- `stop`

每次 Agent 只输出一个结构化 action。本地 Tool Registry 校验权限、参数、预算和
当前状态，执行后返回结构化 observation，再由 Agent 决定下一步。

### 3. 画像契约

初始画像不能只生成一段叙事，也不能只挂在 `profile_metadata`。新增
统一 `ProfileChangeSet`，初始化、增量、全量校准、用户修正和无变化使用同一契约：

```json
{
  "profile_id": "",
  "change_type": "initial | incremental | full_rebuild | correction | no_change",
  "base_profile_version": "",
  "source_snapshot_version": "",
  "evidence_watermark": "",
  "resulting_snapshot": {
    "semantic_profile": {
      "stable_interests": [],
      "recent_interests": [],
      "content_form_preferences": [],
      "exploration_tendencies": [],
      "creator_observations": [],
      "uncertainties": []
    },
    "recommendation_projection": {
      "long_term": {},
      "short_term": {},
      "consumption_preferences": {},
      "creator_affinity": [],
      "avoidance": [],
      "exploration": {}
    }
  },
  "operations": [],
  "evidence_refs": [],
  "confidence": {},
  "limitations": [],
  "generated_at": "",
  "valid_until": ""
}
```

- `resulting_snapshot.semantic_profile` 负责可读解释；
- `resulting_snapshot.recommendation_projection` 负责召回和排序；
- 二者都由 Agent 基于同一证据生成，本地代码不从标题关键词机械映射偏好；
- 本地代码校验词表、范围、证据引用、敏感推断、版本和手动覆盖；
- `initial/full_rebuild` 携带完整 resulting snapshot；`incremental/correction` 同时携带
  typed operations 和应用后的 resulting snapshot；`no_change` 必须保持版本内容不变；
- operations 可以新增、调整、降低置信度、标为近期或退休旧结论；
- 契约绑定 profile/evidence/filter/taxonomy/Agent runtime/model/provider 等版本；
- active pointer 只指向通过全部校验的 snapshot；
- 取消 ready preview 对推荐的隐式影响，采用明确的
  `shadow → active → superseded` 或 `rejected` 生命周期；
- 自动质量门至少检查契约、证据引用、敏感推断、base version、手动保护、画像突变和
  推荐回归；产品只批准是否启用这套自动采用机制，不逐份审批画像；
- 失败、漂移或无足够证据时保持上一版本。

### 4. Tool 边界

#### 画像 tools

| Tool | 实现来源 | Agent 权限 |
|---|---|---|
| `inspect_profile` | profile store + ready preview | 只读当前版本、摘要和受保护字段 |
| `load_evidence_slice` | behavior evidence + Phase E slices | 只读授权白名单事实 |
| `submit_evidence_decisions` | filter ledger validator | 提交 K/U/R/D，不直接删源证据 |
| `build_profile_context` | filtered preview request builder | 获取保留事实和统计，不写画像 |
| `propose_profile_snapshot` | `ProfileChangeSet(initial/full_rebuild)` | 必须绑定全部证据和来源快照 |
| `propose_profile_patch` | `ProfileChangeSet(incremental/correction)` | 必须绑定 base version |
| `keep_profile_unchanged` | 新增 no-change 契约 | 必须说明证据范围和不足 |
| `publish_profile` | ProfileVersionService | Agent 只能请求，本地验证后原子发布 |

#### 推荐 tools

| Tool | 实现来源 | Agent 权限 |
|---|---|---|
| `compile_scene` | 现有 scene compiler adapter | 仅自然语言临时场景 |
| `recall_candidates` | `buildJointRecallSnapshot()` | 只读合法快照 |
| `search_candidates` | 新增公开 B站搜索适配器 | 有次数、数量和字段白名单 |
| `fetch_public_evidence` | 新增公开证据适配器 | 只处理当前候选 |
| `review_candidate` | 现有 content review adapter | 最多 3 个，不直接提交内容池 |
| `select_candidate` | 现有 final selection + `SelectionGuard` | 只能选当前合法候选 |
| `stop` | 新增终止契约 | 返回明确 no-selection 原因 |

画像 tools 只在 `profile_maintenance` 目标中开放；推荐 tools 只在
`recommendation` 目标中开放。Agent 不能在推荐回合中偷偷修改长期画像。

### 5. 运行和恢复

```text
start(goal)
→ persist state
→ awaiting_agent_decision
→ validate action
→ execute one tool
→ persist observation
→ awaiting_agent_decision
→ select / stop / budget exhausted
```

- 每个 action 使用 `action_id` 幂等；
- action 重放内容不同则拒绝；
- 每一步保存校验和和上一快照；
- Runtime 不保存模型隐藏推理；
- 推荐预算耗尽时只能在当前合法快照内确定性降级或 no-selection；
- 画像预算耗尽、输出非法或证据不足时保持上一 active profile，不生成规则型替代画像。

### 6. 画像维护触发与生命周期

- 首次导入：用户提供观看历史和关注列表并完成授权后，立即启动
  `profile_maintenance/initial_bootstrap`；
- 增量导入：只处理上次 evidence watermark 之后的新事实；
- 关注变化：关注集合 hash 变化时作为关系增量触发，不自动解释为喜欢；
- 周期维护：有新增高价值证据时每周异步运行，无新增则不调用 Agent；
- 全量校准：可按月影子重建，与当前 active profile 比较 claim churn 和推荐回归后再采用；
- 明确反馈：积累到受控批次后触发维护，单次 `shown` 或沉默不触发；
- 用户修正：立即写入 protected manual layer，并异步让 Agent 在新边界下重分析；
- 删除/撤销：立即停止维护并删除相应证据、画像和队列派生物；
- active profile 变化后，TASK-020 队列标记 stale 并异步重建。

### 7. 双轨迁移

1. `phase_e_baseline` 与 `profile_agent_shadow` 使用同一去标识证据比较画像；
2. 比较稳定/近期结论、越界率、重复结论、证据引用和推荐投影差异；
3. 画像 Agent 达标后成为 active profile 生成器；
4. `legacy_workflow` 与 `recommendation_agent_shadow` 使用同一 active profile 比较推荐；
5. 推荐 Agent 达标后切换默认，旧链路保留一个版本窗口后归档。

不要直接继续扩展 `advanceAutomatic()`；新建 `CuratorAgentRuntime`，与旧 Runtime
共享抽出的确定性服务。

## 实施阶段

### 019-A：基线冻结和服务抽取

- [ ] 为 Phase E、画像 overlay、API、召回、终选和投递增加 characterization tests
- [ ] 抽取推荐服务、BehaviorEvidenceService 和 ProfileVersionService
- [ ] 修正 profile-curator 规格与代码对 BehaviorEvidenceBatch 输入边界的矛盾
- [ ] 将画像自动质量门与产品部署批准拆成两个明确层级
- [ ] 旧链路结果、反馈和错误码保持不变

### 019-B：Agent 契约和 Tool Registry

- [ ] Agent state/action/observation JSON Schema
- [ ] tool allowlist、参数校验和预算器
- [ ] action journal、幂等和恢复
- [ ] 非法动作与循环测试

### 019-C：画像生成和维护 Agent

- [ ] CuratorProfileSnapshot 与 typed ProfilePatch
- [ ] 接入 evidence slice、filter ledger、profile context、publish 和 no-change tools
- [ ] 初始画像、增量维护、用户修正、失败保留旧版本
- [ ] 画像语义与推荐投影一致性校验
- [ ] Phase E 对照集和真实授权数据影子验证

### 019-D：推荐 Agent

- [ ] 接入 compile、recall、review、select、stop
- [ ] 新增受限 search 和 public evidence tools
- [ ] 固定场景快速起步，自然语言场景按需编译
- [ ] 保留 SelectionGuard 和确定性降级

### 019-E：Hermes 与影子运行

- [ ] 更新 Skill 和最小 Agent prompt
- [ ] API feature flag 和 agent shadow
- [ ] 记录步骤、tool、错误码、延迟和成本，不记录隐藏推理
- [ ] 黄金集和真实 Hermes 冒烟

### 019-F：灰度和切换

- [ ] 3～7 天个人灰度
- [ ] 画像准确性、越界率、版本稳定性和修正保护复核
- [ ] 硬约束、推荐质量、fallback、延迟和成本复核
- [ ] 产品负责人批准默认切换
- [ ] 旧固定工作流进入限时回滚窗口

## 风险与降级

- 风险：Agent 为表现自主而过度搜索。
  - 处理：工具预算、deadline、候选数量和单轮成本硬上限。
- 风险：搜索结果绕过内容池标签和硬资格。
  - 处理：搜索结果必须标准化、取证、复审并进入临时候选快照后才能终选。
- 风险：Agent 选中非法或已漂移候选。
  - 处理：`SelectionGuard` 使用当前状态重算，Agent 不能覆盖结果。
- 风险：改造破坏现有投递和反馈。
  - 处理：先抽服务并冻结旧行为，再双轨影子切换。
- 风险：短期密集观看污染长期画像。
  - 处理：保留 Phase E 时间分布、K/U/R/D 和 stable/recent 证据要求。
- 风险：Agent 更新覆盖用户明确修正。
  - 处理：manual layer 最高优先级，patch 校验拒绝受保护字段。
- 风险：画像叙事正确但结构化投影与之矛盾。
  - 处理：增加跨字段一致性校验和画像黄金集；不一致不发布。
- 风险：维护失败导致画像消失。
  - 处理：active pointer 只在新版本完整通过后切换，失败继续使用旧版本。
- 回滚：feature flag 切回当前固定工作流；不回滚画像、反馈和内容池 Schema。

## 代码 QA

### 证据

```text
基线全量测试：281 passed / 0 failed（2026-07-29）
专项测试：待实现
Hermes 实机：待实现
影子灰度：待实现
```

## 完成检查

- [ ] Agent 对下一动作有真实控制权
- [ ] 用户只提供观看历史和关注列表即可生成 active profile
- [ ] Agent 能增量维护、no-change、降低置信度和回滚
- [ ] 画像可读语义与推荐投影通过一致性验证
- [ ] 用户手动修正、撤销和删除边界有效
- [ ] 所有硬约束仍由确定性代码执行
- [ ] 四种 Agent 路径通过自动化和实机验证
- [ ] 影子运行无用户状态副作用
- [ ] 无未处理 P0/P1
- [ ] 产品负责人批准默认切换
- [ ] 任务移入 `tasks/completed/`
