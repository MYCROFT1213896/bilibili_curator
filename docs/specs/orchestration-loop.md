# TASK-012 阶段 7：LangGraph 薄编排与评价闭环规格

## 目标与边界

阶段 7 使用 `@langchain/langgraph@1.4.8` 实现薄编排，不把场景编译、画像补丁、实时硬过滤、内容复审、联合召回或终选业务逻辑搬进图框架。现有 Node.js 模块仍可单独导入、单独测试；编排层只负责状态流转、条件路由、超时重试、暂停恢复、降级和观测。

当前入口为：

- `src/orchestration/workflow.mjs`：LangGraph 状态图、节点执行边界和运行指标。
- `src/orchestration/loop-engineering.mjs`：固定评价、同评价集版本比较、质量闸门和回退选择。
- `tools/orchestration-cli.mjs`：去标识受控验收入口；只向 stdout 输出 JSON。

阶段 7 仍不接入正式投递和反馈账本，也不持久化图检查点、请求或运行记录。正式存储目录、权限、保留期与删除机制需在生产接入前另行决定。

## 图与共享状态

固定节点顺序为：

```text
scene_compiler
  → profile_curator
  → hard_filter
  → [有低置信度候选且预算大于 0] content_analyst
  → recall
  → [可选] approval_gate / interrupt
  → final_curator
```

共享状态使用阶段 2 `RecommendationState`，外层 envelope 只补充：

- workflow、节点、输入和候选快照版本；
- 合法候选 ID、候选快照哈希与路由事实；
- 节点级状态、耗时、成本、尝试次数和稳定错误码；
- 暂停、恢复、批准和终止状态；
- 四个固定为 `false` 的正式写入声明。

共享状态不保存完整画像、原始观看历史、Cookie、Token、媒体原文或正式反馈账本。较大的原始输入和业务对象通过调用方注入的 adapter context 提供，不复制进 LangGraph checkpoint。

## 节点适配器

`createThinOrchestrationRun()` 接收按节点名注入的异步函数。每个适配器只得到当前最小状态副本、路由副本、调用方 context、尝试次数和 `AbortSignal`，返回对应阶段 2 契约或确定性 ID 结果。

编排器会再次执行：

- Hermes 敏感字段扫描和禁止写入声明检查；
- SceneSpec、ProfilePatch、ContentAnalysisPatch、FinalSelection 契约校验；
- 内容补丁只能对应本轮待复审 ID，复审后合法集只能来自“原合法候选 ∪ 本轮待复审候选”；
- 召回结果必须是实时硬过滤合法快照的子集；
- 候选 ID 与候选快照哈希一致；
- FinalSelection 与 request ID、候选快照和候选成员关系一致；
- RecommendationState 每个节点后均可重新校验。

任何适配器都应是无副作用函数。编排器不会调用画像存储、反馈状态、内容池发布或 TASK-008 账本接口。

## 条件路由、失败和恢复

- 低置信度复审：只有 `hard_filter.review_candidate_ids` 非空且 `reviewLimit > 0` 才进入 `content_analyst`；否则明确记为 `skipped`。
- 超时：每次尝试由 `AbortController` 和节点超时预算共同限制，默认 2000 ms。
- 重试：默认最多两次，可按节点配置为 1～3 次；每次失败记录稳定错误码。
- 暂停恢复：终选前可使用真实 LangGraph `interrupt()` 暂停，并以 `Command({resume:{approved}})` 恢复。当前 `MemorySaver` 只保证同一进程、同一运行实例内恢复，不声称跨进程持久恢复。
- 硬过滤失败：合法候选集合降级为空并终止，不跨硬约束边界猜测。
- 内容复审失败：保留现有标签和当前合法候选继续召回。
- 召回失败：只从本轮硬过滤合法快照取确定性候选。
- 终选失败：只在本轮候选快照内确定性选择；无合法候选时明确不推荐。
- 用户拒绝恢复：跳过终选并以无选择的降级状态结束。

## 版本与观测

工作流版本为 `task-012-langgraph-thin-v1`。每个运行固定记录：

- 六个节点各自的提示词或规则版本；
- `succeeded`、`degraded`、`failed` 或 `skipped` 状态；
- 尝试次数、开始/结束时间、毫秒耗时；
- 可选模型成本、是否使用降级、稳定错误码；
- 运行总耗时、总成本、重试数、降级结果、选择数和硬约束违规数。

无模型调用或调用方未提供成本时，成本保持 `null`，不能伪造为真实模型成本。

## Loop Engineering

固定评价集位于 `data/evaluation/orchestration-golden-set.json`，由七类去标识合成路径组成：

1. 正常完成；
2. 低置信度内容复审；
3. 瞬时错误后重试；
4. 内容复审超时并降级；
5. 终选失败并确定性回退；
6. 实时硬过滤失败并安全终止；
7. 终选前暂停和恢复。

默认质量闸门为：

- 固定评价集通过率 `100%`；
- 硬约束违规数 `0`；
- 发生降级时成功率 `100%`；
- 不允许已经通过的 case 在候选版本中退化。

版本比较必须使用同一个评价集 ID、评价集哈希、case 顺序和逐 case 输入快照哈希。候选未过门槛，或虽过门槛但未获得批准时，`chooseWorkflowVersion()` 返回上一版本；不会修改文件或隐式切换生产版本。

## 同快照影子比较

`compareRecommendationPaths()` 先以 `realtime-hard-v2` 计算唯一 eligible snapshot，再让旧 `path-b-simple-v1` 和新联合召回消费这份资格边界。比较输出记录两边候选数量、覆盖率、交集和 Top-1 是否一致。

这只是可比性和回归工具：

- 不把候选交集或覆盖率解释成推荐质量；
- 不把受控 36 条内容解释成真实 B站分布；
- 不替代 TASK-014 的真实画像、真实内容供给和用户确认；
- 不解除阶段 5 当前影子写入边界；生产接线由 TASK-013/014 实施。

## 本地验证

```bash
npm run smoke:task012-stage7
npm run test:task012-stage7
node tools/orchestration-cli.mjs acceptance
node tools/orchestration-cli.mjs run --scenario pause_resume
node tools/orchestration-cli.mjs shadow
```

CLI 使用内置去标识夹具，不联网、不调用模型、不读取真实画像或用户数据，也不默认写入仓库或正式状态目录。
