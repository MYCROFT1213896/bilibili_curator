# TASK-015：Hermes Skill vNext 打包与安装

> **已完成的旧 Skill 交付记录。** 包装、安装、回滚和权限经验可复用；该 Skill 的业务协议已由
> TASK-022-E 目标取代。本卡不授权重新安装旧 Skill 或 cron。

**状态**：COMPLETED

**优先级**：P0

**当前负责人**：ChatGPT

**创建日期**：2026-07-25

**依赖**：TASK-013、TASK-014（均已完成）

## 用户问题

仓库已经有大量 Hermes 接入说明，但没有一个由当前仓库维护、可以安装和升级的 vNext Skill。Hermes 本机虽已有旧 `bilibili-personal-recommender` Skill，它仍会提取 Chrome Cookie、直接拼接旧采集和评分流程，与当前架构冲突。

## 目标与价值

交付一个真正“薄”的 Hermes Skill：负责理解用户、调用 TASK-013 统一入口、完成四类语义输出和自然交互；确定性工具继续负责数据、约束、状态、校验和回退。

## 本次要做

### 1. 仓库内 Skill 包

在仓库中维护版本化 Skill，至少包含：

- `SKILL.md`：触发条件、用户交互、业务动作和失败处理；
- 四个 Hermes 角色的最小提示词与 JSON 输出约束；
- 生产入口参考说明；
- 安装、升级、检查和回滚脚本；
- 版本清单与变更记录。

Skill 不能复制六个底层模块的全部实现说明，只消费 TASK-013 返回的 `next_action`、最小 context 和 output schema。

### 2. 自然语言交互

至少支持：

- “我还有 30 分钟通勤，帮我选一个”；
- “睡前想听点轻松的”；
- “这个需要一直看屏幕吗？”；
- “换一个”“这个不错”“不喜欢”“不适合现在”；
- “你现在觉得我喜欢什么？”；
- “删掉/修改你记住的某项偏好”。

默认只展示一个推荐，最多三个；不向用户展示内部路径、分数、候选哈希或调试字段。

### 3. Skill 冲突治理

当前本机只读检查存在：

- `bilibili-personal-recommender` v2.1.0；
- `bilibili-content-pipeline`；
- `autonomous-ai-agents/bilibili-curator-qa`。

安装器必须：

- 先备份现有 Skill 和配置；
- 检测触发词重叠；
- 在隔离 Hermes profile 中验证新 Skill；
- 正式切换时禁用或移走冲突旧 Skill，不能让新旧流程同时响应；
- 不自动恢复会提取 Cookie 的旧 Skill；回滚时优先回到仓库 CLI 的安全确定性路径。

任何修改真实 `~/.hermes/skills/` 的动作都必须等产品负责人批准实际部署。

### 4. Hermes 权限与工具边界

- 允许在指定项目工作目录调用 TASK-013 门面。
- 不使用 `--yolo` 作为常规运行方式。
- 浏览器只用于用户可见的公开视频证据获取，不读取或导出 Cookie。
- Skill 不直接编辑正式画像、内容池、反馈文件或运行状态。
- 所有写入都通过门面完成并接受 Schema、版本和权限校验。
- Hermes memory 只保存简短画像投影和使用习惯，不保存完整历史或业务账本。

### 5. 定时任务

通过 Hermes cron 安装：

- 每日 15:00 内容池刷新与候选健康检查；
- 每周日 15:30 增量画像维护；
- 失败时向用户报告，成功且无重要变化时保持安静；
- 每个任务固定 `--workdir` 为新项目目录并绑定新 Skill；
- 重复安装不会产生多个同名任务，卸载能移除本项目任务。

### 6. 安装兼容

本机 Hermes 当前版本为 `v0.19.0`。该版本的 `hermes skills install` 只接受注册表标识或 HTTP(S) `SKILL.md`，不直接接受本机目录，因此需要提供经过校验的本地安装策略，并由 `doctor` 检查安装结果、权限和版本。

## 明确不做

- 不在本任务内改善真实画像或内容供给。
- 不让 Skill 直接调用 B站 Cookie API。
- 不把 TASK-012 的长篇实机验收步骤全部塞进生产 Skill。
- 不删除旧主工作目录。
- 不在未备份、未隔离验证时覆盖现有 Hermes Skill。

## 成功标准

### 自动验证

- Skill 包结构、frontmatter、引用路径和版本通过检查。
- 安装、重复安装、升级、冲突检测和回滚均可重复执行。
- 静态扫描不存在 Cookie、Token、密码提取命令。
- Skill 只能调用批准的生产门面。

### Hermes 隔离实机验证

- 新 Skill 能被正确触发，不被旧 Skill 抢占。
- 能完成场景编译、合法终选、展示和反馈回写。
- 非法输出、空候选和工具失败都有清楚的用户话术和确定性降级。
- `hermes cron` 的两项任务可手动触发并产生正确状态。

### 用户可感知结果

用户只需用自然语言和 Hermes 对话，不需要运行 Node.js 命令或复制 JSON 文件。

## 风险与降级

- Hermes 升级导致 Skill 格式变化：安装前检查版本，不兼容时停止并保留旧环境。
- 触发词冲突：新 Skill 不上线，继续使用仓库 CLI。
- 定时任务失败：不破坏旧内容池或画像，并向用户报告一次可操作错误。
- 新 Skill 输出不稳定：由 TASK-013 拒绝并回退确定性结果。

## 实现清单

- [x] 仓库内 vNext Skill
- [x] 四角色最小提示词与输出约束
- [x] 安装/升级/检查/回滚脚本
- [x] 冲突 Skill 检测与备份
- [x] Hermes cron 安装器
- [x] 静态安全测试与集成测试
- [x] 隔离 Hermes profile 加载验收
- [x] 预安装 QA 报告
- [x] 默认 Hermes profile 安装与自然语言/回滚实机验收
- [ ] 最终 QA 报告

## 预安装工程结果（2026-07-25）

- `hermes-skill/bilibili-curator-vnext/` 已交付 0.1.0 包、四角色最小提示词、版本清单和变更记录。
- `tools/hermes-skill-manager.mjs` 已支持只读检查/计划、隔离或真实安装、重复安装升级、按回执回滚，以及 cron 计划/幂等安装/定向移除。
- 安装器会精确备份同名版本和冲突 Skill，复制后再次校验；中途失败自动恢复。真实 `~/.hermes/skills` 和 cron 均有独立产品批准闸门。
- TASK-015 专项 `9/9` 通过；危险 Cookie/会话提取、错误冲突目录、缺少真实批准、重复 cron 和安装中断均有反例。
- 已在仓库 `.runtime/hermes-isolated` 临时 `HERMES_HOME` 中安装，Hermes 0.19.0 `skills list` 显示 `bilibili-curator-vnext` 为 `local / enabled`，离线 prompt-size 检查成功。
- 2026-07-28 的真实默认 profile 只读检查发现
  `bilibili-personal-recommender`、`bilibili-content-pipeline` 和
  `autonomous-ai-agents/bilibili-curator-qa` 三项冲突；没有执行迁移或停用。
- 规格见 `docs/specs/hermes-skill-vnext.md`，预安装报告见 `tasks/TASK-015-PREINSTALL-QA-REPORT.md`。

## 真实安装结果（2026-07-29）

- 产品负责人批准真实 Skill 备份、冲突切换、安装和回滚演练，但明确本轮不安装 cron。
- 默认 Hermes profile 已启用 `bilibili-curator-vnext` 0.1.0；三个旧冲突 Skill
  已移动到私有可回滚备份，未删除。
- `hermes skills list` 显示新 Skill 为 `local / enabled`，`doctor` 确认只使用
  生产门面且无旧 Skill 冲突。
- 自然语言“通勤、适合只听、只返回一个”请求成功返回一条 B站推荐。
- 已执行完整回滚：vNext 被移出、三个旧 Skill 恢复；随后再次安装，最终状态恢复为
  vNext 启用、旧冲突已备份。
- cron、反馈自然语言全链路、空候选和非法输出真实会话仍未验收；产品负责人决定
  本轮按已有安装、自然语言实测和回滚演练结果收尾，cron 安装另行安排。

**收尾边界**：本轮不安装 cron；自动调度随新架构路线另行安排，不再作为 TASK-015
完成前置。

## 决策记录

| 日期 | 决策者 | 决策 | 原因 |
|---|---|---|---|
| 2026-07-25 | 产品负责人 | 最终产品部署在 Hermes，并由 Hermes 承担交互、语义分析和长期维护 | TASK-012 已完成配件，需要正式安装到“马”上 |
| 2026-07-25 | 产品负责人 | TASK-013 实机验收通过，批准并行进入 TASK-015 | 统一生产门面已冻结，可以开始仓库内打包与隔离验证 |
| 2026-07-29 | 产品负责人 | 批准真实 Skill 安装、冲突备份和回滚演练；本轮不安装 cron | 先验证可恢复切换，再单独决定自动调度 |
| 2026-07-29 | 产品负责人 | 决定本轮收尾，cron 安装另行安排 | Skill 安装、自然语言实测和回滚演练已完成，自动调度不再阻塞本任务 |
