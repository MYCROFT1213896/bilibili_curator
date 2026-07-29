# TASK-015 QA：Hermes Skill vNext

**日期**：2026-07-28
**结论**：仓库包、隔离加载、默认 profile 安装、自然语言推荐和完整回滚演练均通过；
cron 与剩余真实会话未获本轮批准，TASK-015 保持 `IN_PROGRESS`。

## 已交付

- `bilibili-curator-vnext` 0.1.0 仓库包；
- 四角色最小提示词；
- v0.19.0 本地安装、升级、检查、备份和回滚管理器；
- 精确冲突检测与安装失败自动恢复；
- 每日 15:00、每周日 15:30 的幂等 cron 管理器；
- `doctor` 对数据授权、vNext、旧冲突和两项 Hermes cron 的只读检查。

## 自动验证

TASK-015 专项 `9/9` 通过：

TASK-015 专项覆盖：

- 包结构、frontmatter、版本和四角色引用；
- Cookie/会话凭据提取命令反例；
- 不扩大到分类目录的冲突定位；
- 隔离安装、`0600` 回执和回滚；
- 真实 Hermes 根目录双重批准闸门；
- 安装中途失败自动恢复；
- cron 时间、workdir、Skill 绑定、幂等和定向卸载；
- Hermes 0.19 文本列表解析。

仓库整理后全量回归 `266/266`、13 个 suite、0 失败；TASK-015 专项仍为
`9/9`。历史覆盖率属于整理前代码规模，不继续当作当前覆盖率结论。

## 隔离 Hermes 结果

使用仓库 `.runtime/hermes-isolated` 作为临时 `HERMES_HOME`：

- `hermes skills list` 显示 `bilibili-curator-vnext` 为 `local / enabled`；
- 离线 prompt-size 检查成功；
- 默认 `~/.hermes` 未改动。

## 真实安装补充（2026-07-29）

- 数据授权已配置且当前有效；
- 默认 Hermes profile 已安装并启用 vNext 0.1.0；
- 三个明确旧 Skill 冲突已移入私有可回滚备份；
- 真实通勤自然语言推荐成功；
- 安装回滚、旧 Skill 恢复和 vNext 最终重装均通过 `doctor`；
- vNext cron 未创建；
- 三个严格场景仍为零候选；
- 尚未完成反馈、空候选、非法输出和 cron 的真实会话验收。
