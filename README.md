# B站个人内容策展 Agent

一个以长期用户记忆为核心、由 Hermes 完成语义判断、由本地工具保护授权、数据和硬约束的个人内容策展系统。默认推荐一个 B站内容，最多三个。

## 当前状态

TASK-022 已完成工程实现、默认 Hermes Skill 安装和首轮真实链路验证：

- 唯一仓库工具门面是 `node tools/curator-host-cli.mjs`；
- Hermes 是唯一宿主 Agent，仓库 Skill 只编排受控工具，不直接编辑业务状态；
- 已覆盖画像维护、简短描述场景编译、增量行为与公开内容池管理、实时终选和每日预设队列；
- 旧六节点 `ProductionRuntime`、旧 API/CLI、Profile v3 软打分、层级 taxonomy、taste profile 与
  六通道召回已经物理删除；
- 实机发现的 SceneSpec 十字段契约和预设场景缺口已转交 TASK-023；cron、场景激活与正式质量验收尚未发布。

项目不登录 B站，不读取 Cookie、Token、密码或浏览器登录数据。新增真实数据来源、cron 安装、远端推送、
正式发布和旧工作树删除仍需单独批准。

## 架构概览

### 当前架构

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

上述测试覆盖当前宿主基线，但不能单独替代 Hermes 实机与用户可感知验收。测试分类和阶段闸门见
[`docs/TESTING.md`](docs/TESTING.md)。

## 操作边界

- `curator-host-cli` 支持 doctor、behavior、profile、scene、settings、content、recommend、queue 和 maintenance；
- 旧 runtime/API/data-readiness/profile-curator/joint-curation 命令已删除，不再提供兼容入口；
- `src/profile-minimal/` 只保留迁移 manifest 批准的四个正式文件和重建的 `index.mjs`；
- `taxonomy.mjs` 基础词表保留，`taxonomy-hierarchy.mjs` 层级语义匹配已删除；
- `.runtime/` 保存本机私有数据并由 Git 忽略，Hermes memory 不是业务数据库。

## 文档入口

- [项目定义](docs/PROJECT.md)
- [当前状态与实施前置](docs/STATUS.md)
- [当前/目标双状态架构](docs/ARCHITECTURE.md)
- [当前决策](docs/DECISIONS.md)
- [隐私边界](docs/PRIVACY.md)
- [测试策略](docs/TESTING.md)
- [TASK-022 完成卷宗](tasks/completed/TASK-022-推荐宿主架构重构.md)
- [TASK-023 当前实施卡](tasks/backlog/TASK-023-预设场景设计.md)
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
