# 归档清单

| 分区 | 被替代内容 | 当前替代 |
|---|---|---|
| `code/orchestration/` | TASK-012 Stage 7 LangGraph 单进程编排与受控夹具 | `src/production-runtime/` 跨进程持久控制器 |
| `code/legacy-harness/` | TASK-008 A/B 实验命令层与汇总报告 | 生产控制器 + `joint-curation` + 内部 Path A 回退 |
| `code/legacy-profile/` | TASK-005 规则型画像生成、可视化与每周刷新 | TASK-014 Phase E + 画像设置页 |
| `code/task-014-map-reduce/` | 内嵌的批次 Map/Reduce、额外审计与探针入口 | Phase E 并发过滤 + 单次画像 |
| `code/legacy-demo/` | 直接读取数据文件并推荐的 Demo CLI | `tools/curator-runtime-cli.mjs` |
| `code/legacy-scheduling/` | 手工 crontab/launchd 安装脚本 | TASK-015 Hermes cron 管理器 |
| `code/diagnostics/` | 一次性调试、验证和漏斗演示脚本 | 当前专项测试与 doctor |
| `docs/` | 已完成阶段的方案、QA、外援审查和旧规格 | 根目录现行文档与 `docs/specs/` |
| `docs/legacy-root/architecture-diagram-path-b.excalidraw` | 旧主工作区遗留的 Harness/Path B 架构图 | `docs/ARCHITECTURE.md` 与生产 Runtime 规格 |
| `docs/task-009/TASK-009-核心资产迁移到Skill-旧草案.md` | 未进入版本控制、且已被正式 TASK-009 与后续决策取代的早期草案 | `tasks/completed/TASK-009-配件接口设计与影子对比方案.md` |
| `artifacts/task-014/` | 真实画像及其审阅衍生产物已因隐私要求从 Git 历史删除 | 私有运行目录中的版本化预览/账本；不得再次归档入库 |

归档后同步移除了仅由旧链路使用的 `@langchain/langgraph` 和
`@huggingface/transformers` 运行依赖。
