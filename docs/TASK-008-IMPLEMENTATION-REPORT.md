# TASK-008 阶段 A 实施报告

日期：2026-07-22

实施者：ChatGPT（开发工程师）

结论：确定性工具、测试和真实 Hermes 集成说明已完成；真实 Hermes 阶段 B 尚未运行，不能用脚本数据代替。

## 1. 基线与冻结

- 共同祖先核验为 `e7eb165`，逐文件策略见 `TASK-008-MERGE-MANIFEST.md`。
- `main` 通过 merge 提交 `c7036a5` 合入；user-memory、taxonomy hierarchy、taste profiles、weekly refresh 和 TASK-005/006 测试全部带入。
- 合并后原 189 项测试全部通过。
- Path A 冻结提交为 `7645cb4`；快照固定 3 个画像 × 4 个场景的 Top-1、Top-5、分数、eligible 数量与 ID hash，并覆盖七类资格拒绝。

## 2. 实现结果

### 唯一资格与 Path B

- `evaluateEligibility` 成为 A/B 唯一运行时资格判断；旧 Path B 的主题、类型、时长二次硬过滤已删除。
- quality、freshness、scene fit 子分从 Path A 导出并复用，同次 prepare 共用 reference time。
- Path B 按 `scene_fit×0.60 + quality×0.30 + freshness×0.10` 独立产生 Top-10。
- 没有注入 Path A Top-1；prepare 记录自然覆盖率和自然排名。真实夹具已覆盖 A Top-1 不在 B Top-10 的场景。
- 原型中的固定新鲜度、模拟 Hermes 函数、单文件 shadow logger 和伪造样例日志已移除，不能混入正式实验。

### CLI 与状态语义

- 单一入口：`tools/harness-cli.mjs`。
- 命令：`prepare`、`record-selection`、`record-delivery`、`record-feedback`、`report`、`cleanup`。
- stdout 只输出单行 JSON，诊断写 stderr；记录命令从 JSON stdin 读取，非法选择返回非零退出码和 Path A fallback。
- prepare 包含 200～400 字摘要、共享 eligible count/hash、B Top-10、A Top-1/Top-5、版本、warnings 和降级状态。
- selection 不修改生产状态；delivery 才调用 `recordRecommendation`，事件状态为 shown、accepted=false。
- opened、played、confirmed 才派生 accepted；like、dislike、skip、not_fit_scene、later 独立进入偏好状态机；24 小时后才允许 unknown。
- 匿名双选由工具随机生成甲乙；公开 presentation 不含路径、排名或分数。隐藏候选不更新推荐次数或画像。

### 请求账本与报告

- `requests/<request_id>.json` 使用 `wx`、0600 一次创建。
- `events/<request_id>.jsonl` append-only；event_id 同内容幂等，不同内容和冲突终态拒绝。
- selection/delivery 有效期 30 分钟，feedback 可在 7 天内补录。
- 报告覆盖场景次数、分歧率、A/B/neither、自然覆盖率、合法选择率、候选外拦截、故障回退和延迟中位数。
- 20 轮分歧率低于 30% 自动暂停；40 轮或 4 周标记停止。
- 汇总报告去除 request_id、标题和画像摘要；最终裁决 30 天后才允许清理原始账本。

## 3. 验证证据

最终执行：

```text
npm test
tests 201
pass 201
fail 0
```

其中原回归 189 项全部保留，新增 12 项 TASK-008 测试，覆盖：

- Path A 提取前后 Top-1/Top-5/分数/eligible ID hash 等价；
- 七类资格反例和正常通过；
- A/B 共享 eligible snapshot 与 Path B 独立性；
- 共享子分、同一 reference time、非固定 freshness；
- 画像摘要长度和主要主题；
- `wx`/0600、JSONL、幂等、过期和终态冲突；
- selection/delivery/accepted/unknown/偏好状态边界；
- 匿名展示不泄露内部评分；
- CLI 空池、损坏画像、非法候选和隔离测试目录；
- 20 轮低分歧暂停、4 周停止、去标识报告和清理后可读。

## 4. 未执行事项与移交

以下事项必须发生在真实 Hermes 和真实使用中，本次没有伪造：

1. 产品负责人按 `HERMES_SKILL_INTEGRATION.md` 配置 Hermes 调用。
2. 运行 5 次隐藏技术影子，四个场景各至少一次。
3. 运行 20～40 次匿名双选并满足场景/分歧样本要求。
4. 技术负责人审核真实数据，QA 独立验证，产品负责人裁决。

Path A、profile visualizer、scheduler 和 weekly refresh 均未删除。即使裁决建议退役 Path A，也只先切为非默认可选路径并保留 3 个月，物理删除需要另行批准。

## 5. 已知取舍

- 账本按已批准的单用户串行模型实现，不做跨进程锁；如果未来出现并发调用，再引入锁或数据库事务。
- 本地状态写入与事件追加不是跨文件事务；在当前串行 CLI 中先完成状态写入再追加事件，event_id 让失败重试保持幂等。
- 自动测试证明工具契约和统计规则可用，但不能证明 Hermes 推荐质量优于 Path A；这正是阶段 B 必须真实运行的原因。
