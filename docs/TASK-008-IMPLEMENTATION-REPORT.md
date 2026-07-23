# TASK-008 实施与 QA 报告

日期：2026-07-23

负责人：ChatGPT

状态：`COMPLETED`。阶段 A 代码 QA 通过；阶段 B 提供方向性实机结果但正式证据未完整闭环，产品负责人接受剩余风险并选定 Path B。

## 1. 基线与冻结

- 共同祖先为 `e7eb165`，逐文件合并策略见 `TASK-008-MERGE-MANIFEST.md`。
- `main` 通过合并提交 `c7036a5` 带入完整 user-memory、TASK-006、weekly refresh 和回归测试。
- 原冻结提交 `7645cb4` 在 TASK-006 QA 修复后被替代。修复补齐了场景化交叉口味和父类继承强兴趣召回，不能继续把旧快照冒充当前基线。
- 新 Path A 冻结提交为 `93f4b8b`。冻结测试覆盖 3 个画像 × 4 个场景的 Top-1、Top-5、Top-20、分数、eligible 数量/哈希和七类资格反例。
- 自 `93f4b8b` 起，真实阶段 B 期间不得再修改 Path A 权重、资格或排序行为。

## 2. 已实现能力

### 共享资格与独立 Path B

- `evaluateEligibility` 是 A/B 唯一运行时资格真相源，两条路径从同一 eligible snapshot 分叉。
- Path B 不复制第二套主题、类型或时长硬过滤。
- scene fit、quality、freshness 复用 Path A 的已测函数，同次 `prepare` 共用 reference time。
- Path B 以 `0.60/0.30/0.10` 独立产生 Top-10，不注入 Path A Top-1；报告记录基线自然覆盖率和自然排名。

### CLI 与状态语义

- 单一入口：`tools/harness-cli.mjs`。
- 命令：`prepare`、`record-selection`、`record-delivery`、`record-feedback`、`report`、`cleanup`。
- stdout 仅一行 JSON，诊断写 stderr；非法终选返回退出码 2 和 Path A fallback。
- `record-selection` 不改生产反馈；`record-delivery` 只记录 `shown`；accepted 仅由 `opened`、`played`、`confirmed` 派生。
- 失败 selection 后必须实际记录 Path A fallback delivery，报告才计“回退成功”。
- 记录命令拒绝外部 `occurred_at`，stdin 限制 64 KiB，理由限制 1～280 字，延迟必须是非负数字。

### 账本、幂等和隐私

- 请求快照以 `wx`、0600 一次创建；事件使用 append-only JSONL。
- 事件先做时窗和终态预检，再执行状态副作用，避免“事件被拒绝但反馈已污染”。
- 生产状态使用 `request_id:event_id` 幂等键；跨文件追加失败后复用同一 event_id 可安全重试。
- 请求快照只保留反馈状态机所需的最小候选字段，不保存完整描述、统计和内部 reasoning。
- 清理原始账本后，再运行 `report` 会读取保留汇总，不会覆盖为空报告。

### 实验报告

- production 请求与实验分母隔离。
- 候选外拦截、非法选择、缺失延迟、真实 fallback delivery 和终选延迟全部按事件事实统计。
- 只有 5 次技术影子、四场景覆盖、20 次匿名推荐、每场景 5 次、有效分歧/明确选择、故障注入和可靠性门槛都满足，报告才给出去留建议。
- 20 轮低分歧会自动阻止新的 blind-choice prepare；只有产品负责人明确同意后才能用 `--continue-paused true` 继续。40 轮或 4 周是不可绕过的硬停止。

## 3. QA 证据

```text
npm test
tests 207
pass 207
fail 0

npm run test:coverage
all files line coverage 94.34%
branch coverage 77.09%
function coverage 94.15%
```

此外已通过：

- TASK-006 专项 88/88；
- TASK-008 专项 15/15 与真实 CLI 手工探针；
- 非法候选 → 退出码 2 → Path A 实际 delivery → fallback 100%；
- `node --check` 与 `git diff --check`；
- 独立子 Agent对资格、账本副作用、幂等、统计分母、隐私最小化、自动暂停和文档契约的复验。

QA 过程中发现的问题均已修复；没有剩余代码级 P0/P1。

## 4. 原计划中未完整闭环的阶段 B

以下事项不能由脚本伪造：

1. Hermes 配置真实 CLI 调用。
2. 5 次隐藏技术影子，四个场景各至少一次，并实际注入一次失败回退。
3. 20～40 次真实匿名双选及用户选择。
4. ChatGPT 复核真实汇总报告，产品负责人最终裁决。

产品负责人于 2026-07-23 判断继续比较 A/B 的边际收益低于投入，停止追加轮次并选定 Path B 为默认路线。该裁决不代表 Path B 已经完美或完成统计证明；正式汇总的 `insufficient-evidence` 限制继续保留。

Path A、profile visualizer、scheduler 和 weekly refresh 均未删除。Path A 保留至 2026-10-23 作为故障回退；物理删除需另行批准。

## 5. 已知取舍

- 第一版按单用户串行 CLI 模型实现，不做跨进程锁。
- 自动测试能证明接口、状态和统计规则，不能证明 Hermes 推荐质量优于 Path A。
- TASK-006 的口味模板和层级定义仍需用授权真实画像验证语义是否符合产品负责人直觉。
