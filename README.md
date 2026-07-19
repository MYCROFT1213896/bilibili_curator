# B站个人内容策展 Agent

一个拥有长期用户记忆的个人内容策展系统，帮助你在睡前、通勤等场景快速找到想看的B站视频，减少选择成本。

---

## 当前可运行基线

TASK-001 已迁入零外部依赖的规则推荐核心、4 张 Scene Card、3 份 mock 用户画像和 500 条 mock 内容。当前只使用模拟数据，不登录 B 站，也不读取 Cookie、Token 或浏览器数据。

环境要求：Node.js 20 或更高版本。

```bash
# 查看帮助
node demo/cli.mjs --help

# 获取一条推荐（同时保留 Top 20 候选）
node demo/cli.mjs --profile calm --scene sleep

# 对上一次推荐反馈；支持 like/dislike/skip/not_fit_scene/later/played
node demo/cli.mjs --profile calm --scene sleep --feedback like

# 清空该画像的本地反馈状态
node demo/cli.mjs --profile calm --reset

# 运行全部单元测试和 CLI 集成测试
npm test
```

反馈状态按画像保存在 `data/.feedback-state.<profile>.json`，不会提交到 Git。状态损坏或不可读时，CLI 会使用空状态继续推荐并显示警告。

核心代码位于 `src/recommendation-core/`，数据规格见 `docs/specs/`，迁移边界和验证证据见 [TASK-001 迁移记录](docs/TASK-001-MIGRATION.md)。

---

## 🚀 快速开始

### 如果你是产品负责人

**第一步**：阅读 [产品负责人快速指南](docs/PRODUCT_OWNER_GUIDE.md)（3分钟）

**第二步**：召唤 Hermes（私人助理），说"开始工作"

**第三步**：根据 Hermes 的汇报，做出产品决策

**不需要懂技术**，Hermes 会用大白话告诉你一切。

---

### 如果你是 Hermes

阅读 [.hermes.md](.hermes.md)，了解你的双模式工作方式（私人助理 + 产品经理）。

**每次对话开始时主动汇报**：
- 用大白话说明当前进度
- 告诉产品负责人为什么停下来
- 明确需要产品负责人做什么决策

---

### 如果你是 Claude Code（技术负责人兼QA）

阅读 [CLAUDE.md](CLAUDE.md)，了解你的职责：
- 设计技术方案
- 代码审查
- 独立验证和 QA

**重要**：不要直接向产品负责人输出技术术语，通过 Hermes 翻译。

---

### 如果你是 ChatGPT（开发工程师）

阅读 [DEVELOPER.md](DEVELOPER.md)，了解你的职责：
- 执行已批准的技术方案
- 代码实现和单元测试
- 不能自行验收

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
- [私人助理 + 产品经理](.hermes.md) - Hermes 的工作方式
- [技术负责人兼QA](CLAUDE.md) - Claude Code 的职责
- [开发工程师](DEVELOPER.md) - ChatGPT 的职责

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
- `tasks/approved/` - 已批准任务
- `tasks/in-progress/` - 开发中
- `tasks/review/` - 待审查
- `tasks/completed/` - 已完成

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
| **Hermes** | AI Agent | 进度汇报、需求分析（自动模式切换）|
| **Claude Code** | AI Agent | 技术方案、代码审查、QA |
| **ChatGPT** | AI Agent | 代码实现、单元测试 |

---

## 🔄 任务状态流转

```
BACKLOG → APPROVED → IN_PROGRESS → READY_FOR_REVIEW → ACCEPTED → COMPLETED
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

### Claude Code（技术负责人）
1. [CLAUDE.md](CLAUDE.md) ⭐
2. [团队协作规则](AGENTS.md)
3. [系统架构](docs/ARCHITECTURE.md)
4. [测试策略](docs/TESTING.md)

### ChatGPT（开发工程师）
1. [DEVELOPER.md](DEVELOPER.md) ⭐
2. [团队协作规则](AGENTS.md)
3. [测试策略](docs/TESTING.md)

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
