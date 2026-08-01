# 当前状态

最后更新：2026-08-01。

## 一句话状态

TASK-022 已完成宿主架构切换、默认 Hermes Skill 安装和首轮真实链路验证。
实机发现的 SceneSpec 十字段契约与预设场景缺口已转交 TASK-023；cron、场景激活和正式质量验收尚未发布。

## 当前与目标双状态

| 维度 | 当前可执行基线 | 已批准目标（实施中） |
|---|---|---|
| 宿主 | 旧六节点 Runtime 已删除 | Hermes 是唯一宿主 Agent |
| 工作手册 | 默认 Hermes 环境已安装仓库 Skill | v0.2.0 Skill 只允许 `curator-host-cli`；实机问题转交 TASK-023 |
| 语义画像 | Profile v3 语义层已删除 | `minimal-profile.v1` 生命周期已由 022-B 实现 |
| 推荐 | 旧联合召回与软打分已删除 | 本地硬过滤 + Hermes 语义终选已由 022-C 实现 |
| 场景 | 旧运行时编排已删除 | 临时场景编译 + 版本化预设场景已由 022-B 实现 |
| 状态 | 旧 Runtime 状态代码已删除 | `.runtime/production/host/` 是唯一活动私有状态根 |
| 自动化 | 旧双任务定义已删除 | 每日导入、内容刷新、预设队列生成；计划未真实安装 |

工程切换、Skill 安装和真实链路启动已经完成，但这不等同于场景正式发布。首轮 Hermes 实机验证因
SceneSpec 十字段契约报错和运行时无预设场景而暂停；系统没有绕过错误，修复与继续验收已转交
TASK-023。cron、真实行为数据读取、场景激活和正式质量验收仍需按任务边界单独授权。

## 当前任务台

| 任务 | 状态 | 当前含义 |
|---|---|---|
| TASK-001～018 | COMPLETED | 历史成果；不自动授权恢复旧画像或旧推荐架构 |
| TASK-019 / 019-B / 019-C | BACKLOG（已被吸收） | 不再独立实施，历史材料只作迁移证据 |
| TASK-020 | BACKLOG（已被吸收） | 队列目标已纳入 TASK-022-D，不按旧方案启动 |
| TASK-021 | COMPLETED（产物已保留） | minimal 画像私有产物已迁入当前工作区 |
| TASK-022-0 | COMPLETED（文档治理） | 双状态、目标规范、迁移前置和旧文档横幅已建立 |
| TASK-022-A | COMPLETED（自动化与本机 doctor） | 干净资格模块、minimal-profile、状态、设置/反馈账本和 CLI 基础已完成 |
| TASK-022-B | COMPLETED（合成数据 QA） | 行为事实仓、画像生命周期与临时/预设场景已完成 |
| TASK-022-C | COMPLETED（合成数据 QA） | 受控内容刷新、候选快照与实时终选已完成 |
| TASK-022-D | COMPLETED（合成数据 QA） | 每日队列 generation、发布、领取与投递复核已完成 |
| TASK-022-E | COMPLETED（合成与隔离 QA） | 统一 Skill、maintenance daily、单一 cron 计划与 Hermes 隔离加载已完成 |
| TASK-022-F | COMPLETED（清理 QA） | 三批清理完成；第三批确认实验代码从未迁入，保留 taxonomy 与 minimal 白名单 |
| TASK-022 | COMPLETED（实机发现项已转交） | 默认 Hermes Skill 已安装；首轮真实验证发现的问题由 TASK-023 接续 |
| TASK-023 | IN_PROGRESS（计划基线已提交） | 修复十字段契约，建立首批 inactive preset 与可靠路由 |

## 022-A 完成结果

- 四个 minimal-profile 正式文件按 manifest 逐文件迁移且 SHA-256 完全一致；新 `index.mjs`
  只导出白名单能力；
- `evaluateEligibility()`、反馈正规化和纯辅助函数已抽到
  `src/recommendation-core/eligibility.mjs`；旧 recommender 反向导出以维持迁移期兼容；
- 内容复审、scene-aware filter 和 strict supply 的硬资格调用已直接依赖干净模块；其中仍使用
  旧软场景分的模块不会进入新宿主活动路径；
- `src/host/` 已提供状态版本、校验和、原子写、previous 恢复、权限闸门、运行锁、稳定错误、
  显式设置账本和五类反馈幂等账本；
- `tools/curator-host-cli.mjs` 当前支持 `doctor run` 与 settings 四个动作，其他业务域明确返回
  `HOST_ACTION_NOT_IMPLEMENTED`；
- `npm run test:task022a` 为 11/11，`npm test` 为 292/292；传递 import 图 16 个模块、0 个冻结依赖；
- 本机空状态 doctor 为 `ready_022a`，`VERSION=1.0.0`，没有导入新行为或生成新画像。

## 022-B 完成结果

- `behavior import/inspect` 已实现明确授权闸门、白名单最小化、凭据拒绝、游标、版本、批次幂等和
  跨幂等键内容去重；真实行为源仍未获本轮授权，因此只运行合成 fixture；
- `profile prepare/resolve/inspect/rollback/delete-preview/delete` 已实现新的
  `host-profile-proposal.v1`，只发布 `minimal-profile.v1`，不复用旧数值 `ProfilePatch`；
- 没有新事实时只接受 `no_change`；`manual_corrections` 必须逐字匹配事实，Agent 无法删除、
  改写或反驳用户修正；
- 画像发布保留不可变版本和 active，回滚生成新版本；删除会精确清理 active、版本和关联的
  画像/场景请求快照，不删除独立行为事实仓；
- `scene prepare/resolve/list/publish` 已支持零预设冷启动、30 分钟请求快照、最多两次生成尝试、
  显式 preset fallback 和带 `base_version`/确认词的 preset 发布；
- 临时 Scene Card 只写 `selections/<request-id>/scene.json`，不会自动进入 preset；preset 只由
  `SAVE_PRESET_SCENE` 明确动作创建或更新；
- `npm run test:task022b` 为 7/7，`npm test` 为 299/299；活动传递 import 图为 25 个模块、
  0 个冻结依赖；
- 本机正式宿主 doctor 为 `ready_022b`，16 个私有目录、1 个 VERSION 文件、0 个符号链接；
  behavior/profile/scene 均为空，没有执行真实数据导入或画像重建。

## 022-C 完成结果

- `content refresh/inspect` 已实现公开/合成来源白名单、凭据拒绝、staging 校验、版本幂等与
  immutable/active 原子发布；失败保留上一份 active；
- `recommend prepare` 只调用 `realtime-hard-v2`，保持内容池源顺序，并将完整合法集合保存在
  `HostCandidateSnapshot`；Hermes 视图最多 100 条；
- 99/100/101 条专项分别发送 99/100/100 条；反馈与设置只影响本地成员资格，不发送账本、
  被过滤 ID 或原因；
- `recommend resolve` 完整绑定 FinalSelection 的请求、哈希、证据、runtime、时效和输入版本，
  展示前只在 Hermes 已选子集做可用性与当前去重复核，实际投递后幂等记录 `shown`；
- 语义要求和 Scene 软偏好/权重不会改变候选快照；活动传递 import 图为 29 个模块、0 个冻结依赖；
- `npm run test:task022c` 为 9/9，`npm test` 为 308/308；本机正式 doctor 为 `ready_022c`，
  18 个私有目录、1 个 VERSION 文件，业务状态仍为空，没有真实内容刷新或 Hermes 调用。

## 022-D 完成结果

- 新增独立 `QueueSelection` 严格契约，默认深度 5、可配置 3～10；请求、场景/画像/内容版本、
  候选快照、证据、顺序、重复 ID、时效与 Hermes runtime 均在本地校验，同一快照最多两次尝试；
- `queue prepare/resolve/publish/claim/inspect` 已接入统一 CLI；只接受 active preset，临时场景不会
  进入每日队列，空合法集合直接形成确定性 empty，不请求 Hermes；
- 发布采用不可变 generation + 单一 active pointer，必须精确覆盖全部 active preset；准备、解析或
  发布失败不会切换旧 active，幂等重放可修复“generation 已落盘但 pointer 未切换”的中断窗口；
- 预生成不写 `shown`；claim 每次最多一条，按当前画像/场景版本、反馈、显式设置、统一硬资格与
  B站可用性逐项复核，局部失效写 tombstone，领取成功后写 shown 与 claim journal；
- 明确临时要求直接返回实时终选路由；合法 empty 不实时重试，队列耗尽/过期/版本漂移才要求进入
  实时终选；shown 后中断可用原 generation 和确定性事件 ID 幂等收口；
- `npm run test:task022d` 为 10/10，`npm test` 为 318/318；活动传递 import 图保持 30 个模块、
  0 个冻结依赖；本机正式空状态 doctor 为 `ready_022d`，22 个私有目录、1 个 VERSION 文件；
- 本阶段只使用合成 fixture，没有读取真实行为、刷新真实内容、调用 Hermes 或安装 Skill/cron。

## 022-E 完成结果

- 新增 `maintenance daily/inspect`：按需导入已授权增量、维护 minimal 画像、匿名采集公开内容、
  遍历全部 active preset、驱动 Hermes QueueSelection，并只在整代完整后原子发布；
- daily 以运行锁、稳定请求哈希和不可变内容输入恢复中断；内容输入落盘后和 generation 落盘后的
  人工崩溃测试都能复用原动作收口，同一运行并发只允许一个持锁者；
- 公开采集器只调用热门与分区公开 API，过滤广告、重复和非法内容；局部失败写去敏诊断，整体失败
  保留旧内容/队列；画像与队列输出均最多两次，实时 FinalSelection 也补齐两次尝试账本与
  `shown` 前 pending receipt，反馈落盘后中断可用原输入收口；
- 仓库 Skill 升级为 0.2.0，只允许 `node tools/curator-host-cli.mjs`；旧四角色提示词和旧双 cron
  定义已移除，只准备 `bilibili-curator-vnext-daily-maintenance` 每日 15:00 计划，未安装；
- Skill Creator 官方校验通过；全新只读前向测试发现的 `scene_request_id`、输入包络、稳定时间和
  实时两次尝试问题均已修复并复测；Hermes Agent 0.19 临时 `HERMES_HOME` 将 Skill 识别为
  `local / enabled`，离线 prompt-size 通过，临时目录已删除；
- `npm run test:task022e` 为 19/19，`npm test` 为 329/329；活动传递 import 图为 34 个模块、
  80 条边、0 个冻结依赖，精确白名单见 `docs/evidence/TASK-022E-ACTIVE-IMPORTS.md`；
- 本机合成空状态 doctor 为 `ready_022e`，23 个私有目录、1 个 VERSION 文件。没有读取真实行为、
  刷新真实内容、调用真实 provider、修改默认 Hermes profile/memory/cron、push、merge 或执行
  022-F 删除。真实个人推荐与队列质量验收仍需产品负责人单独授权数据与默认 Hermes 安装。

## 022-F 完成结果

- 第一批删除旧 API/CLI、六节点 `ProductionRuntime`、配置与对应专项测试；宿主 A～E 合并专项
  48/48、活动导入图 34/80/0，doctor 保持 `ready_022e`；
- 第二批删除 Profile v3、taste profile、层级 taxonomy、旧软排序/召回、旧数据准备与采集外壳、
  对应工具和旧测试；保留的场景编译、内容复审与 taxonomy 专项 34/34；
- 第三批对已知 TASK-019-B / Phase C-2 路径和废弃分支新增文件做交集核对：当前分支只存在经
  manifest 批准的四个 minimal-profile 文件与重建的 `index.mjs`，没有可删除的实验运行残留；
- 新增 022-F 物理删除、相对 import 完整性和实验层零残留专项 3/3；最终全量测试 139/139，
  `taxonomy.mjs` 与 `tests/taxonomy-schema.test.mjs` 均保留；
- 精确分批清单和恢复规则见
  [`TASK-022F-DELETION-BATCHES.md`](evidence/TASK-022F-DELETION-BATCHES.md)。未读取真实个人数据，
  当时尚未安装默认 Skill/cron，未 push、merge 或删除旧工作树。

## TASK-022 实机收尾

- 2026-08-01，产品负责人已在 Hermes 环境安装仓库 Skill，并发起真实通勤推荐验证；
- 场景编译暴露 `field_confidence` 十字段路径未完整公开的问题，两次生成机会耗尽后按设计停止；
- 正式运行时没有 active preset，通勤等高频场景无法复用稳定卡片或队列；
- 产品负责人决定暂停本轮用户可感知验收，不绕过 Schema、不放宽约束，先实施 TASK-023；
- 上述发现不回滚 TASK-022 的宿主架构交付，后续由 TASK-023 修复契约、建立 inactive preset 和路由，
  再按 TASK-024 边界完成真实供给、逐场景激活与质量验收。

## 022-A 已核销的硬启动前置

### 1. 资格模块必须先拆干净

`src/recommendation-core/recommender.mjs` 顶层导入 `taxonomy-hierarchy.mjs` 和
`taste-profiles.mjs`。因此即使只复用函数体干净的 `evaluateEligibility()`，也会加载冻结语义模块。
022-A 必须先把资格函数、常量、反馈正规化和纯辅助函数抽到零冻结依赖的
`src/recommendation-core/eligibility.mjs`，并按**传递 import**检查新宿主活动路径。

仍经 `recommender.mjs` 的采集、严格供给或内容复审模块，不能直接进入新宿主路径；要么改为依赖
干净资格模块，要么保留在旧链路直至拆分完成。

### 2. minimal-profile 迁移源原先没有 Git 基线

022-A 启动前，正式能力只存在于旧工作区的未跟踪目录，并与 Phase C-2 实验文件混放。迁移当时依赖：

1. 旧工作区迁移源仍然可读取；
2. 按 [`task-022-profile-minimal-manifest.md`](migrations/task-022-profile-minimal-manifest.md)
   核验精确文件名和 SHA-256；
3. 逐文件确认不导入冻结语义模块；
4. 禁止整目录复制，旧 `index.mjs` 也不得原样迁入。

若迁移源消失或哈希漂移，停止迁移并请产品负责人确认新来源；不得凭文件名或聊天记忆重建。

### 3. taxonomy 必须区分两层

- **保留**：`src/recommendation-core/taxonomy.mjs`，只提供基础枚举词表和契约校验，
  `hermes-contracts` 的 SceneSpec / FinalSelection 校验依赖它；
- **删除**：`src/recommendation-core/taxonomy-hierarchy.mjs`，提供
  `hierarchyAwareTopicMatch()` 等层级语义匹配。

任何 `taxonomy*` 通配删除都不允许。

## 已保留的私有画像

以下事实只用于本机兼容检查，不把个人内容写入文档：

```text
.runtime/production/profile-minimal/task-021/real-preview/profile-preview.json
.runtime/production/profile-minimal/task-021/real-preview/profile-facts.json
```

- `profile-preview.json`：`minimal-profile.v1`，SHA-256
  `00db20af01b221ec06d8c9aa082f36627153d0441b4985f1b90f7eea7f46a8f9`；
- `profile-facts.json`：`minimal-profile-facts.v1`，SHA-256
  `6e814dbe39c69ed052f5eee33472a03680e4b1e0ed5a65850f753f9b85a61339`；
- 两个文件权限均为 `0600`，目录由 `.gitignore` 排除；
- 022-A 只做本地 Schema、覆盖关系和哈希兼容检查，不把 facts 发给推荐终选；
- 重新读取原始行为源或执行真实画像重建仍需单独授权。

## 冻结与保留边界

022-F 已删除：Profile v3 数值语义层、`taxonomy-hierarchy.mjs`、taste profile、六通道召回、
`generateProfileSummary()`、旧六节点语义编排及其旧工具/测试。`profile-compat`、`profile-agent`、
`profile-versioning` 与 Phase C-2 实验运行层经路径和 Git 交集核对确认从未迁入当前分支。

必须保留或迁移：`taxonomy.mjs` 基础词表、干净的硬资格规则、Hermes 契约的硬校验、公开内容采集、
可用性检查、观看历史白名单解析、授权与删除边界、minimal-profile 正式四文件、原子状态基础能力。

冻结 blocklist 继续保留在 import 边界中，用于防止已删模块以同名路径重新进入活动图。

## Git 与工作区

- 当前工作区：`/Users/mac/Documents/bilibili-curator-agent-host-architecture`；
- 当前分支：`codex/task-023-preset-scenes`，基于已合并 TASK-022 的本地 `main`；
- 基点：`0d01b2b`；
- 旧工作区 `/Users/mac/Documents/bilibili-curator-agent` 保留不动；
- 022-A～E 代码位于当前隔离分支；本机 `.runtime/production/host/` 仍为空业务状态并继续被 Git 忽略；
- 默认 Hermes Skill 已安装；cron 未安装；TASK-022 已 fast-forward 合并到本地 `main`，远端尚未 push。

## 下一步

TASK-023 已从合并后的 TASK-022 工程基线启动；本轮只实现任务卡批准的预设场景基础设施、十字段契约和
可靠路由，不激活场景、不安装 cron、不扩大真实数据授权。远端推送、正式发布和旧工作树删除仍需单独批准。
