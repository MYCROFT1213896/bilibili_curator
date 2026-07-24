# 系统架构

## 逻辑数据流

`内容候选池 → 内容理解 → 推荐决策 → B站跳转 → 自动反馈 → 用户长期记忆 → 下一次推荐`

推荐决策同时参考：

1. 长期用户画像：稳定兴趣、内容形式偏好、负向偏好。
2. 当前场景：如睡前、通勤、专注或放松。
3. 近期变化：近期接受、跳过、看腻或新出现的兴趣。

## 目标架构 vNext

vNext 在现有确定性工具之上增加 Hermes 语义层。它是渐进式迁移目标，不表示下列节点已经全部实现：

```mermaid
flowchart TB
    SOURCE["B站公开来源与用户授权来源"] --> CLEAN["通用清洗与确定性粗筛"]
    CLEAN --> RAWPOOL[("总内容池")]
    RAWPOOL --> HC["Hermes 内容分析员"]
    HC --> TAGS["结构化内容标签与字段置信度"]
    TAGS --> TV["Schema 与词表校验"]
    TV --> POOL[("结构化总内容池")]

    SIGNAL["观看行为、反馈、对话与手动修正"] --> LEDGER[("用户证据账本")]
    LEDGER --> HP["Hermes 画像策展员"]
    HP --> PATCH["ProfilePatch"]
    PATCH --> PV["确定性校验、限幅与合并"]
    PV --> PROFILE[("结构化画像与摘要")]

    INPUT["用户对当前需求的简单描述"] --> HS["Hermes 场景编译器"]
    PROFILE --> HS
    HS --> SCENE["SceneSpec：硬约束与软偏好"]

    POOL --> FILTER["确定性场景硬过滤"]
    SCENE --> FILTER
    FILTER --> RECALL["画像与场景联合召回"]
    PROFILE --> RECALL
    RECALL --> WIDE["较宽候选集"]
    WIDE --> REVIEW["高价值低置信度内容按需复审"]
    REVIEW --> HR["Hermes 深度重排与终选"]
    HR --> GUARD{"选择是否合法"}
    GUARD -->|"是"| SHOW["默认推荐 1 个，最多 3 个"]
    GUARD -->|"否、超时或不可用"| FALLBACK["确定性回退"]
    FALLBACK --> SHOW
    SHOW --> SIGNAL
```

### Hermes 的四个受控角色

1. **内容分析员**：理解公开视频的主题、形式、节奏、使用条件、可听性和画面依赖；只输出结构化候选标签，不能绕过 Schema。
2. **画像策展员**：根据最小化证据解释偏好变化并提出 `ProfilePatch`；不能直接覆盖完整画像或用户手动设置。
3. **场景编译器**：把用户自然语言需求与当前画像编译为临时 `SceneSpec`；临时场景默认不写入长期偏好。
4. **终选策展员**：在确定性合格候选中深度重排并选择一个、最多三个；不能选择候选集外视频。

同一个 Hermes 可以承担四个角色，但每个角色必须使用独立的输入边界、提示词、输出 Schema、版本号和评价集，避免一次判断未经校验地扩散到后续阶段。

### 确定性底座保持不变

以下职责继续由仓库代码承担：

- 数据最小化、授权边界、去重、广告与失效内容处理。
- taxonomy、Schema、字段置信度和输出合法性校验。
- 场景硬约束、投递生命周期、反馈幂等、画像限幅和手动覆盖优先级。
- 请求账本、版本记录、超时、重试、缓存和降级。
- 最终候选合法性检查以及 Hermes 不可用时的确定性回退。

### 总内容池与场景候选池

总内容池只因通用原因移除内容，例如广告、失效、重复、Schema 无法恢复或明确的全局屏蔽。场景不匹配、当前画像不感兴趣或可听性不满足某个场景，不是永久删除总池内容的理由。

场景候选池是根据 `SceneSpec`、画像和反馈从总池生成的可重建视图，可以缓存但不能成为唯一内容真相。固定场景和自定义场景使用同一套结构与过滤接口。

### LangGraph 的边界

LangGraph 仅作为薄编排层，负责共享运行状态、节点顺序、条件路由、暂停恢复、超时重试和降级。现有 Node.js 模块继续作为可独立测试的确定性节点。Schema 和节点契约稳定前，不先用框架重写业务逻辑。

## 核心模块

- 采集层：B站公开 API、站内点击/回访、用户授权数据和手动导入等可替换适配器。
- 反馈事件层：统一记录 `user_id`、`video_id`、`event_type`、`timestamp`、`source`、`confidence`。
- 用户记忆层：保存可用于未来决策的偏好结论、来源、置信度和时效，而非仅堆积原始日志。
- 内容理解层：为候选视频提取主题、叙事形式、时长、节奏、刺激度等特征。
- 推荐层：在利用已知偏好与探索潜在兴趣间做可解释取舍。

## 可听性是一等需求

“有声音”不等于“可听”。本项目中的可听性指：用户不持续观看屏幕时，是否仍能理解主要内容并获得相对完整的体验。它必须与画面依赖分开判断：

- `listenability`：仅凭声音理解和消费内容的可行程度。
- `visual_dependency`：错过画面后损失关键信息的程度。
- 字幕、演示步骤、图表、画面笑点和“看这里/如图所示”等线索，都可能降低实际可听性。

可听性进入三条链路：

1. **内容理解**：规则先给出低成本粗判断；Hermes 对有潜力但置信度不足的内容做语义复审，必要时结合字幕、音频或章节信息交叉验证。
2. **场景生成**：固定场景和自定义场景都必须声明用户是否能看屏幕、最低可听性和最高画面依赖。Hermes 把用户的自然语言需求转换成这些结构化条件。
3. **推荐终选**：听觉优先场景先执行确定性门槛，再由 Hermes 在合格候选中判断声音体验、内容质量和用户偏好，默认推荐一个，最多三个。

总内容池不因“当前场景下不可听”而永久删除视频。明确不适合听觉场景的内容只退出相关场景候选池；证据不足或判断模糊的内容继续留在总池，但不得在严格听觉场景中仅凭猜测获得高排名。

字幕或音频不可用、Hermes 超时、输出不合法时，系统使用标题、简介、分区和已有粗标签降级。低置信度内容可以保留在总池，但在 `screen_availability: none` 等严格场景中应降权或暂不进入终选，并记录需要后续复审的原因。

## 韧性原则

浏览器自动化是可替换采集器。采集失败时，系统应使用站内点击/回访等较弱信号继续工作，并记录失败原因，不阻塞推荐流程。

## TASK-002 / TASK-003 内容供给与理解层

数据流如下：

`真实用户画像 + Scene Card → 分区计划器 → 热门/分区 API → rule-v1 粗标签 → 去重与 7 天合并 → llm-v1 增强 → schema 4.0 校验 → 原子替换 → 推荐核心`

- `category-mapping.mjs`：维护 13 个产品分区、B站父/子分区 ID 和主题映射。
- `profile-based-planner.mjs`：把全部用户画像和运行时 Scene Card 的 topics/content_types 合并为供给需求；通过 taxonomy 白名单反向匹配分区定义，再归一化配额。场景增删或偏好修改会在下一次更新自动生效，不包含 `scene_focus` 等场景 ID 特判。
- `bilibili-api-client.mjs`：封装热门、分区和视频详情接口；统一请求头、5 秒超时、3 次指数退避重试及错误分类。
- `rule-based-tagger.mjs`：把公开字段（含最长 2000 字的公开简介）转换为 schema 4.0 VideoItem，并标记 `needs_llm_enrichment: true`。
- `taxonomy.mjs`：topics、content_types、creator_styles 的单一规范词表，供 Prompt、schema、画像工具和测试共用。
- `llm-client.mjs`：OpenAI 端点使用 Responses strict JSON Schema 并设置 `store: false`；兼容端点可使用 Chat Completions JSON 输出。模型由 `OPENAI_MODEL` 配置，默认 `gpt-5.6-terra`；DeepSeek 批处理显式关闭思考模式并使用确定性温度，避免推理内容挤占结构化输出。
- `llm-enricher.mjs`：默认 15 条/批、4 并发，按视频 ID + 标题复用 7 天缓存；词表或 schema 不合格时逐条退回 rule-v1，并受调用次数、Token 和 2 美元成本硬预算约束。
- `content-pool-builder.mjs`：采集热门 100 条和画像/场景分区约 200 条，过滤短视频/广告、按 BVID 去重、合并 7 天内旧内容，再对最终 300–350 条候选批量增强。
- `update-content-pool.mjs`：提供 dry-run、单画像、备份、原子写入、回归验证和自动回滚；回归子进程不继承真实模型配置，确保测试离线且不会产生额外费用。
- `generate-user-profile.mjs`：读取用户手动导出的关注与收藏，显式确认后生成 `profile_real_user`；LLM 失败时使用本地保守规则，avoidance 只来自用户明确输入。
- `evaluate-video-tags.mjs`：使用带固定公开输入快照的 30 条黄金集按字段评分；配置模型时实时标注，rule-v1 基线为 49.3%，LLM 发布门槛为 >80%。

构建后的内容池必须达到 300 条发布门槛，最多保留 350 条。热门或部分分区失败时扩大可用分区配额补偿；全部 API 失败、有效数量不足、schema 不合格或回归测试失败时保留/恢复旧池。

内容标注只向 LLM 发送公开视频标题、UP 主、分区、时长、公开统计和粗标签。TASK-005 起，用户画像输入还可来自用户主动放入 `data/user-data/` 的观看历史；只提取视频 ID、标题、UP 主、分区、观看时间、时长、进度和收藏/点赞标记，不读取 Cookie、Token、UID、密码、私信、评论或弹幕。真实输入文件默认不进入 Git。

CLI 可从当前进程或项目根目录 `.env` 读取三个 LLM 白名单配置（沿用 `OPENAI_*` 命名，可指向兼容服务商）。未设置 `OPENAI_API_KEY`、API 超时/频控、输出越界或预算耗尽时，内容池继续使用 rule-v1。已有 llm-v1 标签在 7 天内且标题未变化时直接复用，避免重复付费。质量报告写入 `collection_summary.tagging_quality`，只包含公开样本与汇总指标。

## TASK-005 用户记忆层

数据流：

`观看历史 + 关注 + 收藏 → 最小化解析 → 15条/批语义标签（7天缓存/本地降级）→ 长期/短期权重 → 反馈增量 + 手动覆盖 → interest_weights → 推荐核心`

- `profile-schema.mjs`：Profile v3 迁移、校验和四层合成，v2 可无损迁移。
- `watch-history-parser.mjs`：兼容数组和常见容器格式；坏记录逐条跳过，只输出汇总警告。
- `profile-builder.mjs`：90天内权重 1.0、91–180天 0.5、180天以上 0.2；最近30天另建短期层；长期单次最大变化 0.09。
- `feedback-applier.mjs`：like `+0.05`、dislike `-0.15`，按当前反馈状态对账，避免重复累加；场景负反馈不修改全局层。
- `profile-store.mjs`：权限 `0600` 的原子写入、周快照、变化报告、0.5 断崖检测和个人数据删除。
- `profile-visualizer.mjs`：CLI 查看长期/短期差异、手动设权和添加回避项。

每周刷新失败、模型失败、字段解析失败或断崖检测失败时，旧画像继续服务推荐。调度安装器使用本机 launchd，每周日 00:00 运行，休眠错过后在唤醒时补跑。

## 待决技术问题

- 真实关注/收藏的长期更新频率，以及是否需要本地化模型替代外部 API。
- 后续是否把当前 JSON 文件存储替换为简单数据库；Profile v3 不依赖 Mem0。
- Hermes 四类角色的具体运行接口、成本预算和版本发布方式。
- 字幕、音频与章节信息的合规获取方式，以及无媒体数据时的复审降级。
- 较宽候选集的默认规模；先以 20～30 条作为实验范围，最终由延迟、成本和接受率决定。

## TASK-008 挽具推荐层

正式链路：

`prepare → 唯一资格判断 → 同一 eligible snapshot → Path B 简化 Top-10 → 真实 Hermes 终选 → record-selection → record-delivery(shown) → record-feedback；异常时使用同一请求中的 Path A baseline 回退`

- `recommender.mjs`：Path A 保留原五维加权行为作为故障回退；`evaluateEligibility` 是 A/B 唯一运行时资格真相源，quality、freshness、scene fit 子分导出供 Path B 复用。
- `path-b-pipeline.mjs`：只对共享 eligible snapshot 按 `scene_fit×0.60 + quality×0.30 + freshness×0.10` 排序；不包含 LLM 调用，不注入 Path A Top-1。
- `harness-service.mjs`：生成 200～400 字画像摘要、独立 Path B Top-10、Path A Top-1/Top-5、eligible hash、版本与降级信息。
- `request-ledger.mjs`：请求以 `wx`/0600 一次创建，后续 selection、delivery、feedback 以 JSONL 追加；按 event_id 幂等，不实现跨进程锁。
- `event-service.mjs`：负责候选合法性、匿名甲乙映射和状态边界；blind choice 与 shown 都不等于 accepted。
- `experiment-report.mjs`：生成不含 request_id、标题和画像摘要的汇总报告，执行 20 轮低分歧暂停、40 轮/4 周停止和批准后的 30 天清理门槛。
- `tools/harness-cli.mjs`：唯一 Hermes 集成入口；stdout 只输出 JSON，诊断写 stderr。现有 `update-pool` 保持独立，不重复实现。

2026-07-23 产品负责人选定 Path B 为默认路线，Path A 保留 3 个月作为故障回退；这是一项投入产出裁决，不代表完成统计证明。profile visualizer、scheduler 和 weekly refresh 均继续保留。仓库不在 Node.js 内模拟 Hermes；具体接入见 `docs/HERMES_SKILL_INTEGRATION.md`。
