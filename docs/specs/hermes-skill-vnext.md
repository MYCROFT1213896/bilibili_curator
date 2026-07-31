# Hermes Skill 打包、安装与回滚规格

最后复核：2026-07-31。

**状态**：TASK-022-E 仓库包与隔离加载已完成；默认 `~/.hermes` 安装、真实 cron、真实个人数据和
产品质量验收尚未获单独批准、尚未执行。

## 仓库包

包目录：`hermes-skill/bilibili-curator-vnext/`，版本 `0.2.0`。

包只包含：

- `SKILL.md`：Hermes 的统一工作手册；
- `manifest.json`：版本、冲突、唯一工具和 cron 计划。

旧四角色提示词和 CHANGELOG 已移除。Skill frontmatter 只保留 `name` 与触发型 `description`；版本
只以 manifest 为准。该包面向 Hermes，不生成 Codex 的 `agents/openai.yaml`。

唯一允许的业务命令是：

```bash
node tools/curator-host-cli.mjs
```

Skill 不直接编辑画像、内容池、队列、反馈或运行状态，不调用旧 runtime/data-readiness/profile-preview，
也不提取 Cookie、Token、UID 或登录凭据。

## 静态检查

```bash
npm run hermes-skill -- package check
/Users/mac/.hermes/hermes-agent/venv/bin/python3 \
  /Users/mac/.codex/skills/.system/skill-creator/scripts/quick_validate.py \
  hermes-skill/bilibili-curator-vnext
```

仓库检查验证必需文件、frontmatter、SemVer、唯一宿主入口、危险凭据模式和旧入口残留。官方
Skill Creator 校验器在 Hermes 自带的隔离 Python（含 PyYAML）中运行，不修改系统 Python。

## 可回滚安装器

Hermes 0.19 的 `skills install` 不接受普通本机目录，因此仓库管理器执行受控本地安装：

1. 校验仓库包并只读检测冲突；
2. 把同名旧版本和精确冲突 Skill 移入单次备份；
3. 复制到临时目录并再次校验；
4. 原子切换目标目录并写 `0600` 回执；
5. 中途失败自动恢复已移动内容；回滚按回执恢复。

只读命令：

```bash
npm run hermes-skill -- install plan
npm run hermes-skill -- cron plan
```

真实 Skill 安装需要同时提供：

- `INSTALL_BILIBILI_CURATOR_VNEXT`
- `PRODUCT_OWNER_APPROVED_REAL_HERMES_INSTALL`

没有双重确认时，管理器在创建备份或修改默认 profile 前拒绝。

## TASK-022-E 隔离加载结果

2026-07-31 使用 `mktemp` 创建临时 `HERMES_HOME` 和隔离 skills/backups 目录：

- 可回滚安装器成功安装 `0.2.0` 并生成回执；
- Hermes Agent `0.19.0` 的 `skills list --source local --enabled-only` 将其识别为
  `bilibili-curator-vnext / local / enabled`；
- `hermes prompt-size --json` 离线加载成功，skills index 只包含这一项；
- 安装计划再次校验通过；
- 临时目录在 smoke 后删除。

本次没有复制默认配置、凭据、memory、gateway、业务状态或 cron，也没有调用模型/provider。自然语言
路由另由全新只读审查代理按推荐、反馈和每日维护三条路径做前向测试；真实个人推荐质量仍需单独验收。

## cron

仓库只准备一个计划：

- `bilibili-curator-vnext-daily-maintenance`：每日 15:00；
- 绑定本 Skill 和 `/Users/mac/Documents/bilibili-curator-agent-host-architecture`；
- 提示只允许通过 `node tools/curator-host-cli.mjs maintenance daily` 幂等推进。

旧的“每日内容健康 + 每周画像”双任务已从 manifest 和管理器移除。安装器按精确名称和时间幂等；
同名异时拒绝覆盖；卸载只删除这个精确名称。真实安装或移除都需要项目确认与真实 profile 批准。

## 尚未授权或完成

- 未修改默认 `~/.hermes/skills`、冲突 Skill 或默认 memory；
- 未创建、触发或移除真实 Hermes cron；
- 未导入真实增量行为、刷新真实内容或生成真实预设队列；
- 未执行产品负责人用户可感知的推荐质量验收；
- 未 push、merge，也未启动 TASK-022-F 的冻结代码删除。
