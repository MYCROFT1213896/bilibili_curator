# 项目状态

最后更新：2026-07-29。

## 当前阶段

项目已完成固定工作流生产基线、真实画像链路、本机推荐 MVP 和 Hermes Skill 实装。
后续采用轻量单 Agent 新架构，由 TASK-019 和 TASK-020 分阶段实施；旧架构不再单独
进入灰度，cron 按产品边界延后安排。

| 任务 | 状态 | 结果/下一步 |
|---|---|---|
| TASK-001～014 | COMPLETED | 历史任务卷宗保存在 `tasks/completed/` |
| TASK-015 | COMPLETED | 默认 Hermes profile 已安装并完成自然语言与回滚实测；cron 按产品边界延后安排 |
| TASK-016 | CANCELLED | 旧架构灰度不再独立执行，内容已被 TASK-019/020 吸收 |
| TASK-017 | COMPLETED | 公开定向供给已改为运行时 Scene Card 驱动；三张样本卡为 `draft` 而非预设，产品负责人暂不要求实测 |
| TASK-018 | COMPLETED | 本机推荐/反馈 API、最近 50 次硬去重、展示前实时可用性检查和确定性降级已通过自动化 QA |
| TASK-019 | BACKLOG | 实施轻量单 Agent、用户画像生成维护、动态工具决策和新旧链路影子灰度 |
| TASK-020 | BACKLOG | 实施场景推荐队列、离线自动预生成、在线快速领取和队列灰度 |

## 已验收生产基线

### 推荐

- `ProductionRuntime` 是唯一推荐业务状态控制器；CLI 与本机 API 都是薄门面。
- Path B 使用 `realtime-hard-v2` 合法快照、联合召回和 Hermes 终选。
- Path A 只作为内部故障回退保留至 2026-10-23。
- 本机 API 默认只返回一个视频，最近 50 次已展示和已播放内容被硬排除，
  返回前必须通过 B站公开视频详情检查。
- 正式画像和内容写入闸门默认关闭。

### 画像

- TASK-014 Phase E 已通过自动化 QA、Hermes 性能版复测和产品负责人验收。
- 真实批次包含 1,278 条观看事实和 198 个关注关系。
- Stage 1 使用会话切片、保守语义去噪、私有续跑账本和默认 3 路并发。
- Stage 2 使用保留原始事实、保留集合统计和核心集合统计生成完整影子画像。
- 产品负责人确认画像基本准确、未见噪声污染。

### Skill

- `bilibili-curator-vnext` 0.1.0 已安装到默认 Hermes profile，并显示为
  `local / enabled`。
- 三个旧 Skill 冲突已移入私有、可回滚备份；没有删除旧资产。
- 真实通勤自然语言推荐成功；完整安装回滚后，旧 Skill 恢复与 vNext 最终重装均通过
  `doctor` 验证。
- 两项 Hermes cron 按产品负责人本轮边界延后，将随 TASK-020 的自动预生成方案重新
  接线；不再阻塞 TASK-015 收尾。

## 本轮仓库整理

2026-07-28 对多次架构迁移产生的重复链路做了全盘整理：

- 归档旧 Demo 直推入口；
- 归档 TASK-008 A/B 挽具命令层；
- 归档被持久生产控制器替代的 LangGraph 单进程编排；
- 归档 TASK-005 规则型画像生成、嵌入映射、可视化和每周刷新；
- 归档旧 crontab/launchd 安装脚本、阶段 QA、外援简报和诊断产物；
- 移除只服务归档链路的 LangGraph 与 Transformers 依赖；
- 保留所有被当前生产直接引用的场景编译、内容复审、联合召回、推荐核心和状态基础设施。

归档入口见 [`archive/README.md`](../archive/README.md)。当前架构见
[`docs/ARCHITECTURE.md`](ARCHITECTURE.md)。

## 当前阻塞

1. TASK-019 的 `CuratorAgentRuntime`、`ProfileChangeSet`、动态 Tool Registry 和
   新旧链路影子比较尚未实现。
2. TASK-020 依赖 TASK-019，推荐队列存储、并发领取、离线预生成和自动补位尚未实现。
3. 睡前、专注、电台三个严格场景的当前生产池仍无合格候选，会限制后续队列灰度范围。

## 下一步

1. 以 [`tasks/AGENT-ARCHITECTURE-ROADMAP.md`](../tasks/AGENT-ARCHITECTURE-ROADMAP.md)
   为新架构总入口，先实施 TASK-019。
2. TASK-019 完成 Agent、画像维护和推荐影子灰度后，再实施 TASK-020 的推荐队列与
   自动预生成。
3. cron 安装、队列灰度和严格场景扩展随 TASK-020 另行批准，不恢复 TASK-016
   的旧架构独立灰度。
