# TASK-013：生产运行入口与真实适配器接线

**状态**：COMPLETED

**优先级**：P0

**当前负责人**：—

**创建日期**：2026-07-25

**依赖**：TASK-012 已完成

## 用户问题

TASK-012 的各节点、契约和 LangGraph 已通过自动化与 Hermes 受控实机测试，但当前 CLI 主要面向夹具和单节点验收。Hermes 还没有一个能读取真实画像、真实内容池、真实反馈并在多轮 Agent 输出之间安全推进的统一业务入口。

## 目标与价值

把 TASK-012 的“测试台”接成一个可部署的生产门面，使 Hermes 只需理解少量稳定业务动作，不需要自己拼接六个底层模块或直接操作数据文件。

## 本次要做

### 1. 冻结可部署版本

- 整理并提交 TASK-012 当前工作树，形成可复现的发布基线。
- 记录 Git 提交、Node.js、Hermes、LangGraph、Schema、提示词和资格策略版本。
- 全量测试、专项测试、安全冒烟和差异检查全部通过。
- 部署继续使用 `/Users/mac/Documents/bilibili-curator-agent-next`；不得修改旧主工作目录 `/Users/mac/Documents/bilibili-curator-agent`。

### 2. 建立统一生产门面

提供一个只输出结构化 JSON 的稳定 CLI 或等价工具层，至少覆盖：

- `doctor`：检查运行版本、数据文件、权限、内容供给、Hermes Skill 冲突和定时任务状态；
- `recommend start`：读取真实画像、内容池和反馈，创建一次推荐运行；
- `recommend continue`：接收 Hermes 某个角色的结构化输出，校验后推进到下一节点；
- `recommend inspect`：查看当前运行状态及下一步动作；
- `feedback record`：记录展示、打开、播放、喜欢、换一个、不喜欢和场景不适配；
- `profile commit/revert`：受控提交或撤销已经校验的画像补丁；
- `content commit`：受控提交合法内容复审补丁；
- `status`：输出去标识健康与运行摘要。

具体命令名可在技术设计时调整，但 Hermes 对外看到的业务动作不得超过必要范围。

### 3. 接入真实业务 adapter

- 场景编译器读取用户本轮自然语言和当前画像摘要。
- 画像策展员读取 TASK-014 产生的精选行为证据。
- 硬过滤读取正式内容池、Scene Card、画像和反馈状态。
- 内容分析员只处理被路由为高价值低置信度的候选。
- 联合召回复用唯一 `realtime-hard-v2` eligible snapshot。
- Hermes 终选只能从绑定的当前候选快照选择。
- 投递和反馈复用已有幂等状态机，不能把“展示”写成“接受”。

### 4. 生产状态与恢复

- 正式运行状态进入 Git 忽略的本机目录，文件权限为 `0600`。
- 写入使用临时文件、校验和原子替换；失败保留旧版本。
- 每次运行记录 request/run ID、输入版本、节点状态、候选哈希、错误码、耗时和降级，不保存 Cookie、Token 或隐藏推理。
- 进程退出或 Mac 重启后能从最后一个已提交节点恢复，不能重复应用画像或反馈。
- 设置保留期和清理命令；删除前输出将删除的范围。

### 5. 正式写入总闸门

- 生产门面支持 `shadow` 和 `formal` 两种模式。
- 默认仍为 `shadow`；只有 TASK-014 完成对应真实数据验收后，才允许画像或内容补丁进入 `formal`。
- 将现有 `task011RealBaselineReady` 等任务编号耦合字段迁移为通用、可审计的部署闸门，并保留旧字段兼容读取；不能让已经取消的任务编号永久进入生产协议。
- 手动覆盖、全局回避和硬约束不允许被 Hermes 绕过。

## 明确不做

- 本任务不安装或修改外部 Hermes Skill。
- 不采集新的观看历史、字幕、音频或 Cookie。
- 不改善真实候选供给；由 TASK-014 负责。
- 不把 Hermes memory 作为画像、反馈或运行状态的唯一数据库。
- 不删除 Path A 或 `legacy-v1` 回退。

## 成功标准

### 自动验证

- 使用隔离真实格式夹具跑通 start → 多轮 continue → final → delivery → feedback。
- 六个节点都使用真实业务 adapter，而不是 TASK-012 controlled fixture adapter。
- 候选越界、输出过期、快照漂移、重复反馈和重复补丁均被拒绝或幂等处理。
- 杀进程后恢复不会重跑已提交副作用。
- `doctor` 能识别缺失数据、权限错误、版本不一致和旧 Skill 冲突。
- 全量回归通过，硬约束违规为 0。

### Hermes 实机验证

- Hermes 能根据门面返回的 `next_action` 完成至少一条受控全链路。
- Hermes 不需要了解内部六节点的文件路径和调用顺序。
- Hermes 不可用时能保留状态并执行确定性降级。

### 用户可感知结果

Hermes 已有一个稳定“方向盘”，不再需要人工在多个 CLI 之间复制文件。

## 风险与降级

- 状态损坏：拒绝继续当前运行，保留最后有效快照并允许新建请求。
- 节点失败：按 TASK-012 已验证策略降级，不扩大候选范围。
- 正式写入失败：原子回滚到旧画像、旧内容池或旧反馈状态。
- 版本不匹配：`doctor` 和运行入口阻止启动，不能默默混用。

## 实现清单

- [x] 发布基线与版本清单
- [x] 统一生产门面
- [x] 六节点真实 adapter
- [x] 持久运行状态与恢复
- [x] 正式写入总闸门
- [x] 自动化测试与安全测试
- [x] Hermes 实机验收说明
- [x] QA 报告

## 工程交付结果（2026-07-25）

- TASK-012 已冻结在提交 `2baf3d9`；`config/production-runtime-version.json` 固定 Node.js、Hermes、LangGraph、Schema、提示词、adapter 和资格策略版本。
- `tools/curator-runtime-cli.mjs` 已提供 `doctor`、`status`、`recommend start/continue/inspect`、`feedback record`、`profile commit/revert`、`content commit`、`gate` 和 `cleanup`。
- `src/production-runtime/adapters.mjs` 直接接入六节点真实业务模块，不使用 controlled fixture adapter。
- `.runtime/production/` 使用 `0700/0600` 权限、SHA-256 校验和、原子替换、上一快照恢复、运行锁、30 天保留期和预览后删除。
- 正式画像/内容闸门默认关闭；生产协议已迁移为通用 `deployment_readiness_ready`，旧 `task011RealBaselineReady` 只保留兼容读取。
- 自动化已验证六节点全链路、跨进程恢复、候选越界、快照漂移、action/event/补丁幂等、画像提交/撤销、内容提交、状态损坏恢复和硬约束违规为 0；全量 `292/292`、专项 `9/9` 通过。
- `doctor` 当前正确识别：TASK-012 基线存在、Hermes 0.19.0、旧 Skill 冲突、正式闸门未配置，以及睡前/专注/电台三个严格场景零候选。
- QA 报告：`tasks/TASK-013-QA-REPORT.md`；生产协议：`docs/specs/production-runtime.md`。

## Hermes 实机验收结果（2026-07-25）

- Hermes 已完成真实 `next_action` 受控全链路验证；步骤与结论保留在本任务卡和 `tasks/TASK-013-QA-REPORT.md`。
- 产品负责人确认实机验收通过，TASK-013 的工程、自动化 QA 与真实 Hermes 三层完成门槛均已满足。
- 验收不改变安全边界：正式画像/内容闸门仍关闭，未安装或修改外部 Hermes Skill，未修改 cron。
- TASK-014 与 TASK-015 的公共前置已解除，可以并行实施。

## 决策记录

| 日期 | 决策者 | 决策 | 原因 |
|---|---|---|---|
| 2026-07-25 | 产品负责人 | 以部署到 Hermes 为目标，从 TASK-012 已完成能力继续，不再以旧 TASK-011 为前置 | 当前主要缺口是生产接线而不是继续论证架构 |
| 2026-07-25 | 产品负责人 | 批准从 TASK-013 开始实施 | 进入 Hermes 最终部署路线的生产接线阶段 |
| 2026-07-25 | ChatGPT | 工程实现与自动化 QA 完成，任务保持 IN_PROGRESS 等待 Hermes 实机验收 | 项目规则要求真实 Hermes 会话通过后才能转 COMPLETED |
| 2026-07-25 | 产品负责人 | 确认 Hermes 已完成实机验收，TASK-013 标记为 COMPLETED，并进入 TASK-014/015 | 生产门面真实链路已通过，两个后续任务的公共依赖已满足 |
