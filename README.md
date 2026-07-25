# B站个人内容策展 Agent

一个拥有长期用户记忆的个人内容策展系统，帮助你在睡前、通勤等场景快速找到想看的B站视频，减少选择成本。

---

## 当前可运行版本

TASK-005/006/008/012/013 已完成。TASK-014 与 TASK-015 正在并行实施：`profile_real_user` 的真实数据授权、首批 80 条精选行为证据和 Hermes 初始画像影子预览已经完成，仓库内 vNext Hermes Skill 也已通过隔离加载；正式画像仍待产品确认，默认 Hermes profile 和 cron 尚未修改。后续还需画像正式初始化、真实内容供给、Skill 正式安装和 TASK-016 灰度发布。系统不登录 B站，也不读取 Cookie、Token 或浏览器登录数据。

环境要求：Node.js 20 或更高版本。

```bash
# 查看帮助
node demo/cli.mjs --help

# 迁移期间按 TASK-008 兼容资格获取一条推荐（同时保留 Top 20 候选）
node demo/cli.mjs --profile calm --scene sleep --eligibility-mode legacy-v1

# 验证 TASK-012 严格实时硬约束；当前无屏幕场景可能因待复审而没有候选
node demo/cli.mjs --profile tech --scene commute --eligibility-mode realtime-hard-v2

# 对上一次推荐反馈；资格策略必须与产生推荐时一致
node demo/cli.mjs --profile calm --scene sleep --eligibility-mode legacy-v1 --feedback like

# 清空该画像的本地反馈状态
node demo/cli.mjs --profile calm --reset

# 运行全部单元测试和 CLI 集成测试
npm test

# TASK-012 阶段 2：安全冒烟与节点契约专项测试
npm run smoke:task012-stage2
npm run test:task012-stage2

# TASK-012 阶段 3：场景编译器安全冒烟与专项测试
npm run smoke:task012-stage3
npm run test:task012-stage3

# TASK-012 阶段 4：内容分析、可听性复审与固定反例评价
npm run smoke:task012-stage4
npm run test:task012-stage4

# TASK-012 阶段 5：画像策展影子预览、撤销与采用闸门
npm run smoke:task012-stage5
npm run test:task012-stage5

# TASK-012 阶段 6：六路联合召回、终选边界与当前快照回退
npm run smoke:task012-stage6
npm run test:task012-stage6

# TASK-012 阶段 7：LangGraph 薄编排、暂停恢复、固定评价与版本回退
npm run smoke:task012-stage7
npm run test:task012-stage7
node tools/orchestration-cli.mjs acceptance

# TASK-013：统一生产门面、六节点真实 adapter 与跨进程恢复
npm run test:task013
node tools/curator-runtime-cli.mjs doctor
node tools/curator-runtime-cli.mjs status

# TASK-014：授权、精选行为证据与初始画像影子预览
npm run test:task014
npm run data-readiness -- authorization status
npm run data-readiness -- authorization template
npm run profile-preview -- --help

# TASK-015：Skill 包与安装计划（以下三项均只读）
npm run test:task015
npm run hermes-skill -- package check
npm run hermes-skill -- install plan
npm run hermes-skill -- cron plan

# 创建 shadow 推荐运行（也可从 stdin 传入自然语言场景）
printf '%s\n' '{"profile_id":"profile_tech_analyst","scene_id":"scene_commute","mode":"shadow"}' \
  | node tools/curator-runtime-cli.mjs recommend start

# 先采集并校验，不修改当前内容池
npm run update-pool:dry-run

# 正式更新；替换前备份，替换后自动运行回归测试
npm run update-pool

# 配置模型后实时标注固定 30 条黄金集；未配置时评价当前内容池
npm run evaluate-tags
```

反馈状态按画像保存在 `data/.feedback-state.<profile>.json`，不会提交到 Git。状态损坏或不可读时，CLI 会使用空状态继续推荐并显示警告。

生产运行状态保存在 `.runtime/production/`，不会提交到 Git。Hermes 只需消费返回的 `next_action` 并通过 `recommend continue` 交回结构化输出；完整协议见 [`docs/specs/production-runtime.md`](docs/specs/production-runtime.md)。正式画像和内容写入闸门默认关闭。

TASK-014 的真实数据授权已按产品负责人 2026-07-25 的决定配置在 Git 忽略的私有运行目录。当前合法画像预览仍为影子状态，产品负责人确认前不会写入正式画像；详见 [`docs/specs/data-readiness.md`](docs/specs/data-readiness.md)。

TASK-015 的仓库包位于 `hermes-skill/bilibili-curator-vnext/`。只读检查和仓库内隔离加载不修改默认 Hermes；真实 Skill、冲突旧 Skill 和 cron 的变更需要单独批准，详见 [`docs/specs/hermes-skill-vnext.md`](docs/specs/hermes-skill-vnext.md)。

推荐资格默认使用 `realtime-hard-v2`。它在唯一资格函数中执行可用性、广告、屏蔽、反馈状态、场景时长、排除项、最低质量，以及无屏幕场景的可听性和画面依赖门槛。`legacy-v1` 只用于迁移兼容，会跳过新增场景硬约束；不能把它的推荐当作严格听觉场景已经合规。

内容池更新失败、有效视频不足 300 条、schema 校验失败或回归测试失败时，旧池保持可用；回归失败会自动回滚。更新前备份位于 `data/.content-pool.backup.json`，运行日志位于 `logs/pool-updates/`，两者均不会提交到 Git。

按单一画像采集可使用：

```bash
node scripts/update-content-pool.mjs --profile=profile_tech_analyst
```

### 启用 LLM 内容标签

方式一：只在当前终端设置：

```bash
export OPENAI_API_KEY="你的 API Key"
# 可选；默认 gpt-5.6-terra
export OPENAI_MODEL="gpt-5.6-terra"
npm run update-pool:dry-run
```

方式二：在项目根目录创建权限为 `0600` 的 `.env`，写入相同的 `OPENAI_API_KEY`、可选的 `OPENAI_MODEL` 和 `OPENAI_BASE_URL`。更新、评价与画像命令会读取这三个白名单字段，不执行变量展开，也不会覆盖终端中已存在的配置；`.env` 不会提交到 Git。

使用 DeepSeek 时，例如：

```env
OPENAI_BASE_URL=https://api.deepseek.com
OPENAI_API_KEY=你的 DeepSeek API Key
OPENAI_MODEL=deepseek-v4-flash
```

之后只修改 `OPENAI_MODEL` 即可切换 DeepSeek 模型。

更新默认按 15 条/批、4 并发处理，复用 7 天内同 ID 且标题未变化的 llm-v1 标签。单次运行有 30 次调用、40 万 Token 和 2 美元硬上限；失败或超预算的视频自动保留 rule-v1。

分区配额同时来自全部用户画像和运行时读取的全部 Scene Card。Planner 通过规范词表与分区映射反查需求；新增、删除或修改场景的 topics/content_types 后，下次更新自动改变采集计划，无需为某个场景修改代码。

### 旧版手动画像工具（部署迁移期间保留）

以下是 TASK-005 遗留的手动画像入口，用于兼容和回退，不是 TASK-014 的默认 Hermes 长期维护链路。新链路必须先完成 `data-readiness` 授权，再由规则精选行为证据。若需使用旧入口，先按 [`data/user-data/README.md`](data/user-data/README.md) 手动准备 `follows.json` 和 `favorites.json`，确认其中不含 UID、Cookie、Token、密码和观看历史后运行：

```bash
npm run generate-profile -- --confirm-send
```

这会把关注名称、收藏标题、UP 主和分区发送给配置的大模型 API，并在 `data/user-profiles.json` 中新增或更新 `profile_real_user`。不加 `--confirm-send` 不会发送；avoidance 默认空，只能通过单独的 `--avoidance=路径` 明确提供。

TASK-005 新增观看历史驱动的 Profile v3。把主动导出的观看历史放到 `data/user-data/watch-history.json` 后，可以先用完全本地模式验证：

```bash
# 本地规则生成，不调用外部模型
npm run refresh-profile -- --confirm-send --local-only

# 使用已配置的大模型；15 条/批，7 天缓存，成本上限 2 美元
npm run refresh-profile -- --confirm-send

# 查看长期、短期、反馈、手动和最终生效权重
npm run show-profile -- --profile profile_real_user

# 手动修正后立即生效
npm run profile -- set --profile profile_real_user --group topics --key 科技 --weight 0.8
npm run profile -- avoid --profile profile_real_user --group topics --key 搞笑
```

画像每次写入都使用原子替换。刷新前会在 `data/user-profiles-history/` 留下周快照；长期层每周单项最多变化 0.09，最终权重变化超过 0.5 时拒绝覆盖旧画像。`like` 会增加 0.05，`dislike` 会降低 0.15，同一反馈重复执行不会重复累加。

运行 `npm run schedule-profile-refresh` 可安装本机 launchd 任务，每周日 00:00 执行；Mac 当时休眠时会在唤醒后补跑。安装脚本只写本机 `~/Library/LaunchAgents`，不会把密钥写入配置。删除个人画像、反馈和快照中的对应记录需要显式确认：

```bash
npm run profile -- delete --profile profile_real_user --confirm-delete
```

北京时间每天 15:00 的 cron 示例见 `scripts/schedule-daily-update.sh`。安装前请把注释里的项目路径替换为本机绝对路径，再通过 `crontab -e` 添加；若 cron 找不到 Node.js，请设置 `NODE_BIN=/Node绝对路径`。脚本本身不会擅自修改系统的 crontab。

推荐核心位于 `src/recommendation-core/`，公开数据采集层位于 `src/data-collection/`，数据规格见 `docs/specs/`。

---

## 🚀 快速开始

### 如果你是产品负责人

**第一步**：阅读 [产品负责人快速指南](docs/PRODUCT_OWNER_GUIDE.md)（3分钟）

**第二步**：召唤 Hermes（私人助理），说"开始工作"

**第三步**：根据 Hermes 的汇报，做出产品决策

**不需要懂技术**，Hermes 会用大白话告诉你一切。

---

### 如果你是 Hermes

阅读 [.hermes.md](.hermes.md)，了解私人助理和实机测试职责。

**每次对话开始时主动汇报**：
- 用大白话说明当前进度
- 告诉产品负责人为什么停下来
- 明确需要产品负责人做什么决策

---

### 如果你是 Claude

阅读 [CLAUDE.md](CLAUDE.md)。Claude 是按需技术外援，只在产品负责人需要第二意见时独立审查。

---

### 如果你是 ChatGPT

阅读 [DEVELOPER.md](DEVELOPER.md)，负责需求、技术方案、代码、自动测试和独立代码 QA 的完整闭环。

---

## 📚 文档导航

### 核心文档
- [团队协作规则](AGENTS.md) - 角色分工、决策权限、沟通机制
- [项目定义](docs/PROJECT.md) - 产品愿景和核心原则
- [当前状态](docs/STATUS.md) - 项目进度和待办事项
- [完整工作流程](docs/WORKFLOW.md) - 任务生命周期和冷启动路径

### 角色指南
- [产品负责人快速指南](docs/PRODUCT_OWNER_GUIDE.md) - 用大白话写的完整指南
- [如何召唤不同的 Agent](docs/HOW_TO_SUMMON_AGENTS.md) - 何时召唤谁
- [私人助理 + 实机测试](.hermes.md) - Hermes 的工作方式
- [按需技术外援](CLAUDE.md) - Claude 的职责
- [全流程开发](DEVELOPER.md) - ChatGPT 的职责

### 技术文档
- [系统架构](docs/ARCHITECTURE.md) - 核心模块和数据流
- [测试策略](docs/TESTING.md) - 单元/集成/端到端测试
- [隐私边界](docs/PRIVACY.md) - 数据收集和保护原则
- [决策记录](docs/DECISIONS.md) - 重要技术选择
- [TASK-001 迁移记录](docs/TASK-001-MIGRATION.md) - 已迁移资产、排除范围和验证证据
- [数据规格](docs/specs/) - Scene Card、用户画像和内容池结构

### 任务管理
- [任务卡模板](tasks/TEMPLATE.md) - 创建新任务的模板
- `tasks/backlog/` - 待办任务
- `tasks/in-progress/` - 方案、开发、代码 QA 或实机验证中
- `tasks/completed/` - 已完成

`tasks/approved/` 和 `tasks/review/` 仅保留历史兼容，不用于新流程。

---

## 🎯 项目核心原则

1. **用户长期记忆是核心资产** - 推荐是调用记忆的结果
2. **从自然行为获得反馈** - 不以问卷为主要方式
3. **隐私优先** - 只收集必要数据，明确授权
4. **降级策略** - 每个功能都有失败处理
5. **文档驱动协作** - 项目事实以文档为准，不依赖聊天记忆

---

## 👥 团队角色

| 角色 | 负责人 | 核心职责 |
|------|--------|----------|
| **产品负责人** | 人类 | 最终决策 |
| **ChatGPT** | AI Agent | 需求、方案、实现、自动测试和代码 QA |
| **Hermes** | AI Agent | 进度汇报、大白话翻译、真实环境测试 |
| **Claude** | AI Agent | 按需独立第二意见 |

---

## 🔄 任务状态流转

```
BACKLOG → IN_PROGRESS → COMPLETED
```

详见 [完整工作流程](docs/WORKFLOW.md)

---

## 📖 推荐阅读顺序

### 产品负责人
1. [产品负责人快速指南](docs/PRODUCT_OWNER_GUIDE.md) ⭐
2. [如何召唤不同的 Agent](docs/HOW_TO_SUMMON_AGENTS.md)
3. [项目定义](docs/PROJECT.md)

### Hermes
1. [.hermes.md](.hermes.md) ⭐
2. [团队协作规则](AGENTS.md)
3. [完整工作流程](docs/WORKFLOW.md)

### ChatGPT（全流程开发）

1. [DEVELOPER.md](DEVELOPER.md) ⭐
2. [团队协作规则](AGENTS.md)
3. [测试策略](docs/TESTING.md)

### Claude（按需技术外援）

1. [CLAUDE.md](CLAUDE.md) ⭐
2. [团队协作规则](AGENTS.md)
3. [系统架构](docs/ARCHITECTURE.md)

---

## 🆘 如果迷路了

不知道该做什么？召唤 Hermes，说：
```
我不知道现在该做什么，给我汇报一下当前状态
```

Hermes 会重新梳理进度，告诉你下一步。

---

## 📝 许可证

本项目仅供个人学习和使用。
