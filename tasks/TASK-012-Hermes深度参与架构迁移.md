# TASK-012：Hermes 深度参与架构迁移

**状态**：COMPLETED

**负责人**：ChatGPT

**产品负责人**：人类

**创建日期**：2026-07-24

**开发分支**：`codex/hermes-deep-architecture`

**独立工作树**：`/Users/mac/Documents/bilibili-curator-agent-next`

> 后续路线变更（2026-07-25）：本任务中提到的 TASK-011 是阶段 5 当时的影子采用前置。产品负责人随后通过 ADR-008 取消该未实施任务，确认 Hermes 必须参与画像分析与维护，并改由 TASK-013～016 完成生产接线、真实数据启动、Skill 安装和灰度发布。本说明不改写 TASK-012 当时的验收事实。

## 目标

在保持现有确定性工具、隐私边界和回退能力的前提下，把 Hermes 从“只做最终选择”扩展为四个受控角色：

1. 内容分析员。
2. 画像策展员。
3. 场景编译器。
4. 终选策展员。

最终推荐链路应做到：

```text
结构化总内容池
→ Hermes 场景编译
→ 确定性硬过滤
→ 画像与场景联合召回
→ 可听性按需复审
→ Hermes 深度重排与终选
→ 合法性校验与确定性回退
→ 展示 1 个，最多 3 个
→ 反馈进入用户证据账本
```

## 已确认的产品决策

- 默认推荐一个，最多三个。
- 可听性是一等推荐条件，必须与画面依赖分开判断。
- 无屏幕场景的可听性和画面依赖是硬门槛，Hermes 无权绕过。
- 视频不因当前场景或当前画像不匹配而从总内容池永久删除。
- Hermes 可以参与多个阶段，但必须输出结构化结果并通过确定性校验。
- Hermes 不直接覆盖完整画像，只提出带证据和置信度的 `ProfilePatch`。
- 自定义场景由用户简单描述触发，Hermes 结合当前画像生成临时 `SceneSpec`。
- LangGraph 只做薄编排，在节点契约稳定后接入。
- 新架构必须渐进迁移，不进行一次性大重写。

## 阶段 0 实现审计快照

以下内容记录阶段 1 开始前的事实。第 1～3 项已在阶段 1 代码中修正；第 4～8 项仍属于后续阶段。

### 可以保留

- B站热门、分区和详情 API 客户端的重试、超时和错误分类。
- rule-v1 粗标签、LLM 批量增强、taxonomy 和 VideoItem Schema。
- Profile v3、反馈幂等、手动覆盖、原子存储和画像摘要。
- Scene Card 基础结构和场景化过滤器。
- Path B 挽具、请求账本、选择合法性检查、delivery/feedback 分离和回退。
- 现有测试、标签黄金集和去标识实验报告。

### 必须先修正

1. `content-pool-builder.mjs` 当前把各场景候选取并集后写回正式内容池，不符合“总池是长期内容真相”的新边界。
2. `evaluateEligibility` 当前没有执行可听性、画面依赖、场景排除、时长和最低质量等实时场景硬约束。
3. Hermes `prepare` 当前没有传入构建期生成的 `candidatesByScene`，因此构建期过滤不能视为实时硬约束保证。
4. 当前只有四张固定 Scene Card，没有自然语言自定义场景编译接口。
5. 当前 Hermes 只消费 200～400 字画像摘要并从 Path B Top-10 终选，没有内容标注或画像补丁接口。
6. 当前 Path B 的简化排序只使用场景匹配、质量和新鲜度；画像主要留到 Hermes 终选，没有显式的画像与场景联合召回。
7. 字幕、音频或章节级可听性复审尚未实现。
8. 当前项目没有 LangChain/LangGraph 依赖或状态图。

## 阶段 1 实施记录（2026-07-24）

已实现：

1. `content-pool-builder.mjs` 只以通用清洗、去重、7 天保留期和 300～350 条容量控制决定正式 `pool.items`；不再把 `candidatesByScene` 并集写回总池。
2. 构建期场景候选成为不落盘、可重建缓存；`scene-aware-filter.mjs` 复用 `evaluateEligibility`，额外的 `scene_fit_score` 只缩小缓存，不构成第二套实时资格规则。
3. 新增默认资格策略 `realtime-hard-v2`，统一执行：
   - 内容可用性、广告和普通视频类型；
   - `blocked_creators`、dislike、not_fit_scene、saved 和 skip 抑制；
   - 场景时长、排除主题、排除内容类型和最低质量；
   - `screen_availability: none` 时的最低可听性、最高画面依赖，以及两字段必须为 `known` 的复审门槛。
4. `prepareRecommendation` 只从同一 eligible snapshot 生成 Path A、Path B、Hermes Top-10 和 Path A 回退；响应与账本记录 `policy_version`。
5. `tools/harness-cli.mjs` 与 `demo/cli.mjs` 支持 `--eligibility-mode realtime-hard-v2|legacy-v1`，也支持 `BILIBILI_CURATOR_ELIGIBILITY_MODE`。`legacy-v1` 会输出明确警告，只用于迁移兼容。
6. TASK-008 冻结测试显式使用 `legacy-v1`，证明旧 Path A/Path B 仍可复现；新增 TASK-012 反例测试证明严格模式不会把候选外、低置信度或硬约束违规内容交给 Hermes 或回退路径。

自动化证据：

- `npm test`：212/212 通过，13 个 suite，0 失败。
- `npm run test:coverage`：总行覆盖率 94.46%；`recommender.mjs` 96.48%；`task-012-stage1.test.mjs` 100%。
- 受控无屏幕夹具中，Path A、Path B、Hermes 候选和回退硬约束违规数为 0。
- 总池边界测试证明 300 条均不适合固定场景的视频仍全部保留在正式池，场景缓存可以为空。

Hermes 实机验收：

- 2026-07-24 已在隔离的 `BILIBILI_CURATOR_STATE_DIR` / `BILIBILI_CURATOR_HARNESS_DIR` 上完成 5 项 19 点验证并全绿。
- 严格模式覆盖四个场景共 12/12；`legacy-v1` 兼容、空池降级、损坏数据回退和非法终选拦截均符合预期。
- 阶段 1 验收完毕，产品负责人批准进入阶段 2。

仍需后续处理的非阻塞事项：

- 当前 350 条真实池在严格模式下只有通勤 17 条合格；睡前、专注和电台均为 0。硬门槛没有放宽，阶段 4 需通过可听性复审和供给改善补足候选。
- `npm audit --omit=dev` 报告现有 `@huggingface/transformers → sharp` 链路有 2 个 high，当前无可用自动修复；该依赖风险不是阶段 1 引入，需另行评估升级或隔离使用范围。

## 阶段 2 实施记录（2026-07-24）

已实现：

1. 新增 `src/hermes-contracts/`，交付可序列化且深度冻结的 `ContentAnalysisPatch`、`ProfilePatch`、`SceneSpec`、`FinalSelection` 和 `RecommendationState` JSON Schema `1.0`。
2. 五类契约共同记录生成 runtime、角色、提示词版本、输入证据引用、字段置信度、生成时间、有效期、降级原因和复审原因；证据引用只保存白名单类型和版本，不携带原始证据正文。
3. 运行时校验在 JSON 结构之外继续检查词表、时间和证据关系、画像 `0.09` 限幅、场景软硬冲突与权重和、候选快照哈希及候选成员关系。
4. 外部结果必须声明 `runtime: hermes`，并可绑定调用方预期的提示词版本；Hermes 不能冒充 `deterministic` 降级器绕过空补丁限制。
5. 五类确定性降级分别为：保留现有内容标签、保持画像不变、固定 Scene Card 或请求用户补充、候选集内确定性首选或不推荐、重建最小安全状态。
6. 隐私闸门拒绝密钥、Cookie、完整观看历史和敏感属性推断字段；校验错误只返回路径和稳定错误码，不复制非法值到普通日志。

自动化证据：

- `node tools/hermes-contract-smoke.mjs`：七项检查全部为 `true`，stdout 只有一行 JSON。
- `npm run test:task012-stage2`：11/11 通过。
- `npm test`：223/223 通过，13 个 suite，0 失败。
- `npm run test:coverage`：总行覆盖率 94.50%；契约 Schema 100%、降级器 93.69%、运行时校验器 84.46%、阶段 2 专项测试文件 100%。
- 缺字段、额外字段、词表外、画像越限、候选集外、候选哈希不一致、伪造 runtime 和旧提示词版本均被自动化反例拦截。
- 契约规格：`docs/specs/hermes-node-contracts.md`；第二轮复审：`tasks/TASK-012-STAGE2-QA-REPORT.md`。

Hermes 实机验收：

- 2026-07-24 产品负责人确认阶段 2 契约验证通过，批准进入阶段 3。
- 阶段 2 只定义节点契约，没有把后续业务节点或 LangGraph 冒充为已完成能力。

## 阶段 3 实施记录（2026-07-24）

已实现：

1. 新增 `src/scene-compiler/`，把用户当前描述、最小化画像摘要、固定 Scene Card 和合法枚举编译请求绑定到阶段 2 `SceneSpec` Schema。
2. 仓库不调用或模拟 Hermes；`tools/scene-compiler-cli.mjs` 提供 prepare/resolve JSON 文件边界，真实 Hermes 负责生成结构化输出。
3. 请求最长有效 30 分钟；输出必须绑定场景 ID、提示词版本、用户/画像证据、证据来源元数据和请求时效。
4. 未说明屏幕条件时只允许 `none` 或 `occasional` 并保留引用用户描述的 assumption；明确无屏幕或偶尔看时禁止放宽。
5. `sceneSpecToSceneCard()` 把临时 SceneSpec 适配为现有 Scene Card，固定场景和自定义场景共用 `recommendForScene()`、`evaluateEligibility()` 与 `realtime-hard-v2`。
6. 成功和降级都固定 `persist_to_profile:false`；模块不接收 Profile Store，也不写画像、反馈状态或正式账本。
7. Hermes 不可用或输出非法时，只能使用请求显式指定的固定 Scene Card；没有合法固定回退时请求用户补充屏幕条件。

自动化证据：

- `npm run smoke:task012-stage3`：八项检查全部为 `true`，stdout 只有一行 JSON。
- `npm run test:task012-stage3`：9/9 通过。
- `npm run test:task012-stage2`：11/11 继续通过。
- `npm test`：232/232 通过，13 个 suite，0 失败。
- `npm run test:coverage`：总行覆盖率 94.55%；Scene Compiler 行覆盖率 92.80%、函数覆盖率 97.50%、阶段 3 专项测试文件行覆盖率 100%。
- 规格：`docs/specs/scene-compiler.md`；第二轮复核：`tasks/TASK-012-STAGE3-QA-REPORT.md`。

Hermes 实机验收：

- Hermes 已使用去标识固定夹具验证代表性自定义场景、明确无屏幕、固定场景回退和不落盘边界。
- 产品负责人确认阶段 3 实机验收通过并批准进入阶段 4。

## 阶段 4 实施记录（2026-07-24）

已实现：

1. 新增 `src/content-review/`，把低成本规则粗标、Hermes 元数据复审和严格无屏幕候选的按需深度复审分为三层。
2. `buildContentAnalysisRequest()` 只输出公开视频白名单字段、粗标签、合法词表和最多三项去标识公开摘要，不接收原始音频、完整字幕、画像或观看历史。
3. 元数据复审不能把 `listenability` 或 `visual_dependency` 标为 `known`；深度复审至少需要一项公开字幕、音频或章节摘要，且关键字段 `known` 必须逐字段引用深度证据。
4. Hermes 输出绑定视频内容版本、提示词版本、全部证据原始引用、合法场景、请求期限和结果有效期；合法补丁写为 `hermes-v1` 后仍通过 VideoItem Schema 和统一 `realtime-hard-v2`。
5. `planDeepContentReviews()` 只路由高价值、关键字段低置信度、严格无屏幕场景待复审的内容；其他硬约束已淘汰的内容不消耗预算，默认每轮最多 20 条。
6. 缓存键绑定视频内容、提示词和证据版本，最长有效 30 天。模块只返回 `cache_entry`，不默认持久化或选择保留目录。
7. 证据不可用、预算耗尽、Hermes 超时、输出非法或缓存失效都保留原标签，`blocks_pool_publication:false`；不会阻塞总池或放宽严格听觉门槛。
8. 新增 `tools/content-review-cli.mjs` 的 `prepare/resolve/plan`、八类去标识固定评价集、两个实机夹具和阶段 4 冒烟工具。

自动化证据：

- `npm run smoke:task012-stage4`：八项检查全部为 `true`，stdout 只有一行 JSON。
- `npm run test:task012-stage4`：10/10 通过。
- `npm run test:task012-stage2`：11/11 继续通过；`npm run test:task012-stage3`：9/9 继续通过。
- `npm test`：242/242 通过，13 个 suite，0 失败。
- `npm run test:coverage`：总行覆盖率 94.40%；内容复审核心行覆盖率 90.45%、函数覆盖率 95.89%、阶段 4 专项测试文件行覆盖率 100%。
- 固定八类去标识反例覆盖软件教程、图表讲解、游戏、视觉短片、播客、访谈、地图纪录片和环境音；严格听觉场景的“必须看画面”违规率为 0。
- 规格：`docs/specs/content-review.md`；代码 QA 报告：`tasks/TASK-012-STAGE4-QA-REPORT.md`。

Hermes 实机验收：

- 2026-07-24 已在隔离临时目录完成受控夹具验收，三个场景全部通过：
  1. 人声对谈（stage4-controlled-audio）→ `accepted:true`, `eligible:true`，listenability=very_high, visual_dependency=very_low，放行。
  2. 软件教程（stage4-controlled-must-look）→ `accepted:true`, `eligible:false`（listenability_below_minimum），listenability=very_low, visual_dependency=very_high，被同一 `realtime-hard-v2` 拒绝。
  3. 同版本缓存复用 → `accepted:true`, `source:cache`，无需重新调用 Hermes。
  4. Hermes 不可用 → `accepted:false`, `source:existing_tags_fallback`, `fallback_action:keep_existing_tags`, `blocks_pool_publication:false`，保留旧标签不阻塞总池。
- 所有临时请求和输出只在 `/tmp/task012-stage4.*`，没有新增正式内容池、画像、反馈状态或 Hermes 账本写入。
- 产品负责人于 2026-07-24 确认阶段 4 验收通过并批准进入阶段 5。

## 分阶段实施

### 阶段 0：锁定架构和迁移边界

交付：

- 更新 `docs/ARCHITECTURE.md`。
- 新增 ADR-006、ADR-007。
- 建立本任务卡。
- 明确主分支、独立 worktree、数据隔离和提交策略。

完成标准：

- 目标架构明确区分“已实现”和“迁移目标”。
- 每个 Hermes 角色都有输入、输出和禁止事项。
- 后续阶段的依赖和验收顺序确定。

### 阶段 1：修正总池与实时硬约束

目标：

- 总内容池只执行通用清洗，不再被现有场景集合永久裁剪。
- 场景候选池成为按请求生成或可重建缓存的视图。
- 所有实时路径共用唯一硬约束资格函数。

至少覆盖：

- 可听性和画面依赖。
- 场景时长。
- 排除主题和内容类型。
- 最低质量。
- 内容可用性、广告、全局屏蔽和用户反馈状态。

完成标准：

- `screen_availability: none` 场景的硬约束违规测试为 0。
- Path A、Path B、Hermes 候选和回退路径使用相同资格结果。
- 不适合四个固定场景的视频仍可保留在总内容池。
- 旧 Path B 可通过功能开关继续运行。

### 阶段 2：定义 Hermes 节点契约

交付结构：

- `ContentAnalysisPatch`
- `ProfilePatch`
- `SceneSpec`
- `FinalSelection`
- 共享运行状态 `RecommendationState`

共同字段：

- Schema 版本。
- 生成角色和提示词版本。
- 输入证据引用。
- 字段置信度。
- 生成时间和有效期。
- 降级与复审原因。

完成标准：

- 非法、缺字段、词表外和候选集外输出 100% 被拒绝。
- 每种输出都有确定性降级。
- 不把密钥、Cookie、完整观看历史或敏感推断写入普通提示词和日志。

### 阶段 3：Hermes 场景编译器

输入：

- 用户当前需求的简单描述。
- 最小化画像摘要。
- 固定场景模板和合法枚举。

输出：

- 临时 `SceneSpec`，包含屏幕可用性、注意力、目标、时长、最低可听性、最高画面依赖、情绪强度、硬排除和软偏好。

完成标准：

- 固定场景与自定义场景使用同一过滤接口。
- 未说明屏幕条件时保守推断并保留理由。
- 临时场景不自动写入长期画像。
- Hermes 不可用时可回退到固定 Scene Card 或要求用户补充一句描述。

### 阶段 4：Hermes 内容分析与可听性复审

第一层：

- 复用现有规则和公开视频字段进行低成本粗标。

第二层：

- Hermes 输出主题、形式、节奏、使用条件、可听性、画面依赖和字段置信度。

第三层：

- 只对高价值、低置信度、严格无屏幕场景候选按需结合公开字幕、音频、章节或摘要复审。

完成标准：

- 固定去标识评价集覆盖可听性和画面依赖关键反例。
- 严格听觉场景中“必须看画面”违规率为 0。
- 媒体不可用、超时和预算耗尽时不阻塞总池发布。
- 深度复审结果按视频版本缓存。

前置产品决定：

- 字幕、音频和章节信息的获取方式、授权范围、保留时间和成本预算。

### 阶段 5：Hermes 画像策展员

输入：

- 聚合后的观看、收藏、关注、反馈和用户手动修正证据。

输出：

- `ProfilePatch`，包含建议变化、证据、置信度、作用范围、有效期和解释。

确定性合并规则：

- 手动覆盖优先。
- 长期权重保留单次变化上限。
- 场景反馈不污染全局偏好。
- 敏感属性和强负向结论不得从沉默推断。
- 所有补丁可审计、撤销和重放。

完成标准：

- 先完成 TASK-011 阶段 1 的画像质量基线。
- AI 方案在同一评价集上明显优于规则基线后才进入正式刷新。
- 未经产品负责人另行批准，不向外部服务发送完整观看历史。

阶段 5 影子实现记录（2026-07-24）：

1. 新增 `src/profile-curator/`，只消费 Profile v3 最小摘要与最多 12 项聚合证据，仓库不读取完整观看历史或正式反馈账本。
2. `ProfilePatch` 绑定画像 ID/版本、提示词、全部证据引用、合法场景/创作者、30 分钟响应窗口和最长 7 天有效期。
3. 确定性合并执行长期权重 `0.09` 限幅、手动覆盖优先、场景/全局回避隔离和 taxonomy 校验；沉默不能形成负向兴趣，降低已有创作者亲和与全局回避都需要明确证据。
4. 每个补丁生成稳定 ID 和字段级审计，支持幂等、撤销和相同基础版本重放；补丁后画像发生新变化时拒绝旧撤销，避免覆盖新状态。
5. `tools/profile-curator-cli.mjs` 提供 prepare/resolve/evaluate/revert JSON 文件边界，不调用模型，不写正式画像、反馈状态或 Hermes 账本。
6. 固定合成评价集的规则基线为 `0.3333`，受控理想补丁为 `1.0`、禁止操作违规为 `0`；该结果只证明工程评价工具，不是 TASK-011 真实画像基线。
7. 正式采用闸门要求 TASK-011 真实基线、同一评价集、候选至少 `0.80`、提升至少 `0.10` 和产品批准同时满足。当前闸门关闭，即使全部满足也只返回 `approved_preview`，没有正式写入入口。
8. 九项安全冒烟、阶段 5 专项 `10/10`、阶段 2 回归 `11/11` 和全量 `252/252` 已通过；总行覆盖率 `94.36%`，画像策展核心函数覆盖率 `93.67%`。
9. 规格：`docs/specs/profile-curator.md`；代码 QA 报告：`tasks/TASK-012-STAGE5-QA-REPORT.md`；Hermes 实机步骤：`docs/HERMES_SKILL_INTEGRATION.md` 第 9 节。

Hermes 实机验收：

- 2026-07-25，Hermes 已完成九项核心检查和 prepare→resolve→evaluate→revert 完整链路；真实 `ProfilePatch`、手动覆盖、场景/全局隔离、撤销、不可用降级和不落盘边界均通过。
- 产品负责人确认阶段 5 影子链路验收通过并批准进入阶段 6。
- 本次验收不代表“正式画像刷新已启用”；仍需 TASK-011 真实基线和产品负责人另行批准。

### 阶段 6：联合召回与 Hermes 终选

召回通道：

- 当前场景匹配。
- 长期画像兴趣。
- 近期变化。
- 创作者亲和。
- 适度探索。
- 用户明确要求。

流程：

- 各通道召回后去重并保留来源理由。
- 初始实验范围为 20～30 条，不提前写死最终数量。
- Hermes 在合法候选内重排并选择一个、最多三个。

完成标准：

- 硬约束违规率为 0。
- 记录候选覆盖率、终选接受率、换一个率、播放行为、延迟、成本和回退率。
- Hermes 非法输出、超时或候选失效时确定性回退成功率为 100%。

阶段 6 代码实现记录（2026-07-25）：

1. 新增 `src/joint-curation/`。六个召回通道全部只从 `recommendForScene(..., realtime-hard-v2)` 的同一 eligible snapshot 取候选；结果去重，并保留命中的全部通道、可读理由和配额保护来源。
2. 候选目标允许 20～30 条，默认 24 条。受控 36 条合法池稳定输出 24 条，六个通道均有覆盖，硬约束违规数为 `0`；合法内容不足时返回实际数量，不用违规内容凑数。
3. `buildJointCurationRequest()` 只向 Hermes 暴露最小场景、200～400 字画像摘要、本轮明确要求和最多 30 条公开候选，绑定 request ID、提示词、五类输入版本、候选顺序哈希、证据和 30 分钟时效。
4. `validateFinalSelection()` 新增 request ID 上下文绑定；阶段 6 校验继续要求每个选择同时携带候选与快照证据，并逐项核对证据元数据，候选越界、请求串线、错误哈希和缺证据均被拒绝。
5. resolve 时必须重算当前快照。输入或候选漂移、Hermes 非法/不可用、请求超时或结果过期时，只使用当前合法快照的确定性首选；当前为空则返回 `no_selection`，不复用已失效候选。
6. 指标模块记录候选覆盖率、终选数量、shown/accepted/switch_requested/played、延迟、成本、回退与硬约束违规；事件按 ID 幂等，汇总只输出去标识聚合数据。
7. `tools/joint-curation-cli.mjs` 提供 fixture/prepare/resolve/record-outcome/report JSON 边界；模块和 CLI 均固定不写正式画像、反馈状态或 TASK-008 账本。
8. `npm run smoke:task012-stage6` 通过；专项 `11/11`、阶段 2 回归 `11/11`、全量 `263/263` 通过。总行覆盖率 `94.36%`，联合召回核心函数覆盖率 `97.73%`。
9. 规格：`docs/specs/joint-curation.md`；代码 QA 报告：`tasks/TASK-012-STAGE6-QA-REPORT.md`；Hermes 实机步骤：`docs/HERMES_SKILL_INTEGRATION.md` 第 10 节。

Hermes 实机验收：

- 2026-07-25，产品负责人确认阶段 6 已通过 Hermes 实机验收：合法终选、候选越界拦截、候选漂移后的当前快照回退、指标输出和正式数据不落盘均符合验收门槛。
- 产品负责人批准阶段 6 完成并进入阶段 7。

### 阶段 7：LangGraph 薄编排与 Loop Engineering

LangGraph 负责：

- 共享状态与节点路由。
- 低置信度复审条件。
- 超时、重试、暂停恢复和降级。
- 节点级版本、延迟、成本和错误记录。

Loop Engineering 负责：

- 固定评价集。
- 提示词和规则版本化。
- 阶段级质量指标。
- 变更前后回归对比。
- 达不到门槛时回退上一版本。

完成标准：

- 现有 Node.js 工具可以脱离 LangGraph 单独测试。
- 编排层失败不破坏画像、反馈账本或总内容池。
- 新旧链路可在同一输入快照上进行影子比较。

阶段 7 代码实现记录（2026-07-25）：

1. 新增 `src/orchestration/` 并固定使用真实 `@langchain/langgraph@1.4.8`。LangGraph 只承载共享 `RecommendationState`、节点顺序、条件路由、暂停恢复和运行观测；阶段 2～6 的业务模块没有迁入框架，也仍可单独导入测试。
2. 图固定执行 `scene_compiler → profile_curator → hard_filter → [按需 content_analyst] → recall → [可选 approval_gate] → final_curator`。只有低置信度候选非空且复审预算大于 0 时才进入内容复审。
3. 各节点支持 1～60000 ms 超时、1～3 次最大尝试、`AbortSignal`、稳定错误码和无副作用降级。硬过滤不可用时合法集降为空并终止；内容复审失败保留旧标签；召回和终选失败只在当前合法候选内回退。
4. 终选前暂停使用真实 LangGraph `interrupt()` 和 `Command({resume:{approved}})`；当前 `MemorySaver` 只承诺同一进程内恢复，未冒充跨进程生产 checkpoint。
5. 每个节点记录提示词/规则版本、状态、尝试次数、开始/完成时间、延迟、可选成本、是否降级和错误码；无真实模型成本时保持 `null`。
6. 新增 `data/evaluation/orchestration-golden-set.json`，固定覆盖正常、条件复审、重试、内容超时、终选失败、硬过滤失败和暂停恢复七类去标识路径。默认闸门为通过率 `100%`、硬约束违规 `0`、降级成功率 `100%` 且不允许已通过 case 回归。
7. `compareWorkflowEvaluations()` 强制同评价集哈希和逐 case 输入快照哈希；候选未过门槛或未获批准时，`chooseWorkflowVersion()` 返回上一版本。该函数只作决策，不改生产文件。
8. `compareRecommendationPaths()` 让旧 `path-b-simple-v1` 和新联合召回只在同一个 `realtime-hard-v2` eligible snapshot 上比较候选数量、覆盖和交集，并固定声明 `quality_claim:"none"`。
9. 编排状态和 CLI 固定不写正式画像、反馈状态、总内容池或 TASK-008 账本；当前不持久化 checkpoint、请求或指标。生产持久化仍需另行批准目录、权限、保留期和删除机制。
10. `npm run smoke:task012-stage7`、专项 `20/20`、全量 `283/283` 均通过。总行覆盖率 `94.18%`，workflow 行覆盖率 `90.47%`，Loop Engineering 行覆盖率 `92.12%`。
11. 规格：`docs/specs/orchestration-loop.md`；代码 QA 报告：`tasks/TASK-012-STAGE7-QA-REPORT.md`；Hermes 实机步骤：`docs/HERMES_SKILL_INTEGRATION.md` 第 11 节。

Hermes 实机验收：

- 2026-07-25，产品负责人确认 Hermes 已完成阶段 7 实机测试，真实本机依赖、条件路由、超时重试、暂停恢复、同快照比较、版本回退和不落盘验证通过。
- 阶段 7 验收完成，TASK-012 转为 `COMPLETED`。阶段 5 在本任务结束时仍保持正式画像刷新关闭；后续产品路线变更见文件顶部说明和 ADR-008。

## 数据隔离

新工作树开发期间：

- 不直接写入主工作树的 `data/`、正式反馈状态或 Hermes 正式账本。
- 使用独立的 `BILIBILI_CURATOR_STATE_DIR`。
- 使用独立的 `BILIBILI_CURATOR_HARNESS_DIR`。
- 真实画像、观看历史和授权数据不复制进测试夹具。
- `.env`、密钥、Cookie 和个人数据不提交 Git。

## 提交与合并策略

- 每个阶段独立提交，不把全部迁移压成一个大提交。
- 阶段 1 正确性修复先于 Hermes 扩展和 LangGraph。
- 每个新能力默认通过功能开关或独立入口接入。
- 每阶段完成自动测试和 Hermes 实机验证后，才由产品负责人决定是否合入 `main`。
- 主分支在迁移期间保持当前 Path B 可运行。

## 全局完成标准

- 默认推荐一个，最多三个。
- 总内容池与场景候选池边界正确。
- 所有实时路径共用确定性硬约束。
- 可听性在严格无屏幕场景中得到端到端保证。
- Hermes 四个角色均有结构化输出、校验、版本和降级。
- 用户画像更新可解释、可撤销且不扩大未授权数据范围。
- 新链路有固定评价集、回归测试、成本和延迟报告。
- Hermes 在实机完成代表性固定场景和自定义场景验证。

## 当前进度

- [x] 创建独立 worktree 和开发分支。
- [x] 阶段 0：目标架构、可听性决策和迁移任务卡。
- [x] 阶段 1：总池边界、实时硬约束和 Hermes 隔离实机验收。
- [x] 阶段 2：节点契约、自动化 QA 和 Hermes 实机验收。
- [x] 阶段 3：场景编译器、自动化 QA 和 Hermes 实机验收。
- [x] 阶段 4：内容分析与可听性复审代码、自动化 QA 和 Hermes 实机验收已通过。
- [x] 阶段 5：画像策展员影子代码、自动化 QA 与 Hermes 实机验收已通过；正式刷新闸门保持关闭。
- [x] 阶段 6：联合召回、Hermes 终选、自动化 QA 与实机验收已通过。
- [x] 阶段 7：LangGraph、评价闭环、自动化 QA 与 Hermes 实机验收已通过。
