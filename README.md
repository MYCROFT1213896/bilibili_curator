# B站个人内容策展 Agent

一个以长期用户记忆为核心、由 Hermes 完成语义判断、由本地工具保护授权、数据和硬约束的个人内容策展系统。默认推荐一个 B站内容，最多三个。

## 当前状态

TASK-022 的目标架构已经批准，当前处于 022-A/022-B 完成、022-C 尚未启动的过渡期：

- 当前可执行的仍是旧六节点 `ProductionRuntime`、旧 CLI 和旧 Skill；
- 它们只作为迁移和回归参照，不再作为新功能设计依据；
- 目标是“Hermes 宿主 Agent + Skill 工作手册 + 一个受控 CLI + 本机私有状态”；
- 目标覆盖画像维护、简短描述场景编译、增量行为与公开内容池管理、实时终选和每日预设队列；
- 022-A/022-B 已交付宿主状态、行为事实仓、自然语言画像与临时/预设场景；内容和实时终选待 022-C。

项目不登录 B站，不读取 Cookie、Token、密码或浏览器登录数据。新增真实数据来源、真实 Skill 或 cron
安装、push、merge 和旧工作树删除仍需单独批准。

## 架构概览

### 当前可执行旧基线

```text
用户请求 → ProductionRuntime → 六节点固定编排
→ 旧硬过滤/软打分/联合召回 → Hermes 终选 → 反馈
```

### 已批准目标（未实现）

```text
用户请求或受控定时触发
→ Hermes 宿主 Agent
→ bilibili-curator Skill
→ node tools/curator-host-cli.mjs <domain> <action>
→ 本机私有状态、硬资格、版本与原子发布
→ Hermes 在过滤后公开候选中终选
```

本地工具不做画像偏好、topic、创作者亲和或场景相关性的语义软排序。Hermes 不直接编辑状态，也不
接收原始历史、画像 facts、反馈/设置账本、被过滤候选或凭据。

## 开发环境

- Node.js 20 或更高版本
- 当前旧基线没有第三方运行依赖

```bash
npm install
npm test
```

上述测试目前主要证明旧基线和可保留能力；不能据此宣称 TASK-022 已完成。新测试分类和阶段闸门见
[`docs/TESTING.md`](docs/TESTING.md)。

## 过渡期操作边界

- 旧 `npm run serve`、`npm run runtime`、data-readiness 和 vNext Skill 命令仅用于迁移核对或旧环境维护；
- `curator-host-cli` 当前支持 doctor、behavior、profile、scene 和 settings；content/recommend/queue/maintenance 尚未实现；
- 不从旧工作区整目录复制 `src/profile-minimal/`；必须按迁移 manifest 逐文件核验；
- `taxonomy.mjs` 基础词表保留，只有 `taxonomy-hierarchy.mjs` 层级语义匹配计划删除；
- `.runtime/` 保存本机私有数据并由 Git 忽略，Hermes memory 不是业务数据库。

## 文档入口

- [项目定义](docs/PROJECT.md)
- [当前状态与实施前置](docs/STATUS.md)
- [当前/目标双状态架构](docs/ARCHITECTURE.md)
- [当前决策](docs/DECISIONS.md)
- [隐私边界](docs/PRIVACY.md)
- [测试策略](docs/TESTING.md)
- [TASK-022 实施卡](tasks/backlog/TASK-022-推荐宿主架构重构.md)
- [目标宿主规格](docs/specs/host-agent.md)
- [目标工具规格](docs/specs/host-tools.md)
- [目标状态规格](docs/specs/host-state.md)
- [目标队列规格](docs/specs/queue-selection.md)
- [minimal-profile 迁移清单](docs/migrations/task-022-profile-minimal-manifest.md)
- [历史归档](archive/README.md)

## 团队协作

- 产品负责人：批准目标、隐私边界、真实数据处理和发布；
- ChatGPT：需求、方案、实现、自动测试和 QA；
- Hermes：主要交互、真实运行与实机验收；
- Claude：按需独立技术审查。

协作规则见 [AGENTS.md](AGENTS.md)。
