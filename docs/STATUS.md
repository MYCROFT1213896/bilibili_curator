# 项目状态

最后更新：2026-07-23

## 团队分工调整（2026-07-23）

产品负责人重新调整分工，简化协作为单 Agent 全流程：

| 角色 | 负责人 | 职责 |
|------|--------|------|
| 全流程开发 | ChatGPT | 需求 → 方案 → 代码 → 测试（内部子 Agent 分工） |
| 私人助理 + 实机测试 | Hermes | 进度汇报、大白话翻译、Hermes 实机验证 |
| 技术外援 | Claude | 按需独立审查 |

## 当前阶段

🧪 **TASK-006 已完成，当前重点是 TASK-008 的真实 Hermes 实验**。TASK-006 的代码 QA 和四项授权实机门槛均已通过；本地规则标签较粗和直播异常时长作为独立的 TASK-011 待办，不阻塞结构化画像任务完成。

## 任务状态

| 任务 | 状态 | 负责人 | 下一步 |
|------|------|--------|--------|
| TASK-001～004 | ✅ COMPLETED | — | 已归档 |
| TASK-005：用户画像构建与维护 | ✅ COMPLETED | — | 已归档 |
| TASK-006：画像标签结构化升级 | ✅ COMPLETED | — | 代码 QA 与 Hermes 四项实机门槛均通过 |
| TASK-007：采集层供给优化 | 📋 BACKLOG | ChatGPT | 待分配 |
| TASK-008：挽具架构落地实施 | 🔧 IN_PROGRESS | ChatGPT + Hermes | 阶段 A 代码 QA 通过；Hermes 执行 B1 技术影子和 B2 匿名双选 |
| TASK-011：用户画像标签质量评估与可选 AI 增强 | 📋 BACKLOG | ChatGPT | 待产品负责人批准阶段 1；当前不调用外部 LLM API |

## TASK-008 已批准边界（不变）

1. Path A 的资格规则、五维权重和排序行为已在提交 `93f4b8b` 重新冻结；真实实验期不再修改。
2. Path A 与 Path B 共用唯一资格判断和同一份 eligible snapshot。
3. Path B 只做简化排序并输出独立 Top-10；不强制注入 Path A Top-1，而是记录自然覆盖率与排名。
4. Hermes 终选发生在真实 Hermes 会话层；仓库只交付 JSON CLI、账本、报告工具和集成说明。
5. `record-selection`、`record-delivery`、`record-feedback` 分离；展示不等于 accepted。
6. profile visualizer、scheduler、weekly refresh 和 Path A 在本次实验裁决前均不得删除。
7. 技术影子与匿名双选必须使用真实 Hermes 和真实使用结果。

## 复审与 QA 证据

- 全量测试：`207/207` 通过，13 个 suite、0 失败。
- 总行覆盖率：`94.34%`；TASK-008 挽具测试文件行覆盖率 `99.83%`。
- TASK-006 专项：`88/88` 通过，`taste-profiles.mjs` 行覆盖率 `100%`。
- 独立子 Agent 已复验 TASK-006 三项阻塞和 TASK-008 账本、回退、统计、隐私与重试问题。
- 新 Path A 冻结点：`93f4b8b`；旧冻结点 `7645cb4` 被 TASK-006 的经批准修复替代。

## TASK-008 阶段 A 交付

- 唯一资格函数和共享 eligible snapshot 已落地。
- CLI 已提供 `prepare`、`record-selection`、`record-delivery`、`record-feedback`、`report` 和 `cleanup`。
- 原 189 项回归全部保留；全量现为 207/207。
- 实施报告：`docs/TASK-008-IMPLEMENTATION-REPORT.md`。
- Hermes 接入说明：`docs/HERMES_SKILL_INTEGRATION.md`。

## 下一步

1. Hermes 按 `docs/HERMES_SKILL_INTEGRATION.md` 为 TASK-008 跑 5 次技术影子，四个场景各至少一次。
2. 技术影子通过后再启动 20～40 次真实匿名双选。达到样本和可靠性门槛前，不退役 Path A。
3. TASK-011 保持 BACKLOG；产品负责人完成 TASK-008 验收后，再决定是否启动画像质量量化与本地 AI 路线评估。
