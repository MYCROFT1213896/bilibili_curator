# TASK-008：挽具架构落地实施

**状态**：COMPLETED

**当前负责人**：—

**创建日期**：2026-07-22

**最近更新**：2026-07-23

**完成日期**：2026-07-23

## 目标

落实“薄 Skill + 确定性工具”：

- 仓库负责内容池、唯一资格判断、候选排序、精确状态机、账本和报告。
- Hermes 使用真实会话上下文和 200～400 字画像摘要，从 Path B Top-10 中终选。
- Path A 在实验中作为独立基线，裁决后保留为故障回退。

## 不可变边界

1. Path A 在真实实验期间冻结，不先删除、降级或修改权重。
2. A/B 共用 `evaluateEligibility` 和同一 eligible snapshot。
3. Path B 独立产生 Top-10，不注入 Path A Top-1；自然覆盖率是实验结果。
4. 仓库不调用 LLM 模拟 Hermes，也不修改外部 Skill。
5. selection、delivery、feedback 分离；shown 不等于 accepted。
6. profile visualizer、scheduler、weekly refresh 和 Path A 在本任务裁决前不得删除。

## 阶段 A：确定性工具

### 基线

- 使用共同祖先 `e7eb165` 做三方差异分析，清单见 `docs/TASK-008-MERGE-MANIFEST.md`。
- `main` 通过合并提交 `c7036a5` 带入完整 TASK-005/006 和 user-memory。
- TASK-006 QA 修复合理改变了 Path A 的部分 Top-20，因此旧冻结 `7645cb4` 被替代。
- 当前冻结点：`93f4b8b`。阶段 B 启动后禁止修改资格、权重和排序。

### 排序

```text
simple_score =
  scene_fit × 0.60
  + quality × 0.30
  + freshness × 0.10
```

三个子分复用 Path A 已测函数，同次 prepare 共用 reference time。

### CLI

- `prepare`
- `record-selection`
- `record-delivery`
- `record-feedback`
- `report`
- `cleanup`

`prepare` 返回 request_id、200～400 字摘要、eligible count/hash、Path B Top-10、Path A Top-1/Top-5、自然覆盖和版本信息。记录命令只接受 JSON stdin，stdout 仅一行 JSON。

### 状态与账本

```text
prepare
→ Hermes record-selection
→ 技术影子或匿名展示
→ record-delivery（shown）
→ record-feedback
```

- 请求快照：`wx`、0600、不可变 JSON。
- 事件：append-only JSONL。
- 状态副作用在账本预检后执行，并用 `request_id:event_id` 幂等。
- 失败 selection 后必须实际展示并记录 Path A fallback delivery，才算回退成功。
- 记录命令不接受外部时间；selection/delivery 有效期 30 分钟，feedback 允许 7 天。
- accepted 只来自 opened、played、confirmed；like 等偏好信号独立。

## 阶段 A QA

代码 QA 已通过：

- 全量 `207/207`，0 失败。
- TASK-008 专项 `15/15`。
- 总行覆盖率 94.34%，分支 77.09%，函数 94.15%。
- TASK-008 定向测试覆盖资格等价、独立 Top-10、CLI schema、回退、幂等、冲突、时间防伪、隐私最小化、统计分母、自动暂停和清理后报告。
- 真实 CLI 手工探针验证“候选外选择 → 退出码 2 → Path A 实际 delivery → fallback 100%”。
- 独立只读子 Agent未发现剩余代码级 P0/P1。

详细报告：

- `TASK-008-QA-REPORT.md`
- `docs/TASK-008-IMPLEMENTATION-REPORT.md`
- `docs/HERMES_SKILL_INTEGRATION.md`

## 阶段 B1：技术影子

由 Hermes 在真实会话层执行：

1. 先在隔离目录冒烟，数据不进正式样本。
2. 正式运行 5 次 `technical-shadow`，四个场景各至少一次。
3. Path B 只做隐藏终选；用户看到 Path A。
4. 至少注入一次非法/超时选择，并实际记录 Path A fallback delivery。
5. 验证合法性、延迟、状态写入和降级；不做推荐质量裁决。

## 阶段 B2：匿名双选

- 至少 20 次真实推荐，每场景至少 5 次。
- A/B 不同时随机生成中性甲乙；相同时展示单推荐。
- 至少 10 次有效分歧，不足时最多 40 轮或 4 周。
- 20 轮后分歧率低于 30% 自动暂停；产品负责人明确同意后才可用 `--continue-paused true` 继续。
- `neither` 单列为共同失败，不计 A/B 胜率。

## 裁决

> **产品负责人最终裁决（2026-07-23）**：采用 **Path B（简化排序 + Hermes 终选）**。
>
> 裁决性质：
> - Path B 已显示可行性，但仍有明显优化空间。
> - 产品负责人判断继续比较 Path A/B 的边际收益低于投入，因此停止追加轮次并选定技术路线。
> - 这不是“Path B 已经完美”的结论，也不把现有结果表述为完成统计证明。
> - 阶段 A 自动化 QA 已通过；Hermes 提供了方向性实机结果，但正式汇总仍为 `insufficient-evidence`，可靠性门槛未全部闭环。该证据限制继续保留，由产品负责人接受剩余风险并作最终裁决。
>
> **后续行动**：
> - Path A 保留为故障回退路径至 2026-10-23，届时另行评估是否物理删除
> - Path B 成为默认推荐链路
> - 不再为了本次路线选择补足 40 轮
> - 资源转向其他优先级问题

以下为原实验协议的裁决矩阵，作为历史背景保留：

- 10 次明确分歧选择后，B 胜率 ≥70%：建议 Path A 降为可选回退。
- A 胜率 ≥70%：建议保留 Path A。
- 其他情况继续到 20 次分歧。
- 20 次分歧后，只有 B 胜率 ≥55% 且全部可靠性/证据门槛满足，才建议退役加权打分。
- 证据不足时默认保留 Path A。

即使建议退役，也先保留为非默认可选路径 3 个月；物理删除另行批准。

## 完成门槛

TASK-008 的原始完成门槛为：

1. 阶段 A 自动化 QA 已通过；
2. Hermes 完成 B1 和 B2 的真实实验；
3. ChatGPT 复核去标识汇总和可靠性门槛；
4. 产品负责人完成最终裁决。

实际收尾情况：

- 第 1 项已满足；
- Hermes 已完成方向性实机验证，但正式报告没有证明原第 2、3 项的全部可靠性门槛；
- 第 4 项已满足，产品负责人明确接受剩余证据风险、停止追加实验并完成路线裁决；
- 因本任务目标已从“继续证明 A/B 优劣”转为“实施选定的 Path B 路线”，TASK-008 按产品负责人最终裁决完成归档。证据限制不得从任务卡、QA 报告或 ADR 中删除。
