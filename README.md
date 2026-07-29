# B站个人内容策展 Agent

一个以长期用户记忆为核心、由 Hermes 完成语义判断、由本地代码保护数据和硬约束的个人内容策展系统。默认推荐一个 B站内容，最多三个。

## 当前状态

- TASK-001～014 已完成。
- TASK-014 Phase E 已通过自动化 QA、Hermes 真实复测和产品验收。
- TASK-015 的 vNext Skill 已安装到默认 Hermes profile；旧冲突已备份并完成真实
  自然语言与回滚演练，cron 按本轮产品边界暂不安装。
- TASK-016 等待 Skill 实装、真实场景供给和 3～7 天灰度。
- TASK-018 已交付本机推荐/反馈 API、近期硬去重和展示前实时可用性检查。
- 正式画像与正式内容写入闸门仍关闭。

项目不登录 B站，不读取 Cookie、Token、密码或浏览器登录数据。

## 唯一生产链路

```text
用户场景
→ ProductionRuntime
→ 场景编译
→ Phase E 画像/画像策展
→ realtime-hard-v2 硬过滤
→ 必要的内容复审
→ 联合召回
→ Hermes 终选
→ 同一合法快照内确定性回退
→ 展示与自然反馈
```

Path B 是默认路线。Path A 只作为内部故障回退保留至 2026-10-23；旧 Demo、A/B 挽具和 LangGraph 编排入口已经归档，不能用于生产。

## 环境

- Node.js 20 或更高版本
- 当前生产代码没有第三方运行依赖

```bash
npm install
npm test
```

## 常用命令

### 本机推荐 API

```bash
npm run serve
```

启动结果会输出本机 URL 和本次会话令牌。客户端只能访问 `127.0.0.1`，并通过
`Authorization: Bearer <token>` 或 `X-Curator-Token` 传递令牌。

```bash
curl -X POST http://127.0.0.1:3210/recommend \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <token>' \
  -d '{"request_id":"req_example-001","profile_id":"profile_tech_analyst","scene_id":"scene_commute"}'
```

接口默认只返回一个视频。它会排除最近 50 次已经展示和已经播放的内容，并在展示前
通过 B站公开视频详情接口复核可用性。完整协议见
[`docs/specs/recommendation-api.md`](docs/specs/recommendation-api.md)。

### 生产运行

```bash
# 查看生产状态与环境问题
npm run runtime -- doctor
npm run runtime -- status

# 创建影子推荐运行
printf '%s\n' \
  '{"profile_id":"profile_tech_analyst","scene_id":"scene_commute","mode":"shadow"}' \
  | npm run recommend -- recommend start
```

Hermes 读取返回的 `next_action`，生成对应结构化 JSON，再通过
`recommend continue` 交回。完整协议见
[`docs/specs/production-runtime.md`](docs/specs/production-runtime.md)。

### TASK-014 Phase E 画像

```bash
npm run data-readiness -- authorization status
npm run data-readiness -- evidence list

npm run profile-preview -- filter \
  --batch-id <batch_id> \
  --model <model> \
  --provider <provider> \
  --concurrency 3 \
  --resume true \
  --confirm SEND_CURATOR_EVIDENCE_TO_HERMES

npm run profile-preview -- run-filtered \
  --batch-id <batch_id> \
  --model <model> \
  --provider <provider> \
  --confirm SEND_CURATOR_EVIDENCE_TO_HERMES
```

画像设置页：

```bash
npm run profile-settings
```

### 内容池

```bash
# 只采集和校验，不替换当前池
npm run update-pool:dry-run

# 原子更新；失败自动保留或恢复旧池
npm run update-pool

# 固定公开评价集
npm run evaluate-tags
```

### Hermes Skill

以下命令只读，不修改默认 Hermes：

```bash
npm run test:task015
node --test tests/task-018-recommendation-api.test.mjs
npm run hermes-skill -- package check
npm run hermes-skill -- install plan
npm run hermes-skill -- cron plan
```

当前默认 Hermes profile 已启用 `bilibili-curator-vnext` 0.1.0。真实安装、
冲突 Skill 移动和 cron 变更始终需要各自的双重批准；本轮没有安装 cron。

## QA

```bash
npm test
npm run test:task013
npm run test:task014
npm run test:task015
```

历史阶段的独立 smoke/契约命令仍可用于维护当前四个 Hermes 业务模块，但它们不是生产控制入口。

## 文档入口

- [项目定义](docs/PROJECT.md)
- [当前状态](docs/STATUS.md)
- [系统架构](docs/ARCHITECTURE.md)
- [当前决策](docs/DECISIONS.md)
- [隐私边界](docs/PRIVACY.md)
- [测试策略](docs/TESTING.md)
- [数据与运行规格](docs/specs/)
- [已完成任务](tasks/completed/)
- [历史归档](archive/README.md)

## 真相源与本机状态

- 结构化代码和文档以当前仓库非 `archive/` 文件为准。
- `.runtime/production/` 保存本机私有运行状态、证据、过滤账本和预览，不进入 Git。
- `data/user-profiles.json`、`data/scene-cards.json` 和 `data/content-pool.json` 是当前结构化输入。
- Hermes memory 只保存短可读投影，不是画像、证据或反馈的业务数据库。

## 团队协作

- 产品负责人：批准目标、隐私边界、正式写入与发布。
- ChatGPT：需求、方案、实现、自动测试和 QA。
- Hermes：主要交互、真实运行与实机验收。
- Claude：按需独立技术审查。

协作规则见 [AGENTS.md](AGENTS.md)。
