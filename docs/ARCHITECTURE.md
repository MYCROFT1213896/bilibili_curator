# 当前系统架构

最后复核：2026-07-28。

本文件只描述当前生产结构。历史 Demo、A/B 挽具、LangGraph 编排和规则型画像生成见 [`archive/`](../archive/README.md)。

## 1. 设计原则

1. Hermes 负责需要语义理解的判断；Node.js 负责确定性边界。
2. 推荐只能来自同一份 `realtime-hard-v2` 合法候选快照。
3. 用户长期记忆是核心资产，正式写入必须可审计、可撤销。
4. 所有个人数据先授权、最小化，再进入 Hermes。
5. 失败时保留上一份有效画像、内容池和合法候选，不扩大权限或硬约束。

## 2. 生产控制面

`ProductionRuntime` 仍是唯一推荐业务状态控制器。它有两个薄门面：

- `tools/curator-runtime-cli.mjs`：供 Hermes 和维护命令使用；
- `tools/curator-api.mjs`：供本机 App 一次性推荐和反馈使用。

两个门面共享同一套 Runtime、硬约束、账本和反馈状态，不复制推荐逻辑：

```text
recommend start
  → scene_compiler
  → profile_curator
  → hard_filter
  → content_analyst（按需）
  → recall
  → final_curator
  → completed / degraded
```

Hermes 只消费每轮返回的 `next_action`，并通过 `recommend continue` 提交对应 JSON。运行状态保存在 `.runtime/production/`，使用 `0700/0600` 权限、校验和、原子替换、上一快照恢复、运行锁和幂等 action。

生产控制器直接复用四个业务模块：

- `src/scene-compiler/`
- `src/profile-curator/`
- `src/content-review/`
- `src/joint-curation/`

`src/hermes-contracts/` 提供 Schema、语义校验、隐私扫描和确定性回退。这些模块来自早期任务，但仍是当前生产依赖，不属于历史链路。

## 3. 当前推荐链路

```mermaid
flowchart LR
    U["用户场景"] --> R["ProductionRuntime"]
    R --> S["场景编译"]
    S --> P["画像策展 / 已验收画像摘要"]
    P --> H["realtime-hard-v2 硬过滤"]
    H --> C["按需内容复审"]
    C --> J["六路联合召回"]
    J --> F["Hermes 终选"]
    F --> G{"候选、版本、证据合法吗"}
    G -->|是| O["推荐 1 个，最多 3 个"]
    G -->|否| B["同一合法快照内确定性回退"]
    B --> O
    O --> E["shown / played / like / dislike / skip 等反馈"]
    E --> R
```

联合召回综合场景、长期兴趣、近期变化、创作者关系、探索和明确请求。Path B 是默认路线。Path A 仅保留在推荐核心内部作故障回退至 2026-10-23，不再保留独立 Demo 或实验 CLI。

关键模块：

- `src/api/`：本机令牌 API、请求幂等和一次性推荐服务。
- `src/recommendation-core/`：唯一资格判断、基础打分、反馈状态和 Path A 回退。
- `src/joint-curation/`：合法快照上的联合召回、终选请求和结果解析。
- `src/harness/`：仅保留生产仍需的事件、账本、反馈状态和画像摘要基础设施。
- `src/production-runtime/`：跨进程状态机、版本闸门、doctor、正式提交和撤销。

## 4. TASK-014 Phase E 画像链路

```text
明确授权的本机来源
→ 白名单解析、去重和事实校验
→ BehaviorEvidenceBatch
→ 时间升序、会话边界优先切片
→ Hermes 保守语义去噪（默认 3 路并发）
→ 私有可续跑过滤账本
→ 保留原始事实 + 保留/核心统计
→ Hermes 单次完整画像
→ 本地契约校验
→ ready 影子预览
```

实现：

- `src/data-readiness/authorization.mjs`：授权和字段边界。
- `behavior-evidence.mjs`：最小化事实、时间分布和确定性切片。
- `evidence-filter.mjs`：K/U/R/D 过滤契约、账本、断点和并发提交。
- `profile-preview.mjs`：过滤后画像请求、校验和影子预览。
- `profile-adjudication.mjs`：可选高级裁决。
- `profile-initializer.mjs`：正式初始化闸门与快照。
- `profile-settings.mjs`：自然语言偏好与本机设置。

过滤阶段不把低完播、时间集中或单次跳过解释为厌恶、自动播放或生活状态。正式画像写入仍需独立产品批准。

## 5. 内容池链路

```text
B站公开 API
→ 热门/分区 + 运行时 Scene Card 驱动的公开关键词定向采集
→ 按 Scene Card 时长预筛
→ rule-v1 粗标签
→ 可选 LLM 增强
→ Schema 4.0
→ 去重和数量门槛
→ 回归检查
→ 原子替换内容池
```

关键模块：

- `src/data-collection/`：公开 API、计划器、粗标签、LLM 增强和内容池构建。
- `video-availability.mjs`：在展示前以公开详情接口复核最终候选；网络无法验证时不展示未经验证的视频。
- `scripts/update-content-pool.mjs`：dry-run、备份、原子写入和失败回滚。
- `tools/strict-supply-diagnostics.mjs`：按 `realtime-hard-v2` 和场景语义匹配复核真实供给。
- `src/content-review/`：只对高价值、关键字段低置信度的候选做按需复审。

明确声明纯音频格式且不含视觉形式冲突的公开标题/简介，可以作为可追踪的关键听觉元数据证据。
普通视频不能仅凭宽泛标题把可听性升级为 `known`，仍需合法获得的字幕、章节或音频摘要等深度证据。
定向采集项只是总池中的保留来源，不改变 `total-pool-v1`：场景候选仍是可重建视图，不能反向裁剪长期内容真相。
关键词、配额、时长和 `suitable_scenes` 都从本次运行传入的 Scene Card 派生；代码不保存睡前、专注、电台等固定场景 ID。
因此场景编辑器未来新增、改名或删除场景时，不需要同步修改采集器、规则标签器或 LLM 枚举。
Scene Card 的产品状态与供给能力分离：`draft` 卡可以驱动采集和诊断，但只有 `type=preset` 的卡会进入 Hermes 场景编译模板与预设回退。

## 6. 画像和反馈基础设施

`src/user-memory/` 只保留当前生产仍需的部分：

- `profile-schema.mjs`：Profile v3 结构、手动覆盖和合成。
- `profile-store.mjs`：私有原子存储、快照和删除。
- `feedback-applier.mjs`：明确反馈对账。
- `watch-history-parser.mjs`：TASK-014 白名单解析复用。
- `taste-profiles.mjs`：现有 Profile v3 与推荐兼容所需的口味结构。

旧规则型画像生成、嵌入映射、CLI 可视化和每周 launchd 刷新已归档，不再与 Phase E 并行维护。

## 7. Hermes Skill 与定时任务

仓库包位于 `hermes-skill/bilibili-curator-vnext/`，只允许调用：

- `tools/curator-runtime-cli.mjs`
- `tools/data-readiness-cli.mjs`
- `tools/profile-preview-cli.mjs`

真实安装由 `src/hermes-skill/` 管理，使用静态扫描、冲突备份、临时复验、原子切换和私有回执。每日 15:00 内容池健康检查、每周日 15:30 增量画像维护都由 Hermes cron 管理；旧 crontab 和 launchd 脚本已归档。

## 8. 正式写入与失败降级

- 默认模式为 `shadow`。
- 正式画像和内容写入要求有效部署闸门及精确 scope。
- 写入前保存私有快照；版本漂移时拒绝覆盖。
- Hermes 非法或不可用：使用确定性回退或保持旧状态。
- 空合法候选：明确不推荐，不切换旧宽松策略。
- 本机 API 的 Hermes 不可用路径：固定 Scene Card 使用当前快照内确定性终选，
  标记为 `degraded`；自然语言临时场景仍交给 Hermes Skill。
- `realtime-hard-v2` 对最近 50 次已经展示和已经播放的视频做硬排除。
- 终态运行默认保留 30 天，删除必须先预览再确认。

## 9. 当前目录职责

| 目录 | 职责 |
|---|---|
| `src/api/` | 本机推荐/反馈 API 与一次性应用服务 |
| `src/production-runtime/` | 唯一生产状态控制器 |
| `src/data-readiness/` | 授权行为证据和 Phase E 画像 |
| `src/recommendation-core/` | 唯一资格判断和确定性回退 |
| `src/{scene-compiler,profile-curator,content-review,joint-curation}/` | 四个生产业务边界 |
| `src/hermes-contracts/` | 公共契约与守卫 |
| `src/data-collection/` | 公开内容池 |
| `src/hermes-skill/` | Skill/cron 安装与回滚 |
| `tools/` | 当前 CLI 门面与维护入口 |
| `docs/specs/` | 当前详细规格 |
| `archive/` | 不参与生产的历史材料 |
