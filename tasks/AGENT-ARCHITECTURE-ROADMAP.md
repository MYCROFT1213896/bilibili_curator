# 轻量策展 Agent 架构路线图

> **已被 TASK-022 吸收。** 本路线图只保留早期问题背景，不再单独排期，也不得用于恢复
> 仓库内 Agent Runtime、通用 Tool Registry、Packet/MCP 或旧画像语义层。

**状态**：SUPERSEDED（由 TASK-022 吸收）
**创建日期**：2026-07-29

## 1. 目标

把当前六节点固定 AI 工作流改造成一个受约束的单 Agent：

- 用户提供已授权的 B站观看历史和关注列表后，Agent 自主生成初始用户画像；
- Agent 根据新增行为、明确反馈和用户修正持续维护画像，可以更新或判断无需变化；
- Agent 根据目标和观察自主决定是否召回、搜索、补证据、复审、终选或停止；
- 本地代码继续负责授权、硬过滤、候选成员关系、版本、幂等、投递和降级；
- 在线推荐不依赖多 Agent 协作；
- 第二阶段使用同一 Agent 和同一硬约束为每个用户画像、每个场景预生成推荐队列；
- 常规固定场景请求优先从队列快速投递，队列不适用时才进入在线 Agent。

## 2. 当前基线

当前 `ProductionRuntime` 按固定顺序推进：

```text
scene_compiler
→ profile_curator
→ hard_filter
→ content_analyst
→ recall
→ final_curator
```

`Hermes` 只执行控制器下发的 `next_action`。它不能自主决定下一工具、改变搜索或
复审预算、再次召回或提前结束。固定场景的本机 API 还会向 `final_curator` 提交
空输出并使用确定性降级结果，因此当前 API 热路径不是 Agent 终选。

现有 Phase E 画像链路已经由 Hermes 对观看历史和关注关系执行语义去噪与完整画像
分析，但切片、过滤、单次画像、预览和初始化的顺序仍由 CLI 固定。当前
`InitialProfileInsight` 主要作为可读卷宗挂载到画像元数据；要让 Agent 真正维护推荐
画像，还需要提供一个绑定证据和旧版本、可直接供推荐消费的结构化画像契约。

可复用的生产资产：

- `src/data-readiness/`：授权、白名单事实、行为证据、过滤账本和画像预览；
- `src/profile-curator/`：受控画像补丁、版本绑定、手动覆盖保护和撤销；
- `src/recommendation-core/`：`realtime-hard-v2` 唯一资格判断；
- `src/joint-curation/`：六路召回、候选快照和终选约束；
- `src/content-review/`：按需内容复审；
- `src/hermes-contracts/`：Schema、隐私检查和确定性降级；
- `src/production-runtime/`：持久状态、锁、校验和和恢复；
- `src/api/`：本机 API、请求幂等和投递前可用性检查；
- `src/user-memory/` 与 `src/harness/`：画像、反馈和投递账本。

## 3. 目标架构

```text
用户目标
   ↓
CuratorAgent
   ├─ goal=profile_maintenance
   │    initial_bootstrap：授权行为证据 → 去噪/归纳 → ProfileChangeSet
   │    incremental/full_rebuild/correction：当前画像 + 新证据 → 更新或 no_change
   ├─ goal=recommendation
   │    召回/搜索/取证/复审 → select / stop
   └─ goal=queue_generation（TASK-020）
        为 profile × scene 生成候选草案
             ↓
本地确定性边界
授权 / Schema / 版本 / 手动覆盖 / 硬资格 / 可用性 / 幂等 / 原子写入
```

四种目标模式使用同一个 Agent Runtime 和 Tool Registry，不创建多个相互对话的
Agent。画像维护异步运行，推荐热路径只读取当前 active profile。

### Agent 可以决定

- 哪些行为证据能够支撑长期、近期、内容形式、探索或创作者偏好；
- 是否需要继续查看证据切片，当前证据是否足够形成画像；
- 新增行为是否值得更新画像、降低旧结论置信度，或保持 `no_change`；
- 哪些结论应为稳定、近期、临时或不确定；
- 是否已有足够候选；
- 是否搜索新候选；
- 是否需要补充公开证据；
- 复审哪些候选、何时停止复审；
- 继续熟悉主题还是增加探索；
- 从合法候选中选择一个，或明确不推荐。

### Agent 不可以决定

- 绕过数据授权、字段白名单、用户隔离、保留期限和删除要求；
- 从未提供的行为推断职业、身份、健康、政治等敏感属性；
- 覆盖用户手动偏好、明确回避项或已撤销的数据；
- 绕过重复、时长、黑名单、可用性和无屏幕场景门槛；
- 推荐工具没有返回的视频；
- 直接编辑画像、内容池、反馈、队列或部署闸门；
- 把展示等同于播放或喜欢；
- 无限搜索、无限复审或扩大个人数据权限；
- 将非法、超时或候选集外结果标记为 Agent 成功。

## 4. 两个实施任务

### TASK-019：轻量单 Agent 与用户画像运行时

先实现通用 `observe → decide → act → observe` 循环，再接入画像生成、画像维护和
推荐三种目标模式。现有 Phase E 和固定推荐工作流分别作为对照基线，新旧双轨影子
比较，稳定后才切换。

### TASK-020：场景推荐队列与自动预生成

使用 TASK-019 的同一 Agent tools 离线生成队列草案。在线请求只领取队首、按当前
状态重新执行硬资格和可用性检查，再创建正式投递记录。队列不复制推荐算法。

## 5. 核心数据流

### 初始画像

```text
用户提供观看历史 + 关注列表
→ 授权确认
→ 本地白名单解析、去重和事实校验
→ BehaviorEvidenceBatch
→ CuratorAgent 自主读取证据切片、去噪和归纳
→ ProfileChangeSet(initial)
→ Schema、证据引用、敏感推断和版本校验
→ 原子发布 active profile
→ 推荐和队列生成读取该版本
```

合法画像通过确定性自动质量门后不要求用户逐条审核即可使用。产品负责人批准的是
“启用自动采用能力”，不是逐次批准每一份画像。用户可以随时查看、修正、撤销授权
或删除画像。

### 增量维护

```text
新增授权行为 / 明确反馈 / 用户修正
→ 生成增量证据
→ CuratorAgent 比较当前画像与新证据
→ ProfileChangeSet(incremental / correction / no_change)
→ 本地保护手动覆盖并生成新版本
→ 原子切换 active profile
→ 旧版本保留可回滚快照
```

单次展示、沉默、一次跳过或短期集中不能自动升级为长期偏好。

### 离线预生成

```text
内容池刷新成功
→ 枚举启用的 profile × scene
→ CuratorAgent 离线策展
→ SelectionGuard 逐项验证
→ 生成 staging generation
→ 覆盖率、版本和权限检查
→ 原子切换 active generation
```

### 在线快速投递

```text
POST /recommend
→ request_id 原子预占
→ profile 投递锁
→ claim 队首候选
→ 当前画像/反馈/场景下重新执行硬资格
→ B站可用性检查
→ 创建本轮 delivery ledger
→ 记录 shown
→ 返回一个视频
```

`explicit_request` 非空、队列为空或队列全部失效时，进入在线 Agent；不能忽略用户
本轮要求而强行使用预生成队列。

## 6. 开发和合并顺序

当前工作树干净，`codex/recommendation-mvp-api` 是 `main` 的直接后继并领先两个
提交。开始架构改造前建议：

1. 完成当前分支 QA，并将它快进为新生产基线；
2. 创建基线标签 `pre-lightweight-agent-2026-07-29`；
3. 从该基线创建 `codex/lightweight-curator-agent`，只实施 TASK-019；
4. TASK-019 通过影子灰度和产品验收后合并；
5. 再创建 `codex/precomputed-recommendation-queues`，实施 TASK-020；
6. 不把旧的、已归档或架构分叉的分支重新合并进新主线。

## 7. 总体验收指标

### 推荐安全

- 硬约束违规率为 0；
- 候选集外选择率为 0；
- 已播放和最近展示的重复投递率为 0；
- Agent 失败不扩大候选范围或个人数据权限。

### Agent 有效性

- 初始画像、增量更新、无变化、降低旧结论置信度四种画像路径均可验证；
- Agent 生成的画像包含可读语义和可直接供推荐使用的结构化投影；
- 每项画像结论绑定证据、时间范围、置信度和来源版本；
- 用户手动偏好和明确回避不会被 Agent 覆盖；
- 至少覆盖“直接终选、补证据后终选、搜索后终选、主动不推荐”四种真实路径；
- Agent 的工具选择由模型输出决定，而不是代码固定推进；
- 每轮有最大步骤、搜索、复审、耗时和成本预算；
- 不保存模型隐藏思维过程，只保存短决策摘要、动作和观察结果。

### 响应性能

- 队列命中请求不发生在线 LLM/Hermes 调用；
- 队列命中率目标不低于 90%；
- 在保留实时 B站检查时，以实测 p50/p95 为准，目标 p95 小于 4 秒；
- 若产品要求小于 300 毫秒，必须另行批准短 TTL 可用性缓存，不能暗中取消实时检查。

### 可运维性

- 所有生成、claim、投递和反馈均幂等且可恢复；
- 队列刷新失败继续使用未超过硬有效期的上一代；
- draft 或空供给场景明确报告，不放松硬约束填充队列；
- cron 安装、修改和删除继续遵守双重批准。

## 8. 明确不做

- 多 Agent 对话、投票或相互审核；
- 在线推荐时默认重建用户画像；
- 让模型直接访问状态文件、Cookie、Token 或未经授权的历史数据；
- 为了队列深度降低 `realtime-hard-v2`；
- 在 TASK-019 与 TASK-020 同一个发布批次内同时切换推荐逻辑和投递路径。
