# TASK-020：场景推荐队列与自动预生成

> **已被 TASK-022-D 吸收，不再独立实施。** 队列需求继续有效，但状态、隐私、硬资格、
> `QueueSelection` 和失败降级必须遵循 TASK-022 与新目标规格，不按本文旧前置链路启动。

**状态**：SUPERSEDED（由 TASK-022-D 吸收）
**当前负责人**：待分配
**创建日期**：2026-07-29
**前置任务**：TASK-019

## 用户问题

即使在线 Agent 能自主选择工具，用户请求后再执行模型、搜索和复审仍可能等待十几秒。
常用固定场景应提前完成语义策展，在用户点击时快速返回一个仍然合法、未重复且可播放
的视频。

## 目标与价值

每天使用 TASK-019 的同一 Curator Agent，为每个启用的用户画像和场景生成有序推荐
队列。在线请求优先领取队列候选，只执行当前状态复核和投递，避免在线 LLM 调用。

队列必须读取 TASK-019 发布的 active `CuratorProfileSnapshot`。画像 Agent 发布新版本
后，旧队列标记 stale 并异步重建；队列生成不能自行推断或修改用户画像。

## 关键设计结论

不能直接保存当前完整 `ProductionRuntime` 结果隔日投递：

- joint curation 请求和结果默认只有 30 分钟有效期；
- 当前 selection/delivery ledger 也使用短生命周期；
- 预生成时不能提前记录 `shown` 或推进推荐轮次。

因此必须新增独立的 `PreparedRecommendationQueue`。它保存策展草案，不是已经投递的
推荐。真正的 recommendation ID、delivery ledger 和 `shown` 只在用户请求时创建。

## 范围

### 本次要做

- 新增私有、版本化、可恢复的推荐队列存储；
- 新增 `queue refresh/inspect` 确定性业务门面；
- 使用 Curator Agent 为 `profile × scene` 生成有序候选；
- 实现 staging generation 校验和 active generation 原子切换；
- 实现 request 原子预占、队列 claim、profile 投递锁和崩溃恢复；
- 在线领取时重新检查当前资格、版本和 B站可用性；
- 队列为空、过期、不适用或显式请求存在时回退在线 Agent；
- 增加低水位异步补位，不阻塞当前请求；
- 扩展每日 Hermes cron，使其只调用受控队列门面。

### 明确不做

- 把整个 Agent run 当作队列项保存；
- 预生成时记录 `shown`、`played` 或修改反馈；
- 为填满队列放松无屏幕、时长、重复或可用性约束；
- 让 cron 直接编辑队列 JSON；
- 默认用预生成结果回答带 `explicit_request` 的请求；
- 未经批准取消投递前实时 B站检查。

## 成功标准

### 可自动验证

- 队列按 `profile_id + scene_id` 隔离；
- 同一队列没有重复视频；
- 同一画像并发从不同场景领取时不会重复投递同一视频；
- 相同 `request_id` 的并发和跨进程请求只产生一个 recommendation 和一次 `shown`；
- 画像、场景、内容池、Agent policy 或 eligibility policy 漂移时按规则失效；
- 普通 `shown` 引起的反馈版本变化不会清空整代队列；
- 已播放、近期展示、dislike、skip、not-fit 或失效视频会被跳过；
- 队首失效时尝试下一项；全部失效时回退在线 Agent 或明确无结果；
- refresh 失败保留仍在硬有效期内的上一代；
- staging 损坏、进程崩溃和锁过期均可恢复；
- 队列命中路径没有在线 Hermes/LLM 调用。

### 必须实机验证

- 每日 job 按“内容池刷新成功后再生成队列”的顺序执行；
- 手动触发与定时触发重叠时只有一个 generation 发布；
- B站下架、网络未知和限流分别触发正确轮换或安全无结果；
- draft 和空供给场景只生成影子健康报告；
- cron 安装、触发、重复安装和定向移除通过验收。

### 用户可感知结果

- 固定场景通常不再等待 Agent 在线推理；
- 队列命中时仍只返回一个视频；
- 用户“换一个”立即获得队列中的下一条且不会重复；
- 用户明确提出新要求时不被旧队列忽略。

## 当前场景边界

当前四张 Scene Card 中只有 `scene_commute` 是 `preset`。睡前、专注和电台仍是
`draft`，当前生产内容池没有合格候选。

- `preset/active` 场景生成可投递队列；
- `draft` 场景只生成 shadow 队列和供给健康报告；
- 场景是否可投递由 Scene Card 产品状态或显式配置决定，不硬编码场景 ID；
- 空队列是合法结果，不能切换宽松资格规则。

## 队列数据模型

建议私有目录：

```text
.runtime/production/recommendation-queues/
  active/
  generations/
  claims/
  locks/
```

目录权限 `0700`，文件权限 `0600`，复用校验和 envelope、原子替换、上一快照和损坏恢复。

### Generation manifest

```json
{
  "schema_version": "1.0",
  "generation_id": "qgen_...",
  "profile_id": "profile_...",
  "created_at": "",
  "soft_expires_at": "",
  "hard_expires_at": "",
  "source_versions": {
    "profile": "",
    "content_pool": "",
    "scene_cards": "",
    "agent_policy": "",
    "eligibility_policy": "realtime-hard-v2"
  },
  "target_depth": 5,
  "queues": {
    "scene_id": {
      "mode": "active",
      "status": "ready",
      "item_ids": []
    }
  }
}
```

建议默认目标深度 5，可配置为 3～10；软有效期 24 小时，硬有效期 36 小时。

### Queue entry

```json
{
  "queue_item_id": "qitem_...",
  "profile_id": "profile_...",
  "scene_id": "scene_...",
  "video_id": "BV...",
  "rank": 1,
  "reason": "",
  "confidence": 0.0,
  "prepared_at": "",
  "valid_until": "",
  "preparation_run_id": "",
  "evidence_version": "",
  "hard_policy_version": "realtime-hard-v2",
  "availability_snapshot": {},
  "assumed_prior_video_ids": []
}
```

队列只保存 BVID、理由和版本引用。标题、URL、时长等展示字段在投递时从当前内容池
解析，避免保存陈旧副本。

### Claim journal

```json
{
  "request_id": "req_...",
  "request_hash": "",
  "queue_item_id": "qitem_...",
  "status": "claimed",
  "lease_until": "",
  "recommendation_id": null,
  "step": "eligibility_checked"
}
```

claim 使用 lease 和分步 journal，使进程在资格检查、可用性检查、账本创建或
`shown` 写入之间崩溃时可以幂等恢复。

## 生成策略

```text
refresh content pool
→ validate and publish content pool
→ enumerate profile × scene
→ run CuratorAgent offline
→ validate each queue item
→ simulate prior queue items in feedback-state copy
→ publish staging generation
→ coverage/permission/checksum checks
→ atomic active pointer swap
```

- 预生成不修改真实 feedback state；
- 在反馈状态副本中按队列顺序模拟 `recordRecommendation`，避免队内重复并让后续排序
  反映“前一项已经展示”的假设；
- 同一视频暂时可以出现在不同场景草案中；
- 任一场景实际 claim 后，在同一 profile 的其他队列中将该视频 tombstone；
- 每个 profile 使用统一投递锁，保证跨场景并发不重复。

## 在线投递

```text
request reservation
→ profile delivery lock
→ claim first usable item
→ resolve current video from pool
→ evaluateEligibility with current profile/scene/feedback
→ source/version guard
→ live availability check
→ create current delivery ledger
→ record shown
→ persist API response
→ mark delivered
```

锁顺序固定为：

```text
request reservation → profile delivery lock → queue claim
```

不得反向嵌套，防止死锁。

## 失效策略

### 整代硬失效

- content pool 版本变化；
- Scene Card 版本变化；
- Agent policy 或 eligibility policy 变化；
- 超过 `hard_expires_at`；
- generation 校验和或权限检查失败。

### 标记 stale 并异步重建

- 正式画像或用户显式设置变化；
- 强偏好反馈改变场景或全局避免项。

在线仍必须使用当前状态逐项复核。`shown` 是预期变化，不能仅因 feedback checksum
变化就清空整代队列。

### 单项 tombstone

- 已展示、已播放、已保存或处于 skip 抑制；
- dislike 或 not-fit-scene；
- 当前硬资格不通过；
- 视频明确失效；
- 被同一 profile 的另一场景先领取。

## 自动化

现有每日 15:00 cron 从“内容池刷新与四场景候选健康检查”演进为：

```text
content refresh
→ queue refresh --generation-id <idempotency-key>
→ queue inspect
→ important failure only
```

- cron prompt 只能调用仓库门面；
- `generation_id` 使用日期、profile 和 source version 哈希构造幂等键；
- refresh 使用 lease + fencing token，防止定时和手动触发重叠；
- 失败不切换 active pointer；
- cron 的真实安装和修改继续需要双重批准。

低水位建议为剩余少于 2 条。低水位和关键反馈只触发 single-flight、去抖的异步
补位，绝不阻塞本次请求。

## 性能边界

离线 Agent 能消除在线十几秒的模型延迟，但当前生产保证要求返回前实时检查 B站详情，
该检查仍可能占用 1～4 秒。

第一版目标：

- 队列命中时无在线 LLM；
- p50 小于 1 秒；
- p95 小于 4 秒；
- 网络未知时不展示未经确认的视频。

如果产品要求 p95 小于 300 毫秒，需要单独评审“后台每 5～10 分钟预检队首 +
短 TTL availability cache”。这是可用性一致性的产品取舍，不包含在默认方案中。

## 实施阶段

### 020-A：并发和投递基础修复

- [ ] API request 在执行前原子 reserve，而不是完成后才 create
- [ ] per-request 跨进程锁
- [ ] per-profile delivery/feedback 锁
- [ ] RequestLedger 并发 append 保护
- [ ] lost-update、重复 shown 和崩溃恢复测试

### 020-B：队列存储和生成

- [ ] generation、entry、claim Schema
- [ ] 权限、校验和、previous snapshot 和 atomic active pointer
- [ ] Agent 离线批量生成
- [ ] 队内模拟去重和 draft shadow
- [ ] refresh lease、fencing 和幂等

### 020-C：在线 claim

- [ ] QueueDispatchService
- [ ] 当前资格、版本和 availability guard
- [ ] delivery ledger 与 shown 幂等 saga
- [ ] 跨场景 tombstone
- [ ] explicit request 与队空回退在线 Agent

### 020-D：自动化和观测

- [ ] `queue refresh/inspect` CLI
- [ ] daily cron prompt 更新
- [ ] 低水位 single-flight 异步补位
- [ ] queue depth、hit、stale、invalid、refill、latency 指标

### 020-E：灰度

- [ ] shadow generation，不参与投递
- [ ] 单一 profile + 通勤场景 canary
- [ ] 并发、断网、下架和次日过期实机验证
- [ ] 扩展到获批的其他场景

## 风险与降级

- 风险：队列候选在生成后被播放、反馈或下架。
  - 处理：在线按当前状态复核并 tombstone。
- 风险：多个进程领取同一候选或覆盖反馈。
  - 处理：request reservation、profile lock、claim journal 和固定锁顺序。
- 风险：每日刷新失败导致没有推荐。
  - 处理：保留未超过硬有效期的上一代；过期后回退在线 Agent。
- 风险：空严格场景被宽松内容填充。
  - 处理：允许 `empty/degraded`，硬门槛不可配置性降低。
- 风险：cron 自由操作状态文件。
  - 处理：只开放 `queue refresh/inspect` 门面。
- 回滚：关闭 queue feature flag，API 回到 TASK-019 在线 Agent；队列产物可独立删除，
  不修改画像、内容池和反馈 Schema。

## 代码 QA

### 证据

```text
当前已覆盖：
- 单进程 request 幂等
- 下一请求硬去重
- availability 轮换、unknown 和 timeout
- cron 安装幂等

当前未覆盖、必须新增：
- 跨进程同 request 并发
- 不同 request 的同 profile 并发
- feedback lost update
- generation 原子发布和损坏恢复
- claim saga 每个崩溃点恢复
- refresh 重叠和 fencing
```

## 完成检查

- [ ] 队列不复制推荐算法
- [ ] 预生成不写 shown 或真实 feedback
- [ ] 队列命中无在线 Hermes/LLM 调用
- [ ] 并发和崩溃不造成重复投递或反馈丢失
- [ ] draft/empty 场景不放松硬约束
- [ ] 性能、命中率和过期行为通过灰度
- [ ] cron 修改获得产品负责人批准
- [ ] 无未处理 P0/P1
- [ ] 任务移入 `tasks/completed/`
