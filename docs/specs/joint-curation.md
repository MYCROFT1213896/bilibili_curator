# 联合召回与 Hermes 终选规格

> **已被 TASK-022 目标架构取代。** 六通道召回和软排序属于待删除旧语义层；本文只作迁移与
> 删除回归证据。硬资格规则必须先抽到零冻结依赖模块，不能继续经本规格的调用路径复用。

实现位于 `src/joint-curation/`，独立命令行入口为
`tools/joint-curation-cli.mjs`，生产调用方为 `src/production-runtime/`。
Node.js 不模拟 Hermes；生产控制器构建唯一合法候选快照，通过 `next_action`
交给真实 Hermes，并校验返回的 `FinalSelection`。反馈由生产请求账本另行记录。

## 1. 唯一资格入口

所有召回通道只消费 `recommendForScene(..., eligibilityMode: "realtime-hard-v2")` 返回的同一份 eligible snapshot。召回、Hermes 终选和确定性回退都不能从总池、旧请求或其他场景补选。

这保证以下条件先于所有软排序执行：

- 内容可用性、广告、类型、全局屏蔽和反馈状态；
- 场景时长、排除主题、排除内容类型和最低质量；
- 严格无屏幕场景的最低可听性、最高画面依赖与 `known` 置信度。

联合召回结果固定记录 `eligibility_policy:"realtime-hard-v2"`、完整 eligible
ID 顺序派生的 `eligible_snapshot_hash` 和
`hard_constraint_violation_count:0`。如果当前快照不能证明这一点，终选结果
不得被接受。完整 eligible ID 列表不进入 Hermes 请求；哈希用于生产控制器的
同快照校验。

## 2. 六路联合召回

召回通道为：

1. `scene_match`：当前场景软偏好匹配；
2. `long_term_interest`：长期画像权重；
3. `recent_change`：短期兴趣和近期正向反馈调整；
4. `creator_affinity`：已有创作者亲和；
5. `exploration`：受控新颖度和陌生创作者探索；
6. `explicit_request`：用户本轮明确主题、形式、风格或创作者要求。

每条候选只保留一次，同时记录命中的全部 `recall_channels`、可读 `recall_reasons` 和配额保护来源。各通道先获得基础保护名额，再按确定性综合分补足。

候选目标允许 20～30 条，默认 24 条。目标数是实验参数，不是产品永久常量；合法候选不足时返回全部合法候选，不用低质量或违规内容凑数。

## 3. Hermes 输入

`buildJointCurationRequest()` 只发送：

- 当前 Scene Card 的最小结构化字段；
- 200～400 字 Profile v3 摘要；
- 用户本轮结构化明确要求；
- 最多 30 条公开候选字段、召回来源和理由；
- 场景、画像摘要、用户要求、候选快照和公开视频元数据的版本化证据引用。

请求不包含完整画像、原始观看历史、逐条行为时间线、Cookie、Token、真实 UID 或内部隐藏思维过程。

## 4. FinalSelection 绑定

Hermes 输出使用当前 `FinalSelection` Schema，并额外绑定：

- `request_id`；
- `prompt_version` 和 `runtime:"hermes"`；
- 候选 ID 顺序派生的 `candidate_snapshot_hash`；
- 请求中的场景、画像摘要和候选快照证据；
- 每个选择对应的公开视频证据；
- 请求响应截止时间和结果有效期。

Hermes 默认选择一个，确有并列价值时最多三个；可以返回 `no_selection`，但不能从候选集外补选。证据引用必须原样复制，不能只写一个不存在于输出证据表中的 ID。

## 5. 漂移、失败与回退

resolve 时必须重新提供当前输入并重算 current snapshot。以下任一情况都会拒绝 Hermes 结果：

- 输出非法、缺字段、越界、证据错误或冒充确定性 runtime；
- 请求超时、结果过期或时间来自未来；
- 内容池、画像、反馈、场景或明确要求的版本变化；
- 当前候选快照哈希变化；
- 当前快照无法证明硬约束违规为 0。

回退只使用重新计算后的当前快照：

- 当前仍有合法候选：选择当前确定性首选一个；
- 当前无合法候选：返回 `no_selection`；
- 不复用已失效候选，也不放宽 `realtime-hard-v2`。

## 6. 指标与持久化边界

每次 resolve 可派生一条不含标题、画像正文或候选明细的运行记录，覆盖：

- 候选覆盖率与终选数量；
- `shown`、`accepted`、`switch_requested`、`played` 结果事件；
- 终选延迟与模型成本；
- 回退使用率和回退成功率；
- 硬约束违规数。

事件按 `event_id` 幂等。`evaluateJointCurationMetrics()` 只输出去标识聚合指标。
独立 CLI 只读取显式 JSON 文件并输出 stdout，不默认写正式推荐账本、反馈状态
或画像。跨进程持久推进由 `ProductionRuntime` 负责；旧的进程内编排已归档。

## 7. 命令

```bash
npm run smoke:task012-stage6
npm run test:task012-stage6

node tools/joint-curation-cli.mjs fixture
node tools/joint-curation-cli.mjs prepare --input-file /tmp/input.json
node tools/joint-curation-cli.mjs resolve \
  --request-file /tmp/request.json \
  --input-file /tmp/input.json \
  --output-file /tmp/hermes-output.json
node tools/joint-curation-cli.mjs report --records-file /tmp/records.json
```
