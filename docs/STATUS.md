# 项目状态

最后更新：2026-07-22

## 当前阶段

🔧 **TASK-008 挽具架构落地实施**：技术复审修订版已获产品负责人批准，正在统一 `main` 与 `new_idea_0721` 的代码基线。Path A 在实验期冻结并作为基线与降级路径；Path B 通过确定性 CLI 向真实 Hermes 提供候选，不在仓库内模拟 LLM 终选。

TASK-005 已完成；TASK-006 已完成开发审核并达到 189/189，等待独立 QA。两项交付必须完整进入 TASK-008 基线。

## 任务状态

| 任务 | 状态 | 负责人 | 下一步 |
|------|------|--------|--------|
| TASK-001～004 | ✅ COMPLETED | — | 已归档 |
| TASK-005：用户画像构建与维护 | ✅ COMPLETED | Hermes（已复盘） | 作为 TASK-008 基线保留 |
| TASK-006：画像标签结构化升级 | 🔧 READY_FOR_REVIEW | QA Agent | 189/189 已通过，待独立 QA |
| TASK-007：采集层供给优化 | 📋 BACKLOG | 待分配 | 提升“听”内容供给 |
| TASK-008：挽具架构落地实施 | 🔧 IN_PROGRESS | ChatGPT（开发工程师） | 合并、冻结 Path A、实现 CLI 与请求账本 |

> 旧任务卡中的 TASK-008“字幕/音频复审层”只是顺延占位，与已批准的挽具架构任务编号冲突；它不再是活动 TASK-008，后续需要时由 Hermes 重新编号建卡。

## TASK-008 已批准边界

1. Path A 的资格规则、五维权重和排序行为在实验期冻结，不先删除或改成非默认。
2. Path A 与 Path B 共用唯一资格判断和同一份 eligible snapshot。
3. Path B 只做简化排序并输出独立 Top-10；不强制注入 Path A Top-1，而是记录自然覆盖率与排名。
4. Hermes 终选发生在真实 Hermes 会话层；仓库只交付 JSON CLI、账本、报告工具和集成说明，不直接调用 LLM、不修改外部 Skill。
5. `record-selection`、`record-delivery`、`record-feedback` 分离；展示不等于 accepted，隐藏候选不更新生产反馈状态。
6. profile visualizer、scheduler、weekly refresh 和 Path A 在本次实验裁决前均不得删除。
7. 技术影子与匿名双选必须使用真实 Hermes 和真实使用结果；开发测试数据不得混入正式日志。

## 开发启动门槛

- [x] 共同祖先和三方差异已核验；`user-memory` 是 `main` 分叉后新增，不是实验分支主动删除。
- [x] 逐文件合并清单已写入 `docs/TASK-008-MERGE-MANIFEST.md`。
- [x] `main` 已通过 merge 提交 `c7036a5` 合入并解决三方冲突。
- [x] user-memory、taxonomy hierarchy、taste profiles、weekly refresh 文件完整。
- [x] 合并后全量测试达到 189/189。
- [ ] Path A 行为特征快照和冻结提交形成。
- [ ] 任务卡、架构、决策和隐私文档采用技术复审修订版。

## 下一步

完成合并回归门槛后，依次实施共享资格函数、独立 Path B 排序、200～400 字画像摘要、JSON CLI、append-only 请求账本、匿名双选与汇总报告工具。阶段 A 完成后由产品负责人按集成说明在真实 Hermes 中执行阶段 B。
