# 项目状态

最后更新：2026-07-24

## 团队分工调整（2026-07-23）

产品负责人重新调整分工，简化协作为单 Agent 全流程：

| 角色 | 负责人 | 职责 |
|------|--------|------|
| 全流程开发 | ChatGPT | 需求 → 方案 → 代码 → 测试（内部子 Agent 分工） |
| 私人助理 + 实机测试 | Hermes | 进度汇报、大白话翻译、Hermes 实机验证 |
| 技术外援 | Claude | 按需独立审查 |

## 当前阶段

✅ **TASK-006、TASK-008 均已完成。** 产品负责人基于投入产出判断，选定 Path B（简化排序 + Hermes 终选）作为默认路线；这不代表 Path B 已经完美或完成统计证明。Path A 保留为回退，后续资源转向其他优先级任务。

2026-07-24，产品负责人确认新的 Hermes 深度参与架构方向，并将“可听性”提升为内容理解、场景生成、候选过滤和终选共同使用的一级推荐条件。现有 schema、Scene Card 和场景过滤已有基础字段与门槛；Hermes 按需结合字幕/音频进行低置信度复审仍属于后续实施范围，不能表述为已经完成。

## 任务状态

| 任务 | 状态 | 负责人 | 下一步 |
|------|------|--------|--------|
| TASK-001～004 | ✅ COMPLETED | — | 已归档 |
| TASK-005：用户画像构建与维护 | ✅ COMPLETED | — | 已归档 |
| TASK-006：画像标签结构化升级 | ✅ COMPLETED | — | 代码 QA 与 Hermes 四项实机门槛均通过 |
| TASK-007：采集层供给优化 | 📋 BACKLOG | ChatGPT | 待分配 |
| TASK-008：挽具架构落地实施 | ✅ COMPLETED | — | Path B 已被选为默认路线；Path A 保留 3 个月回退 |
| TASK-011：用户画像标签质量评估与可选 AI 增强 | 📋 BACKLOG | ChatGPT | 待产品负责人批准阶段 1 |
| TASK-012：Hermes 深度参与架构迁移 | 🚧 IN_PROGRESS | ChatGPT | 阶段 0：锁定目标架构、迁移边界和验收顺序 |

## TASK-008 完成后的运行边界

1. Path A 的资格规则、五维权重和排序行为已在提交 `93f4b8b` 重新冻结；当前仅作为故障回退，不在本次合并中删除。
2. Path A 与 Path B 共用唯一资格判断和同一份 eligible snapshot。
3. Path B 只做简化排序并输出独立 Top-10；不强制注入 Path A Top-1，而是记录自然覆盖率与排名。
4. Hermes 终选发生在真实 Hermes 会话层；仓库只交付 JSON CLI、账本、报告工具和集成说明。
5. `record-selection`、`record-delivery`、`record-feedback` 分离；展示不等于 accepted。
6. profile visualizer、scheduler、weekly refresh 和 Path A 均保留；任何物理删除需要另行批准。
7. 原影子实验规则和证据限制继续保留在任务卡与汇总报告中，不把产品裁决表述为完整统计验证。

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

1. Hermes 默认使用 Path B；超时、非法输出或候选不可用时回退 Path A。
2. Path A 保留至 2026-10-23，届时另行评估是否继续保留或批准物理删除。
3. TASK-012 在独立 worktree 中实施；先修正总池/场景池边界和实时硬约束，再扩展 Hermes 角色。
4. TASK-011 保持 BACKLOG；其中画像质量基线会作为 TASK-012 画像策展员阶段的前置证据，不因新架构自动跳过隐私批准。
