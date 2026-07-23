# TASK-008 QA 报告

日期：2026-07-23

执行：ChatGPT 主 Agent + 两个独立只读复审视角

结论：**阶段 A 代码 QA 通过；阶段 B 正式证据未完整闭环，产品负责人接受剩余风险并完成路线裁决**

## 初次复审主要发现

1. 账本在时窗/终态验证前执行状态副作用，被拒绝的 delivery/feedback 仍可能污染生产状态。
2. 报告只因 selection 带 fallback ID 就宣称回退成功，且非法 selection 后无法记录真实 Path A delivery。
3. event_id 重试没有比较完整 selection 内容；跨文件追加失败可能重复改状态。
4. 报告可能在单场景、无故障注入、缺失延迟时建议退役 Path A；production 事件还会污染实验分母。
5. 20 轮低分歧只生成标志，没有阻止继续采样。
6. 请求快照保存过多完整视频字段；清理后再次生成报告会覆盖历史汇总。
7. CLI 接受外部时间，可能绕过 30 分钟/7 天窗口；非法 selection 强制退出存在 stdout 未刷新的风险。
8. 旧冻结点、职责文档和 Hermes 操作说明与实际代码不一致。

## 修复

- 账本增加无副作用预检；状态写入使用 `request_id:event_id` 幂等键。
- 非法 selection 后允许且只允许 Path A baseline delivery；报告以实际 `shown` 事件判定回退成功。
- selection 重试比较理由、合法性、延迟、失败类型和显式时间；终态冲突拒绝。
- production 与实验分母隔离；全部非法输出进入可靠性分母。
- 报告加入技术影子、四场景、轮次、分歧/明确选择、故障注入、延迟完整性和可靠性证据门槛。
- 20 轮低分歧自动暂停；40 轮/4 周硬停止。
- 最小化候选快照，限制 reason 和 stdin；CLI 不接受外部 `occurred_at`/`--now`。
- 清理后保留汇总可继续读取。
- 非法 selection 改为设置退出码 2，由顶层统一输出一次 JSON。
- 形成新冻结提交 `93f4b8b`，并同步架构、集成和工作流文档。

## 验证证据

```text
TASK-008 专项 15/15
npm test
tests 207
pass 207
fail 0

npm run test:coverage
line     94.34%
branch   77.09%
function 94.15%
```

专项验证包括：

- 七类资格反例、A/B 共享 eligible snapshot、Path B 独立 Top-10。
- `wx`/0600、JSONL 追加、event_id 幂等、时窗和冲突终态。
- 被拒绝事件不产生生产副作用。
- 非法候选 → 退出码 2 → Path A 实际 delivery → fallback 100%。
- selection、delivery、accepted、unknown 和偏好反馈状态边界。
- production 分母隔离、证据不足不出退役建议、故障注入和延迟门槛。
- 自动暂停/停止、时间防伪、隐私最小化和清理后报告保留。
- `node --check`、`git diff --check`。

独立复审未发现剩余代码级 P0/P1。

## 阶段 B 原移交要求

Hermes 按 `docs/HERMES_SKILL_INTEGRATION.md`：

1. 用隔离目录完成一次冒烟。
2. 在正式目录运行 5 次技术影子，覆盖四场景。
3. 注入至少一次非法/超时终选，并实际记录 fallback delivery。
4. B1 通过后，收集 20～40 次真实匿名双选。

所有正式样本必须来自真实 Hermes 会话和真实用户选择。上述要求是原实验协议，正式汇总未证明这些证据门槛全部闭环。

## 最终验收记录

- 2026-07-23，产品负责人明确停止继续追加 A/B 轮次，选定 Path B 为默认推荐路线。
- 该裁决基于路线可行性与继续验证的投入产出，不代表 Path B 已经完美或完成统计证明。
- 正式汇总的 `insufficient-evidence` 结论继续保留，不用产品裁决覆盖或改写测试事实。
- Path A 保留至 2026-10-23 作为故障回退，物理删除需要另行批准。
- TASK-008 因产品负责人完成最终路线裁决而归档；画像理解、候选排序和 Hermes 终选质量作为后续优化事项。
