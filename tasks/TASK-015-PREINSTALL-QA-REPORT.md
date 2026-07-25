# TASK-015 预安装 QA：Hermes Skill vNext

**日期**：2026-07-25
**结论**：仓库包与隔离加载通过；TASK-015 保持 `IN_PROGRESS`，等待真实安装批准与 Hermes 会话验收。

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

全量回归 `307/307`、13 个 suite、0 失败；总行覆盖率 `93.32%`、函数覆盖率 `94.87%`；TASK-015 专项测试文件为 `100%` 行覆盖。

## 隔离 Hermes 结果

使用仓库 `.runtime/hermes-isolated` 作为临时 `HERMES_HOME`：

- `hermes skills list` 显示 `bilibili-curator-vnext` 为 `local / enabled`；
- 离线 prompt-size 检查成功；
- 默认 `~/.hermes` 未改动。

## 当前真实阻塞

- 数据授权未配置；
- 默认 Hermes profile 未安装 vNext；
- 四个明确旧 Skill 冲突仍存在；
- vNext cron 未创建；
- 三个严格场景仍为零候选；
- 尚未完成真实自然语言推荐、反馈和回滚演练。
