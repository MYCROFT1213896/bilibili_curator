# TASK-015 Hermes Skill vNext 打包、安装与回滚规格

> **当前可执行旧 Skill，目标已被 TASK-022-E 取代。** 本文只用于核对旧安装/回滚能力；
> 新 Skill 必须以 Hermes 为唯一宿主并只调用 `curator-host-cli`。本轮不修改或安装真实 Skill/cron。

**状态**：仓库包和隔离加载已完成；真实 `~/.hermes` 安装与 cron 尚未获批准、尚未执行。

## 仓库包

包目录：`hermes-skill/bilibili-curator-vnext/`

版本：`0.1.0`

包含：

- `SKILL.md`
- 四角色最小提示词
- `manifest.json`
- `CHANGELOG.md`
- 仓库侧检查、安装、升级、回滚和 cron 管理器

Skill 只允许调用：

- `node tools/curator-runtime-cli.mjs`
- `node tools/data-readiness-cli.mjs`

不直接编辑画像、内容池、反馈或运行状态。

## Hermes 0.19.0 本地安装

当前 `hermes skills install` 只接受注册表标识或 HTTP(S) `SKILL.md`，不接受本机目录。因此仓库提供受控本地策略：

1. 校验 frontmatter、版本清单、四角色引用和危险命令；
2. 只读检测冲突；
3. 把同名旧版本和冲突 Skill 移入单次安装备份；
4. 复制到临时目录并再次校验；
5. 原子切换为正式目录；
6. 写 `0600` 安装回执；
7. 失败自动恢复已移动的冲突和旧版本。

重复执行会把当前 vNext 作为“旧版本”备份，因此同一入口同时覆盖安装与升级。回滚按回执恢复旧版本和冲突 Skill，不依赖聊天记忆。

## 当前只读检查

2026-07-28 的真实 Hermes 0.19.0 只读检查存在三项明确冲突：

- `bilibili-personal-recommender` 2.1.0
- `bilibili-content-pipeline` 1.0.0
- `autonomous-ai-agents/bilibili-curator-qa` 1.0.0

旧个人推荐 Skill 包含凭据提取流程，不能与 vNext 同时启用。开发用 `curator-harness-experiments` 不再因为宽泛关键词被误判为自然语言推荐冲突。

只读检查：

```bash
npm run hermes-skill -- package check
npm run hermes-skill -- install plan
npm run hermes-skill -- cron plan
```

## 隔离加载结果

仓库已在 `.runtime/hermes-isolated/` 下建立临时 `HERMES_HOME`：

- 安装器成功复制并生成回执；
- `hermes skills list` 将 `bilibili-curator-vnext` 识别为 `local / enabled`；
- 离线 `hermes prompt-size` 正常完成；
- 没有修改默认 `~/.hermes/skills`、默认 Hermes memory、gateway 或 cron。

Hermes 0.19 的 `skills inspect <name>` 面向外部源，不解析这个本地 Skill 名称；本地加载结果以 `skills list` 和后续受控会话为准。

## 真实安装闸门

真实安装需要同时提供：

- 通用安装确认：`INSTALL_BILIBILI_CURATOR_VNEXT`
- 产品负责人真实 profile 批准：`PRODUCT_OWNER_APPROVED_REAL_HERMES_INSTALL`

未同时满足时管理器在创建备份前即拒绝。

真实安装后必须立即：

1. 用 `hermes skills list` 确认 vNext 已启用；
2. 用 `doctor` 确认 vNext 版本、生产门面、危险命令和旧冲突状态；
3. 在隔离/受控会话跑推荐、空候选、非法输出和反馈；
4. 保存安装回执路径，执行一次回滚演练。

## cron

计划固定为：

- `bilibili-curator-vnext-daily-health`：每日 15:00
- `bilibili-curator-vnext-weekly-profile`：每周日 15:30

两项都绑定 vNext Skill 和 `/Users/mac/Documents/bilibili-curator-agent-next`。安装器按名称和时间幂等；同名异时拒绝覆盖；卸载只删除这两个精确名称。

cron 真实安装和移除也必须同时提供项目确认词与真实 profile 批准词。

## 尚未完成

- 未在默认 Hermes profile 安装或切换触发词。
- 未在真实 Hermes 会话完成自然语言推荐和反馈闭环。
- 未实际创建或手动触发两项 cron。
- 最终回滚演练与 QA 报告待真实安装批准后完成。
