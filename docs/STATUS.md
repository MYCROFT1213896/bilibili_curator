# 项目状态

最后更新：2026-07-28。

## 当前阶段

项目已完成生产控制器和真实画像链路，正在准备 Hermes Skill 实装与正式灰度。

| 任务 | 状态 | 结果/下一步 |
|---|---|---|
| TASK-001～014 | COMPLETED | 历史任务卷宗保存在 `tasks/completed/` |
| TASK-015 | IN_PROGRESS | 仓库包和隔离加载通过；待默认 Hermes profile/cron 批准与实测 |
| TASK-016 | BACKLOG | Skill 实装、首日冒烟、3～7 天灰度和发布裁决 |
| TASK-017 | COMPLETED | 公开定向供给已改为运行时 Scene Card 驱动；三张样本卡为 `draft` 而非预设，产品负责人暂不要求实测 |
| TASK-018 | COMPLETED | 本机推荐/反馈 API、最近 50 次硬去重、展示前实时可用性检查和确定性降级已通过自动化 QA |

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

- `bilibili-curator-vnext` 仓库包已通过静态检查和隔离 Hermes 加载。
- 默认 Hermes profile 中仍存在旧 Skill 冲突。
- 真实 Skill 和两项 cron 尚未获双重批准，因此不能称为部署完成。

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

1. 默认 Hermes profile 的旧 Skill 冲突尚未处理，vNext Skill 和 cron 未正式安装。
2. 正式画像与内容写入仍需独立产品批准。

## 下一步

1. 完成 TASK-015 默认 Hermes profile 安装、自然语言冒烟和回滚演练。
2. 进入 TASK-016 的 3～7 天灰度与发布裁决。
3. 将“快速划走形成可撤销负向偏好”作为独立新需求评估。
