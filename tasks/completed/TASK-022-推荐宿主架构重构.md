# TASK-022：Hermes 宿主策展架构重构（Skill + 工具 + 私有状态）

**状态**：COMPLETED（022-A～F、默认 Hermes Skill 安装与首轮实机验证已完成；发现项转交 TASK-023）

**当前负责人**：ChatGPT

**创建日期**：2026-07-31

**范围重新确认**：2026-07-31
**产品决策**：`docs/DECISIONS.md` D-010、D-011、D-012

## 022-0：过渡期文档基线（本轮范围）

本阶段只治理文档，不实施 022-A～F，不修改 `src/`、`tools/`、Skill、cron 或私有数据。

- [x] 将权威文档统一为“当前可执行旧基线 + 已批准目标架构”双状态；
- [x] 明确旧规格是迁移证据或局部白名单，不再作为新实现依据；
- [x] 把资格函数拆分、minimal-profile 文件级溯源、设置账本、候选快照上限和
  taxonomy 保留/删除边界写入任务卡；
- [x] 建立新宿主、工具、状态和队列目标规格；
- 022-A 代码实施须由产品负责人另行启动，不属于 022-0。

目标规格在代码切换前只表示“批准的目标契约”，不能被描述为已经上线。当前旧 Runtime
仍可执行，但只允许用于核对迁移和回归，不得继续指导新功能设计。

## 用户问题

项目不是只需要一个“终选器”，而是需要一个由 Hermes 长期主持的个人内容策展系统：

1. 从明确授权的用户行为中构建、维护并可回滚自然语言画像；
2. 把用户当下的简短描述编译为可执行的临时场景，同时管理可复用的预设场景；
3. 自动导入用户增量行为、每日采集 B 站公开候选并可靠地管理私有状态；
4. 每日为已启用的预设场景生成经 Hermes 语义终选的推荐队列，在线每次只投递一条。

旧六节点 `ProductionRuntime` 、Profile v3 数值权重、taxonomy 层级语义匹配、taste profile 和
六通道召回让规则代码在 Hermes 之前做了大量语义判断。新架构必须让 Hermes 直接
理解自然语言画像、当前场景与候选内容；本地代码只守住授权、数据、硬约束和可恢复性。

## 目标架构

### 三层职责

```text
用户请求 / 受控定时触发
              ↓
      Hermes 宿主 Agent
              ↓
  bilibili-curator Skill（工作手册）
              ↓
          受控本地工具
   ├─ behavior：增量行为导入
   ├─ profile：画像准备、发布、回滚、删除
   ├─ scene：场景编译、校验、预设管理
   ├─ content：公开内容采集、校验、发布
   ├─ recommend：硬过滤、候选快照、终选校验
   └─ queue：每日生成、发布、领取、失效
              ↓
       本机私有状态与审计记录
```

- **Hermes 宿主 Agent**：理解意图、选择工作模式、做画像/场景/候选之间的语义判断。
- **Skill**：声明何时使用哪个工具、输入输出契约、数据边界和失败降级；不保存业务状态。
- **受控工具**：执行可重放的确定性动作；负责 Schema、授权、版本、幂等、硬约束、原子写入和回滚。
- **私有状态层**：保存行为游标、画像版本、Scene Card、内容池、反馈、队列与定时运行记录。

本任务不再把 Node.js `prepare/resolve` 称为“宿主 Agent”。它们是推荐工具的安全门。
Hermes 已经是 Agent 宿主，不在仓库内自建 Agent Runtime、通用 Tool Registry、MCP 或 Provider
修复循环。Hermes 只能调用仓库公开的稳定 CLI 门面，不直接编辑状态文件。

## 四条生产链路

### 1. 画像构建与维护

```text
明确授权的历史/增量行为
→ 本地白名单解析、去重、游标与事实摘要
→ Hermes 比较 active minimal-profile 与新事实
→ initial / update / no_change / correction
→ 本地证据、隐私、Schema 和版本校验
→ 原子发布新 active 画像，保留可回滚快照
```

- 正式语义画像唯一格式为 `minimal-profile.v1`；
- 行为事实只在画像维护中按授权提供，不进入推荐终选；
- 单次展示、沉默、一次跳过和短期集中不能自动升级为稳定偏好；
- 用户明确修正和回避高于 Agent 归纳；
- 维护失败继续使用上一份合法 active 画像。

### 2. 简短描述编译场景

```text
用户原话
→ Hermes 生成临时 SceneSpec
→ 本地 scene resolve 校验冲突、枚举和硬门槛
→ 本轮临时 Scene Card
→ 推荐硬过滤与终选
```

- 临时场景默认不写入预设；
- 用户明确要求保存/修改时，才通过受控工具发布新的预设场景版本；
- SceneSpec 校验失败时允许 Hermes 在同一请求内修正，最多两次生成尝试；
- 两次均失败时，只有当请求显式绑定了合法 `fallback_scene_id` 才可用该预设回退；
  否则请求用户澄清并停止本次推荐，不复用上一次临时场景，不猜测宽松条件。

#### Scene Card 生命周期

**临时场景**：

- `scene prepare` 为本请求生成 Hermes 输入，`scene resolve` 校验 SceneSpec 并生成临时 Scene Card；
- 临时卡保存在 `.runtime/production/host/selections/<request-id>/scene.json`，与请求同时过期；
- 它只服务当次推荐，不写入预设场景池，不触发每日队列。

**预设场景**：

- 预设卡保存在 `.runtime/production/host/scenes/presets/`，并具有 `scene_id`、active 状态和版本；
- `scene list` 只返回去标识化摘要；`scene publish` 创建或更新预设，必须提供显式名称和
  `base_version`，版本漂移时拒绝覆盖；
- 用户明确说“保存这个场景”时，才能把已校验的临时卡发布为预设；
- 每日队列只枚举 active/preset 卡，不枚举临时卡。

### 3. 行为与内容数据管理

```text
用户行为源 → incremental behavior import → 私有事实与游标
B站公开 API → daily content refresh → staging 校验 → active 内容池
项目反馈 → feedback ledger → 去重/场景不适配/画像维护证据
```

- 第一版继续使用本机私有 JSON 状态，但统一封装为仓储接口；日后可换 SQLite，不改 Skill 和工具契约；
- 所有写入使用 `0700/0600`、校验和、临时文件、原子替换和 previous 快照；
- 导入和刷新必须幂等，失败不覆盖上一份有效数据；
- Cookie、Token、UID、浏览器登录信息和未授权来源永不进入状态或提示。

### 4. 每日预设场景终选队列

```text
增量行为导入，必要时维护画像
→ 内容池刷新并成功发布
→ 枚举 active/preset Scene Card
→ recommend prepare：当前状态硬过滤与唯一候选快照
→ Hermes 为每个场景产生有序 QueueSelection
→ queue publish：逐项校验并原子切换 active generation
→ 在线 claim 时按最新反馈、硬资格与 B站可用性重新检查
→ 每次只返回一条
```

- `FinalSelection` 继续用于单次在线终选（1～3 条，默认 1 条）；
- 新增 `QueueSelection` 用于每日有序队列，默认深度 5，可配置 3～10；
- 预生成不记录真实 `shown`，投递时才写反馈账本；
- 有临时明确要求时绕过旧队列，直接进入实时 Hermes 终选；
- 队列生成失败时先使用未过硬有效期的上一代；上一代已过期或投递后因新反馈/下架全部失效时，
  可进入实时终选；
- 队列生成成功但合法候选为空时，返回 `no_selection`，不重复调用实时终选对同一空集合做无意义重试；
- 日常定时任务默认建议下午 15:00，真实安装或修改 cron 仍需产品负责人单独批准。

## 推荐工具契约

### `recommend prepare`

1. 在本地读取并校验 active `minimal-profile.v1`、Scene Card、内容池、反馈账本、显式设置账本和当前明确要求；
2. 在本地对每个可用内容调用 `evaluateEligibility(..., { eligibilityMode: "realtime-hard-v2" })`；
   该函数可读反馈账本以执行最近展示、已播放、明确拒绝和场景不适配检查；
3. 本地将显式设置账本转换为结构化 `HardEligibilityContext`（包含全局
   `blocked_creators`）；自然语言画像单独发送给 Hermes，不从画像猜测硬屏蔽项；
4. 反馈和设置只影响候选成员资格；不把账本明细、展示/播放历史、被过滤 ID 或过滤原因发给 Hermes；
5. 生成硬过滤后、保持内容池稳定源顺序的唯一候选快照与哈希；
6. 新建独立 `HostCandidateSnapshot` 契约：本地快照可保存全部合法候选，单次发送给 Hermes
   最多 100 条；超过时按内容池稳定源顺序确定性截断，并同时发送 `eligible_total`、
   `sent_count`、`truncated=true` 和候选视图哈希。该上限不属于 `FinalSelection`；
7. 只向 Hermes 发送自然语言画像、Scene Card、本轮要求，以及已过滤候选的公开字段
   （如 ID、标题、简介、UP 主、时长、发布时间和已批准公开证据）；
8. 不按画像、topic、taxonomy、创作者、taste 或 recall score 做语义软排序。

#### `realtime-hard-v2` 硬资格白名单

实施时必须将完整规则冻结为工具规格和回归测试。当前允许的硬资格类别只有：

- 内容 Schema 合法、内容池中标记可用，并在展示前通过 B站实时可用性检查；
- 非广告的普通视频；
- 用户显式设置账本中的全局屏蔽创作者（不从自然语言画像猜测）；
- 已播放、最近 50 轮已展示、明确不喜欢、稍后看、换一个抑制期和 `not_fit_scene`；
- Scene Card 明确的时长范围、排除主题、排除内容类型和最低质量；
- 无屏幕场景已有合法证据支持的最低可听性与最高画面依赖。

以下不得进入硬资格：内容话题偏好、创作者亲和、语义相关性、情绪匹配、UP 主活跃度和
通用“发布超过 N 天”时效门槛。如未来要把新规则升级为硬约束，必须单独产品决策、升级策略版本
并增加失败不放宽的回归测试；不存在“内容池过期时自动放宽硬门槛”。

### `recommend resolve`

1. 接收 Hermes `FinalSelection`；
2. 绑定请求 ID、原候选快照、证据元数据、生成时间与有效期；
3. 拒绝候选外 ID、陌生证据、错误哈希、过期、快照漂移、非法结构或伪造 runtime；
4. 通过结构和快照校验后，对 Hermes 已选 ID 逐项执行展示前 B站可用性检查和当前去重复核；
5. 部分已选项在复核中失效时，只从 Hermes **已选结果**中删除失效项；可投递结果仍是原快照子集，
   保留原选择 ID 与证据引用，展示排名可连续重编并记录 `source_rank`；
6. 不扩大到原快照中未被 Hermes 选中的其他候选，不重新 `prepare`，不重新请求 Hermes；
7. 筛除后为空或原快照为空时，返回 `no_selection`。

## 工具门面

Hermes Skill 只允许调用一个稳定门面：

```bash
node tools/curator-host-cli.mjs <domain> <action>
```

预期域和动作：

| 域 | 动作 | 用途 |
|---|---|---|
| `doctor` | `run` | 检查版本、权限、数据、队列和 Skill 边界 |
| `behavior` | `import/inspect` | 幂等导入已授权增量行为 |
| `profile` | `prepare/resolve/inspect/rollback/delete-preview/delete` | 构建与维护 minimal 画像 |
| `scene` | `prepare/resolve/list/publish` | 编译临时场景或管理预设 |
| `content` | `refresh/inspect` | 采集、校验并原子发布公开内容池 |
| `settings` | `inspect/update/delete-preview/delete` | 管理显式硬设置与全局屏蔽创作者 |
| `recommend` | `prepare/resolve` | 实时硬过滤、Hermes 终选与安全校验 |
| `queue` | `prepare/resolve/publish/claim/inspect` | 每日队列生成、发布与投递 |
| `maintenance` | `daily` | 受控编排导入、内容刷新与队列生成 |

所有命令只输出一个 JSON 对象；大输入从 stdin 或 `--input-file` 读取；不输出密钥、原始个人
数据、绝对路径或堆栈。这是 Hermes 的工具约定，不要求 MCP。

## 从活动调用路径移除

- Profile v3 四层权重、数值兴趣和创作者亲和打分；
- `src/recommendation-core/taxonomy-hierarchy.mjs` 中的 `hierarchyAwareTopicMatch()`、
  主题层级语义匹配和 `tasteProfileScore()`；
- `recommendForScene()` 中的软打分/排序，只保留 `evaluateEligibility()`；
- 六通道召回、保护配额、recall score/reason 和 `generateProfileSummary()`；
- `profile-compat`、`profile-agent`、`profile-versioning`、TASK-019-B 和 Phase C-2 实验运行层；
- 六节点 `ProductionRuntime` 中为旧语义链路服务的画像策展、联合召回和终选编排。

“移除”指新 Skill 和 `curator-host-cli` 不导入、不调用、不依赖它们的输出。
本任务在 022-F 阶段物理删除这些冻结模块的源文件和测试，保持仓库干净。

## 必须保留和复用

- `evaluateEligibility()` 的 `realtime-hard-v2` 资格规则；
- `src/recommendation-core/taxonomy.mjs` 的基础枚举词表和校验；`SceneSpec`、
  `FinalSelection` 等 Hermes 契约依赖它，不得按 `taxonomy*` 通配删除；
- 内容池 Schema、B站公开 API 采集和展示前可用性检查；
- `SceneSpec` / Scene Card 的语义、硬约束与本地校验；
- `FinalSelection` Schema、候选成员校验、哈希/时效/证据绑定与候选内降级；
- 最近展示/已播放去重、明确反馈和 `not_fit_scene` 等确定性状态；
- 授权记录、观看历史解析、数据删除与撤销边界；
- minimal facts、`minimal-profile.v1` 生成、Schema 校验和 Markdown 渲染；
- 私有目录权限、Git 忽略、校验和、原子写入、previous 快照、幂等和运行锁。

## 明确不做

- 不自建 Agent Runtime、通用 Tool Registry、MCP 或多 Agent 对话；
- 不新增 taxonomy、画像权重、向量画像、taste profile 或语义预排序；
- 不让 Hermes、Skill 或 cron 直接编辑状态文件；
- 不让模型自己搜索或扩大未授权数据来源；
- 不把 `profile-facts.json`、原始观看历史、Cookie、Token、UID 或本机路径发给推荐终选；
- 不为了填满队列降低 `realtime-hard-v2`、绕过去重或展示未验证候选；
- 本任务不安装/替换真实 Hermes Skill，不安装 cron，不发布、推送、合并或删除旧工作树。

## 私有状态模型

第一版路径：

```text
.runtime/production/host/
  VERSION         # 私有状态格式的 breaking 版本，例如 1.0.0
  behavior/       # 导入游标和最小化增量事实
  profiles/       # active minimal 画像、版本、快照
  scenes/presets/ # active 预设 Scene Card 及版本
  content/        # active/staging 内容池与采集运行
  selections/     # prepare/resolve 短期快照与临时 Scene Card
  queues/         # generation、active pointer、claim 和 tombstone
  feedback/       # 反馈与投递账本
  settings/       # active.json、versions/；显式硬设置与全局屏蔽创作者
  jobs/           # 每日维护运行与幂等键
  locks/
```

个人数据与审计记录必须保留在 `.runtime/`；只有无个人信息的公开 Scene Card 和公开内容基线
可以保留在 `data/`。

`VERSION` 记录状态格式的 breaking 版本。工具启动时必须先校验兼容范围；不兼容时以
`HOST_STATE_VERSION_INCOMPATIBLE` 拒绝读写，并提示切换到兼容分支或显式执行未来的迁移工具。
不得边读边猜测升级、就地覆盖或在不同工作树之间无声共享不兼容状态。

## 实施阶段

### 022-A：宿主契约与状态基础

- [x] 启动前确认旧工作区的未跟踪迁移源仍可读取，并按
  [`task-022-profile-minimal-manifest.md`](../../docs/migrations/task-022-profile-minimal-manifest.md)
  核对精确文件清单、SHA-256 和禁止项；清单经审查确认后才逐文件迁移，禁止整目录复制；
- [x] 迁移 `factual-summary.mjs`、`profile-schema.mjs`、`prompt.mjs`、`render.mjs`；
  `index.mjs` 必须重建为只导出白名单能力，不得原样复制包含实验导出的旧文件；
- [x] 使用去标识化 fixture 运行 minimal-profile 回归，并在本机只校验 TASK-021 已保留产物的
  Schema、覆盖关系和哈希兼容性；未获新授权不得重读原始行为源或把私有内容写入测试产物；
- [x] 从 `recommender.mjs` 抽出 `evaluateEligibility()`、`ELIGIBILITY_MODES`、
  `RECENT_RECOMMENDATION_ROUNDS`、`createEmptyFeedbackState()`、`normalizeFeedbackState()`
  及其纯辅助函数到 `src/recommendation-core/eligibility.mjs`；该模块的传递 import 图必须为
  零冻结依赖，旧 `recommender.mjs` 可在迁移期反向包装它；
- [x] 将需要复用硬资格的采集/供给/复审模块改为直接依赖干净资格模块；若其调用路径仍经
  `recommender.mjs` 导入软打分，不得进入新宿主路径；
- [x] 建立私有原子仓储、版本、幂等、锁和稳定错误码；
- [x] 建立反馈账本基础结构与查询接口，支持幂等记录 `shown/played/skip/dislike/not_fit_scene`
  并为实时硬去重提供当前状态；
- [x] 建立并校验 `.runtime/production/host/VERSION`，不兼容状态拒绝启动；
- [x] 建立显式设置账本 `settings/active.json` 与 `settings/versions/`，并实现版本化读取、更新、
  删除预览和删除；硬资格从结构化账本构造 `HardEligibilityContext`；
- [x] 建立 `tools/curator-host-cli.mjs` 和去标识化 doctor；
- [x] 加入按**传递 import**遍历的活动调用路径静态断言；冻结模块即使只被加载而未调用也判失败。

022-A 完成证据（2026-07-31）：

- `npm run test:task022a`：11/11 通过；`npm test`：292/292 通过；
- `npm run check:host-imports`：16 个可达模块、0 个冻结依赖；
- 真实空状态 doctor：`ready_022a`，状态版本 `1.0.0`，13 个私有目录与 1 个 VERSION 文件权限通过；
- TASK-021 两份私有产物只在本机完成既有哈希、Schema、覆盖关系和 `0600` 权限兼容检查，
  没有读取新来源、重建画像或输出个人内容；
- 本阶段没有实现 022-B～F 动作；CLI 对这些域稳定返回 `HOST_ACTION_NOT_IMPLEMENTED`。

### 022-B：画像与场景

- [x] 实现增量行为导入游标与最小化事实仓；
- [x] 实现画像 `prepare/resolve/inspect/rollback/delete`；
- [x] 实现场景 `prepare/resolve/list/publish`；
- [x] 验证临时场景不污染预设、用户修正不被 Agent 覆盖。

022-B 完成证据（2026-07-31）：

- `npm run test:task022b`：7/7 通过；`npm test`：299/299 通过；
- `npm run check:host-imports`：25 个可达模块、0 个冻结依赖；
- 行为导入合成测试覆盖明确授权、凭据拒绝、游标冲突、幂等重放和跨请求内容去重；
- 画像测试覆盖 initial、update、no_change、用户修正守恒、历史回滚、删除预览和关联请求快照清理；
- 场景测试覆盖零预设冷启动、临时卡隔离、两次非法输出、显式 fallback 和确认后 preset publish；
- 本机正式状态只扩展空目录，doctor 为 `ready_022b`；没有读取真实增量来源、重建真实画像或保存真实预设。

### 022-C：内容与实时终选

- [x] 接入受控内容刷新和 active/staging 发布；
- [x] 实现无语义软排序的 `recommend prepare/resolve`；
- [x] 实现独立 `HostCandidateSnapshot`：Hermes 载荷最多 100 条，101 条及以上按稳定源顺序
  确定性截断，并携带总数、发送数、截断标记和视图哈希；
- [x] 接入 `FinalSelection`、可用性、基于 022-A 反馈账本的去重/反馈记录与快照子集安全降级；
- [x] 证明 Profile v3、`taxonomy-hierarchy.mjs`、taste profile 和六通道配置不影响候选快照；
  `taxonomy.mjs` 基础词表只用于硬契约校验。

022-C 完成证据（2026-07-31）：

- `content refresh/inspect` 已实现受控公开/合成来源、凭据拒绝、staging 诊断、版本与幂等、
  immutable version + active 原子发布；校验失败不覆盖上一 active；
- `recommend prepare` 对 active 池逐项调用唯一 `realtime-hard-v2`，完整快照保存在本机，Hermes
  只收到自然语言画像、Scene Card、本轮要求和最多 100 条公开候选；
- 99/100/101 条用例分别发送 99/100/100 条；101 条保持源顺序稳定截断，数量元数据和视图哈希正确；
- `recommend resolve` 拒绝候选外、错请求、错哈希、陌生/被篡改证据、伪造 runtime、过期和
  画像/场景/内容漂移；展示前只从 Hermes 已选子集删除失效项，并幂等记录实际投递的 `shown`；
- 022-A 反馈账本在本阶段补齐 `later`，使“稍后看”可进入当前硬资格并阻止重复投递；
- 语义要求、Scene 软偏好/权重改变不改变候选快照；活动 import 图为 29 个模块、0 个冻结依赖，
  只保留 `taxonomy.mjs` 供内容与 Hermes 契约硬校验；
- `npm run test:task022c` 为 9/9，`npm test` 为 308/308；本机正式状态 doctor 为
  `ready_022c`，18 个私有目录、1 个 VERSION 文件、业务状态为空；
- 本阶段只使用合成 fixture，没有刷新真实内容、读取新的个人数据、调用 Hermes、安装 Skill/cron、
  push、merge 或删除旧工作区。

### 022-D：每日队列与投递

- [x] 实现 `QueueSelection`、generation 和 active pointer；
- [x] 在 022-A 反馈账本上扩展队列专用 claim journal、generation 关联和 tombstone；
- [x] 实现 `queue prepare/resolve/publish/claim/inspect`；
- [x] 实现投递前当前硬资格、反馈、版本与 B站可用性复核；
- [x] 队列失败保留未超过硬有效期的上一代。

完成记录（2026-07-31）：专项合成测试 10/10、全量 318/318，活动 import 图 30 个模块且无冻结依赖；
正式空状态 doctor 为 `ready_022d`（22 个私有目录、1 个 VERSION 文件）。没有读取真实行为、刷新
真实内容、调用 Hermes、安装 Skill/cron、push 或 merge。真实 Hermes 队列质量验收按既定阶段
留待 022-E。

### 022-E：Skill、每日维护与验收

- [x] 将 Skill 重写为宿主 Agent 的统一工作手册；
- [x] 实现可手动触发、幂等的 `maintenance daily`；
- [x] 准备每日 15:00 cron 配置，但不在本任务自动安装；
- [x] 生成新 Skill / `curator-host-cli` 活动导入关系图和保留白名单，在删除前证明待删模块无活动引用；
- [x] 运行专项、全量、隐私、损坏恢复和 Hermes 隔离 smoke；
- [x] 更新架构、隐私、测试、Skill 与当前状态文档。

022-E 完成记录（2026-07-31）：`maintenance daily` 已实现画像按需维护、匿名公开内容刷新、全部
active preset 整代队列编排、两次输出上限、幂等/并发和两个崩溃窗口恢复；仓库 Skill 0.2.0
仅调用 `curator-host-cli`，只准备每日 15:00 的单一 cron 且未安装。专项 19/19、全量 329/329；
Hermes 0.19 临时 profile 加载为 local/enabled，Skill Creator 校验与全新只读前向复测通过。
活动图 34 个模块、80 条边、0 个冻结依赖。没有读取真实个人数据、调用真实 provider、修改默认
Hermes/cron、push、merge 或执行 022-F 删除；用户可感知的真实推荐/队列质量验收仍待单独授权。

### 022-F：清理冻结代码

- [x] 将 022-E 生成的导入关系图作为删除前置证据；如白名单能力仍间接导入冻结模块，
  先拆分依赖并重跑 022-E，不开始删除；
- [x] 第一批删除旧工具 CLI（`curator-runtime-cli.mjs`、`curator-api.mjs` 及其 smoke）和已被替代的
  `ProductionRuntime` 六节点编排，立即运行宿主加载与专项测试；
- [x] 第二批删除旧语义模块：仅删除
  `src/recommendation-core/taxonomy-hierarchy.mjs` 的层级语义匹配、taste-profiles、
  Profile v3 打分、六通道召回、
  profile-compat、profile-agent、profile-versioning 及对应旧测试；每批后重跑导入断言与保留测试；
- [x] 明确保留 `src/recommendation-core/taxonomy.mjs` 基础枚举词表及其契约校验测试；
  禁止使用 `taxonomy*` 之类通配删除；
- [x] 第三批删除 Phase C-2 实验运行层和 TASK-019-B 残留；
- [x] 每批删除前保存精确文件清单；任一批失败时停止后续删除，通过 Git 精确恢复该批文件后先修复依赖；
- [x] 最终验证 `curator-host-cli`、Skill、保留测试与全量测试可正常加载，且无遗留文件导入已删模块。

022-F 完成记录（2026-07-31）：第一批删除旧 API/CLI 与六节点 Runtime，第二批删除冻结语义层、
旧数据准备/采集外壳和对应工具测试；两批均在进入下一批前通过活动导入与保留专项。第三批核对
废弃分支的已知新增路径，当前分支只与其共享经 manifest 批准的四个 minimal-profile 文件和重建
`index.mjs`，没有迁入 TASK-019-B / Phase C-2 可执行残留，因此没有伪造空删除。新增清理专项 3/3，
最终全量 139/139，活动导入图 34 个模块、80 条边、0 个冻结依赖，宿主 doctor 为 `ready_022e`。
精确清单见 `docs/evidence/TASK-022F-DELETION-BATCHES.md`。未读取真实数据、安装默认 Skill/cron、
push、merge 或删除旧工作树；用户可感知验收仍待单独授权。

## 验收条件

### 架构与调用路径

- [ ] Hermes 是唯一宿主 Agent，Skill 只编排仓库受控工具；
- [ ] `curator-host-cli` 活动导入不包含旧六通道召回、Profile v3 软打分、
  `taxonomy-hierarchy.mjs` 层级语义匹配或 taste profile；
- [ ] 活动导入断言遍历传递依赖，`eligibility.mjs` 及其调用者不加载任何冻结语义模块；
- [ ] Skill 和 cron 不直接编辑业务状态；
- [ ] 四条业务链路均只通过稳定 CLI 契约运行。

### 画像和场景

- [ ] 同一增量重复导入不产生重复事实；无新证据稳定返回 `no_change`；
- [ ] 初始、增量、用户修正和回滚四条路径都有证据与版本校验；
- [ ] 简短描述能生成合法临时 Scene Card，且默认不写入预设；
- [ ] SceneSpec 两次非法时只能使用请求显式绑定的预设回退，否则请求澄清并停止推荐；
- [ ] 临时场景只存在本请求快照中，不被每日队列枚举；
- [ ] 预设场景修改需要显式 publish 动作和基础版本匹配。

### 数据和推荐

- [ ] 内容刷新失败不覆盖上一份 active 池；
- [ ] `recommend prepare` 对每个可用内容使用唯一 `evaluateEligibility()` 硬资格判断；
- [ ] 硬资格实现与本卡白名单完全一致；新增任何硬规则需要策略版本升级和专项回归；
- [ ] 改变旧画像权重、taxonomy、taste 或召回配置不改变合法候选集、顺序和快照；
- [ ] `taxonomy.mjs` 基础词表仍为合法白名单，只有 `taxonomy-hierarchy.mjs` 语义匹配被移除；
- [ ] 设置账本中的全局屏蔽创作者参与本地硬资格，Hermes 载荷不包含设置账本内容；
- [ ] 合法候选为 99/100/101 条时，Hermes 分别收到 99/100/100 条；101 条用例稳定截断并正确标记；
- [ ] 反馈账本仅在本地硬过滤和投递复核中读取；Hermes 输入不包含反馈明细、被过滤 ID 或过滤原因；
- [ ] 推荐终选不读取或发送事实摘要、原始观看历史、Cookie、Token、UID 或绝对路径；
- [ ] `FinalSelection` 中的候选外 ID、错请求、错哈希、陌生证据、过期和漂移全部被拒绝。
- [ ] 展示前复核只能从 Hermes 已选 ID 中删除失效项；不扩大候选、不重做快照、不重新请求 Hermes；
- [ ] 宿主状态 `VERSION` 不兼容时拒绝读写，不得无声覆盖。

### 队列与自动化

- [ ] 每个 active/preset 场景都生成 ready 或明确 empty/degraded 的队列结果；
- [ ] 队列内无重复 ID，投递已播放/近期展示/明确拒绝/已失效候选时必须跳过；
- [ ] 队列命中时无在线 Hermes 调用；明确临时要求不得被旧队列忽略；
- [ ] 内容刷新成功后才生成队列，重复或并发 daily run 只发布一代；
- [ ] daily 失败保留未过硬有效期的上一代，不降低硬门槛；
- [ ] 队列生成成功但合法集为空时稳定返回 `no_selection`，不进入实时终选对同一空集合重试。

### 用户可感知验收

- [ ] 用户给出一句当下状态，Hermes 能按画像和临时场景返回默认一条推荐；
- [ ] 每日队列命中时快速返回一条，“换一个”能领取下一条且不重复；
- [ ] 画像可查看、修正、回滚和删除；
- [ ] 至少完成一次真实增量维护、一次临时场景编译和一代真实预设队列的 Hermes 隔离实测。

## 隐私与失败降级

- 只处理明确授权的行为源和 B站公开内容；
- 本地工具可在已授权范围内读反馈账本执行硬去重；推荐终选只向 Hermes 发送自然语言画像、场景、
  本轮要求和已通过硬过滤的候选公开字段；
- Hermes 不接收反馈明细、展示/播放历史、被排除候选、过滤原因或去重摘要；
- 私有数据不写普通日志、不提交 Git，删除先预览精确范围再确认；
- Agent 或工具任一步失败时，保留上一份有效画像、内容池和队列，不扩大权限或硬约束；
- 空合法候选是合法结果，返回无推荐，不启用旧宽松算法。

### 失败降级决策表

| 失败类型 | 处理 | 是否放宽约束 |
|---|---|---|
| 画像维护失败 | 继续使用上一份合法 active 画像 | 否 |
| 没有任何合法 active 画像 | 停止推荐并返回 `PROFILE_UNAVAILABLE` | 否 |
| 场景编译首次被拒绝 | 把稳定错误码交给 Hermes 修正，共最多两次生成尝试 | 否 |
| 场景编译两次失败 | 只用显式绑定的合法预设回退；否则请求澄清并停止本次推荐 | 否 |
| 内容刷新失败 | 使用上一份仍合法的 active 内容池；无可用池则 `no_selection` | 否 |
| Hermes 终选结构非法或超时 | 可在同一快照上重试一次；仍失败则 `no_selection` | 否 |
| 已选项在展示前部分失效 | 只删除失效已选项，投递剩余原选中子集 | 否 |
| 已选项在展示前全部失效 | 返回 `no_selection`，不扩大到原快照其他候选 | 否 |
| 队列生成失败 | 使用未过硬有效期的上一代；否则进入实时终选 | 否 |
| 队列生成成功但合法候选为空 | 返回 `no_selection`，不对同一空集合重试 | 否 |
| 已发布队列因新反馈/下架在投递时全部失效 | 进入实时终选；实时合法集仍为空则 `no_selection` | 否 |
| 所有降级路径耗尽 | 返回 `no_selection` 和去标识化稳定原因码 | 否 |

快照绑定与投递复核的边界：画像、Scene Card、内容池版本或候选成员集被替换属于
“快照漂移”，必须拒绝原 FinalSelection；`prepare` 之后产生的单项下架或新反馈属于“投递时失效”，
只可从 Hermes 原已选结果中做减法，不重算快照或补选。

## 后续仍需产品负责人单独批准

- 安装或修改每日 15:00 定时任务；
- 对真实行为数据执行新的增量导入，或改变已批准数据来源/保留边界；
- 推送远端、正式发布或删除旧工作树。

## 决策记录

| 日期 | 决策者 | 决策 | 原因 |
|---|---|---|---|
| 2026-07-31 | 产品负责人 | 重构为 `Skill + 工具 + Hermes 宿主 Agent` 完整方案 | 系统要同时承担画像、场景、数据和每日队列，不只是终选器 |
| 2026-07-31 | 产品负责人 | Hermes 是宿主 Agent | 不在本地重复建造 Agent Runtime |
| 2026-07-31 | ChatGPT | 保留硬过滤 + Hermes 终选为推荐工具内核 | 语义归 Agent，确定性和安全归工具 |
| 2026-07-31 | ChatGPT | 第一版用可替换的私有 JSON 仓储而不立即引入 SQLite | 复用已验证原子状态基础，不让存储迁移阻塞宿主契约 |
| 2026-07-31 | ChatGPT | `FinalSelection` 与 `QueueSelection` 分开 | 用户展示契约不应承担每日队列深度 |
| 2026-07-31 | 产品负责人 | 物理删除冻结代码纳入本任务范围（022-F） | 当前已是新分支，旧文件可在主仓库找回；不留垃圾混在新架构旁 |
| 2026-07-31 | ChatGPT | 接受 Claude 独立审查的 P0/P1 修正 | 需显式固定本地反馈访问、失败优先级、快照子集降级和反馈账本前置依赖 |
| 2026-07-31 | ChatGPT | 硬资格不包含通用时效和 UP 主活跃度，且不因池过期自动放宽 | 它们属于语义/供给问题，不应暗中改变硬约束 |
| 2026-07-31 | ChatGPT | 022-F 只能在删除前导入证明通过后分批执行 | 避免先删除再发现白名单能力有间接依赖 |
| 2026-07-31 | ChatGPT | 接受第二轮独立审查的 3 个 P1 和 2 个 P2，并校正 100 条契约归属 | 代码现实证明资格模块必拆；词表与语义匹配必须区分；迁移源需文件级溯源；硬设置与快照上限需有契约落点 |

## 独立技术审查处理（2026-07-31）

| 审查项 | 结论 | 任务卡落点 |
|---|---|---|
| P0-1 反馈隐私与去重 | 接受澄清 | 反馈只在本地硬过滤/投递复核中使用；Hermes 只看过滤后公开候选 |
| P1-1 失败降级不完整 | 接受 | 增加全链路降级决策表，区分“生成失败”和“合法空集” |
| P1-2 快照内降级含义不清 | 接受 | 只从 Hermes 已选集合中删除失效项，不补选、不重做快照 |
| P1-3 反馈账本实施顺序 | 接受 | 反馈账本前置到 022-A，022-D 只扩展 claim/generation/tombstone |
| P2-1 硬过滤定义 | 接受清单，不接受无版本的自动放宽 | 新增 `realtime-hard-v2` 白名单及排除项 |
| P2-2 Scene Card 生命周期 | 接受 | 明确临时快照、预设存储、publish 版本闸门和转换条件 |
| P2-3 022-F 删除风险 | 接受，保留产品已批准的删除范围 | 022-E 先出导入证明，022-F 分三批删除并每批回归 |
| P2-4 状态 Schema 版本 | 接受 | 增加 `VERSION` 和 `HOST_STATE_VERSION_INCOMPATIBLE` 启动闸门 |
| P1-新1 资格函数顶层污染 | 接受 | 022-A 必拆 `eligibility.mjs`，静态断言按传递 import 判定 |
| P1-新2 taxonomy 误删风险 | 接受 | 保留 `taxonomy.mjs` 基础词表；只删除 `taxonomy-hierarchy.mjs` 语义匹配 |
| P1-新3 minimal-profile 无受控迁移源 | 接受 | 增加精确文件、SHA-256、禁止项与本地兼容校验前置 |
| P2-新1 硬屏蔽无状态归属 | 接受 | 增加版本化 settings 账本和 `HardEligibilityContext` |
| P2-新2 候选超过 100 | 接受并校正归属 | 上限属于新的 Hermes 候选视图，不属于 `FinalSelection` |

## 完成检查

- [x] 022-A～F 全部完成；
- [x] 专项、全量、隐私和恢复测试通过；
- [x] Hermes 隔离加载与默认环境 Skill 安装完成；
- [x] 产品负责人在 Hermes 发起首轮真实推荐验证，发现 SceneSpec 十字段契约报错和运行时无预设场景；
- [x] 实机验证未绕过错误或放宽约束，而是暂停并把修复、预设场景基础设施与继续验收转交 TASK-023；
- [x] 文档与实际活动调用路径一致；
- [x] 022-E 删除前导入关系证明与 022-F 每批删除回归记录完整；
- [x] 无未处理的 TASK-022 范围内 P0/P1；
- [x] minimal-profile 迁移文件与批准 manifest 的 SHA-256 一致，且未混入实验运行层；
- [x] 全部权威文档对 taxonomy 都明确区分“基础词表保留 / 层级语义匹配删除”；
- [x] 任务移入 `tasks/completed/`；
- [x] 默认 Hermes Skill 的安装已经产品负责人授权；cron、远端推送、正式发布和旧工作树删除仍需单独批准。

## 复盘

### 实机验证过程

2026-08-01，产品负责人已在 Hermes 环境安装本任务交付的 Skill，并开始真实推荐验证。宿主工具和 Skill
能够进入正式调用路径，但通勤推荐在场景阶段暴露了两个此前合成与隔离测试没有覆盖的产品缺口：

1. `field_confidence` 虽要求覆盖十个关键字段，指令和 Schema 却没有一次性公开精确字段路径，Hermes
   在重建输出时连续遗漏不同字段并耗尽两次生成机会；
2. 正式运行时没有 active preset，通勤等高频表达只能从零编译临时场景，既放大了十字段错误，也无法
   复用稳定的场景定义和预生成队列。

产品负责人没有要求绕过 Schema、增加第三次隐式重试或启用旧场景，而是暂停本轮用户可感知验收，先建立
TASK-023。该任务负责十字段契约公开化、首批预设场景基础设施、可靠路由和错误分类；真实供给、逐场景
激活与队列质量验收继续按 TASK-023/024 的边界推进。

### 结论

- 做得好的：架构切换、受控 CLI、状态边界和失败关闭策略在真实环境中生效；遇到契约错误时系统停止，
  没有猜测或放宽硬约束。实机问题也在继续扩展真实数据和自动化之前被发现。
- 可以改进：合成 QA 验证了“缺字段会被拒绝”，但没有验证 Hermes 是否能从请求中一次发现全部必填路径；
  零预设冷启动在代码上合法，却没有作为高频真实场景的可用性风险进入验收设计。
- 任务边界：TASK-022 以宿主架构、Skill 安装和真实链路启动完成为闭环；本次实机发现的是场景产品能力
  缺口，已形成有明确范围、失败处理和验收条件的 TASK-023，不继续扩大 TASK-022。
