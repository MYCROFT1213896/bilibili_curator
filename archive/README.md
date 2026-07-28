# 项目归档

本目录保存已经被当前生产链路替代、但仍有历史审计价值的代码、文档和诊断产物。

## 当前生产真相

现行入口只有：

- 推荐运行：`tools/curator-runtime-cli.mjs`
- 数据授权与证据：`tools/data-readiness-cli.mjs`
- Phase E 画像：`tools/profile-preview-cli.mjs`
- 本机画像设置：`tools/profile-settings-server.mjs`
- 内容池更新：`scripts/update-content-pool.mjs`
- Hermes Skill 管理：`tools/hermes-skill-manager.mjs`

现行架构以 `docs/ARCHITECTURE.md`、`docs/STATUS.md` 和 `docs/specs/` 为准。

## 归档分区

- `code/`：被生产控制器或 Phase E 替代的旧执行链路。为保留原貌，归档后不保证相对导入路径可直接运行。
- `docs/`：历史方案、外援简报、阶段 QA 和已被后续 ADR 取代的规格。
- `artifacts/`：旧画像报告、诊断草稿和评审提示，不是产品事实源。

旧主工作区中未进入版本控制的 Path B 架构图和 TASK-009 早期草案也已无损迁入
`docs/legacy-root/` 与 `docs/task-009/`。它们仅供追溯，不能作为现行设计依据。

## 归档原则

1. 归档不是删除，必要时可通过版本控制或本目录复查历史。
2. 归档代码不得被 `package.json`、生产入口、当前测试或 Hermes Skill 调用。
3. Path A 的确定性回退核心没有归档；它仍按产品决定保留至 2026-10-23。
4. `tasks/completed/` 是已完成任务卷宗，不等同于可执行生产入口。

整理日期：2026-07-28。
