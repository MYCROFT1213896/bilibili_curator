# 系统架构

最后复核：2026-08-01。

本文件说明 TASK-022 完成后的当前架构，以及仍待 TASK-023 修复和单独批准的发布边界。

## 1. 状态标识

- **当前工程基线**：Hermes 宿主 Agent + Skill + `curator-host-cli` + 私有状态；TASK-022-A～F
  已完成实现、隔离 QA 与冻结代码清理。
- **实机状态**：默认 Hermes Skill 已安装并启动首轮真实验证；SceneSpec 十字段契约和预设场景缺口
  已转交 TASK-023。cron、真实个人数据读取、场景激活和正式质量验收仍需单独批准。
- **已退出基线**：旧六节点 `ProductionRuntime`、旧 API/CLI、软打分与联合召回代码已物理删除，
  只在历史规格和 Git 中保留迁移证据。

权威实施卡是
[`TASK-022`](../tasks/completed/TASK-022-推荐宿主架构重构.md)，产品决策见
[`D-012`](DECISIONS.md#d-012task-022-扩展为完整-hermes-宿主方案)。

## 2. 已退出的旧基线

022-F 已删除下面这条旧控制链：

```text
用户请求 → ProductionRuntime
→ scene_compiler → profile_curator → hard_filter
→ content_analyst → 六通道 recall → final_curator
→ 结果/反馈/旧私有状态
```

旧链依赖的 Profile v3、软打分、`taxonomy-hierarchy.mjs`、taste profile、联合召回、旧数据准备
外壳和对应测试均已删除。保留下来的公开采集、可用性、Schema、基础 taxonomy、观看历史解析与
Hermes 硬契约能力都在 022-E 活动白名单内，并由 022-F 相对 import 完整性测试持续约束。

## 3. 当前宿主架构（022-A～F 已实现）

```mermaid
flowchart TD
    U["用户请求或受控定时触发"] --> H["Hermes 宿主 Agent"]
    H --> S["bilibili-curator Skill：工作手册"]
    S --> C["curator-host-cli：唯一工具门面"]
    C --> B["behavior / profile / scene / content"]
    C --> R["settings / recommend / queue / maintenance"]
    B --> P["本机私有状态与版本"]
    R --> P
    R --> E["硬过滤后的公开候选视图"]
    E --> H
```

### 三层职责

1. **Hermes 宿主 Agent**：理解用户意图，选择工作模式，维护自然语言画像，编译场景，比较候选并终选。
2. **Skill**：告诉 Hermes 何时调用哪个动作、输入输出契约、隐私边界和失败处理；不保存业务状态。
3. **受控工具与私有状态**：负责授权、Schema、硬资格、版本、幂等、锁、原子发布、回滚和删除；
   不做画像偏好、语义相关性或场景适配软打分。

仓库不自建第二个 Agent Runtime，不要求 MCP，也不允许 Skill、Hermes 或 cron 直接编辑状态文件。

## 4. 四条目标生产链路（均已实现并通过隔离 QA）

### 画像构建与维护

```text
明确授权的增量行为 → 本地解析/去重/事实摘要
→ Hermes 对照 active minimal-profile → initial/update/no_change/correction
→ 本地证据、Schema、版本校验 → 原子发布/回滚
```

唯一语义画像是 `minimal-profile.v1`。事实明细只在获授权的画像维护链路中使用，不进入推荐终选。
该链路已由 `behavior import/inspect` 与 `profile prepare/resolve/inspect/rollback/delete` 实现；
没有新证据时本地只接受 `no_change`，用户明确修正必须逐字保留。

### 简短描述编译场景

```text
用户简短描述 → Hermes 生成 SceneSpec → 本地校验
→ 本请求临时 Scene Card → 推荐
```

临时场景不进入预设。只有用户明确保存或修改时，才能通过版本化工具发布为 active preset。
该链路已支持零预设冷启动、最多两次 SceneSpec 尝试、显式 fallback 与带确认词的 preset publish。

### 行为与内容数据管理

```text
授权行为源 → behavior import → 私有事实与游标
B站公开 API → content refresh → staging 校验 → active 内容池
项目交互 → feedback/settings 账本 → 本地硬资格与画像维护证据
```

第一版继续用可替换的私有 JSON 仓储。Cookie、Token、UID、浏览器登录信息和未授权来源永不进入状态或提示。
`content refresh` 接收受控采集器标准化后的公开 VideoItem；失败只更新 staging 结果，不覆盖上一
active。实时 `recommend prepare/resolve` 已实现稳定候选快照、Hermes FinalSelection 校验和展示前复核。

### 每日预设场景队列

```text
增量导入/必要画像维护 → 内容刷新
→ 枚举 active presets → 本地硬过滤
→ Hermes 生成 QueueSelection → 本地发布 active generation
→ claim 前复核反馈、硬资格和 B站可用性 → 每次返回 1 条
```

定时运行失败保留上一份仍合法状态，不降低硬门槛；真实安装或修改 cron 仍需单独批准。
`maintenance daily` 使用不可变内容输入快照、运行锁和稳定幂等键恢复中断，只在完整覆盖全部
active preset 后切换 generation。仓库只准备每日 15:00 的一个 cron 计划，未安装。

## 5. 推荐边界

`recommend prepare` 在本地读取 active 画像、Scene Card、内容池、反馈和显式设置账本：

- 从设置账本构造结构化 `HardEligibilityContext`，其中可包含全局 `blocked_creators`；
- 反馈和设置只影响硬资格，不把账本、被排除 ID 或过滤原因发送给 Hermes；
- `HostCandidateSnapshot` 在本地保存完整合法集合，发送给 Hermes 的候选视图最多 100 条；
- 超过 100 条按内容池稳定源顺序截断，并发送 `eligible_total`、`sent_count`、`truncated` 和视图哈希；
- 100 条是候选视图上限，不是 `FinalSelection` 上限；`FinalSelection` 仍默认 1 条、最多 3 条。

`recommend resolve` 只接受原候选视图中的 ID，并绑定请求、哈希、版本、证据和时效。展示前失效只能从
Hermes 已选集合中删除，不能从未选候选补位或偷偷重做终选。

## 6. 代码保留与删除边界

### 已完成的拆分与清理

`evaluateEligibility()` 及其纯依赖已抽到 `src/recommendation-core/eligibility.mjs`。当前宿主 CLI
传递可达 34 个模块、80 条相对导入边，未加载软打分、taste profile、Profile v3、六通道召回或
层级语义匹配。022-F 已物理删除冻结实现及对应旧测试，并验证所有保留 MJS 的相对 import 可解析。
机器可读图和精确保留白名单见
[`TASK-022E-ACTIVE-IMPORTS.md`](evidence/TASK-022E-ACTIVE-IMPORTS.md)。

### taxonomy 不是一个整体

- 保留 `src/recommendation-core/taxonomy.mjs`：基础枚举词表和 Hermes 契约硬校验；
- 删除 `src/recommendation-core/taxonomy-hierarchy.mjs`：层级语义匹配和
  `hierarchyAwareTopicMatch()`。

### minimal-profile 不是目录级迁移

四个正式文件已按 [`迁移 manifest`](migrations/task-022-profile-minimal-manifest.md) 逐文件核验
SHA-256 后迁入；重建的 `index.mjs` 只导出白名单能力，没有复制旧工作区混合目录。

## 7. 目标私有状态（A～E 已实现）

```text
.runtime/production/host/
  VERSION
  behavior/
  profiles/
  scenes/presets/
  content/
  selections/
  queues/
  feedback/
  settings/active.json
  settings/versions/
  jobs/
  locks/
```

状态使用 `0700/0600`、Schema、校验和、原子替换、previous 快照和幂等键。工具必须先校验
`VERSION`；不兼容时拒绝读写，不允许猜测升级。

详细目标规格：

- [`host-agent.md`](specs/host-agent.md)
- [`host-tools.md`](specs/host-tools.md)
- [`host-state.md`](specs/host-state.md)
- [`queue-selection.md`](specs/queue-selection.md)

## 8. 切换和回退

1. 022-A 已建立干净资格模块、迁移溯源、状态和 CLI 骨架；
2. 022-B 已完成行为事实仓、画像生命周期和临时/预设场景；
3. 022-C 已完成内容与实时终选，022-D 已完成每日队列与领取复核；
4. 022-E 已重写 Skill、实现每日维护，并完成隐私、恢复与 Hermes 0.19 隔离加载；
5. 产品负责人另行批准真实数据和默认 Hermes 安装后做用户可感知验收；022-F 可按已固化的导入关系图分批删除旧代码；
6. 任一阶段失败都保留上一份合法数据，不扩大权限，不把旧软算法接回目标链路。

旧规格保留在原位置并带“已失效/局部复用”横幅，直至 022-F 清理完成；它们只提供迁移证据。
