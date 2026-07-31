# 测试与 QA 策略

最后复核：2026-07-31。

## 当前测试状态

旧 `ProductionRuntime`、API、软打分/召回及其测试已在 022-F 分批删除。当前质量信号只由
保留能力、新宿主契约和清理完整性测试构成；历史测试结果保留在 Git 与分批证据中。

2026-07-31 022-F 最新结果：

- `npm run test:task022a`：11/11 通过；
- `npm run test:task022b`：7/7 通过；
- `npm run test:task022c`：10/10 通过；
- `npm run test:task022d`：10/10 通过；
- `npm run test:task022e`：19/19 通过（维护/CLI 10 + Skill/安装/cron 9）；
- `npm run test:task022f`：3/3 通过（物理删除、相对 import 完整性、实验层零残留）；
- `npm run check:host-imports`：34 个可达模块、80 条边、0 个冻结依赖；
- `npm test`：139/139 通过；删除前 329/329 基线和每批结果见 022-F 证据；
- Skill Creator `quick_validate.py`：通过；Hermes 0.19 临时 `HERMES_HOME` 中为 `local / enabled`，
  `prompt-size` 离线加载通过；未安装真实 Skill/cron，未读取真实个人数据。

## 分层责任

| 层次 | 负责人 | 证明内容 |
|---|---|---|
| 静态与单元测试 | ChatGPT | import 边界、Schema、纯函数、99/100/101 边界 |
| 集成测试 | ChatGPT | CLI、私有状态、权限、原子写、版本、幂等和删除 |
| 端到端隔离测试 | ChatGPT | 四条链路、Hermes 输入输出隔离、失败降级 |
| 真实环境测试 | Hermes | 模型/provider、真实 Skill、真实队列交互 |
| 产品验收 | 产品负责人 | 画像、场景、推荐和每日队列实际可用 |

## 022-0 文档基线检查

- Markdown 相对链接全部可解析；
- TASK-022、STATUS、ARCHITECTURE、PRIVACY、TESTING 和 D-012 叙事一致；
- 目标规格均标明“未实现”，旧规格均带失效或局部复用横幅；
- 所有 taxonomy 删除说明都区分：保留 `taxonomy.mjs`、删除 `taxonomy-hierarchy.mjs`；
- minimal-profile manifest 的源文件 SHA-256 与旧工作区现存文件一致；
- Git 变更只在 `docs/`、`tasks/`，不包含代码、Skill、cron 或 `.runtime`。

## TASK-022 目标验收门

### 022-A：依赖、迁移和状态

- 活动路径静态测试从 `curator-host-cli` 和目标 Skill 入口遍历**传递 import**；
- `eligibility.mjs` 及所有新宿主调用者不得加载 `taxonomy-hierarchy.mjs`、`taste-profiles.mjs`、
  Profile v3、六通道召回或旧 Runtime；
- minimal-profile 逐文件 SHA-256 与批准 manifest 一致，旧 `index.mjs` 不原样迁移；
- 去标识化 fixture 可生成、校验和渲染 `minimal-profile.v1`；
- 本机既有 TASK-021 产物只做 Schema、覆盖和哈希兼容检查，不输出内容；
- `VERSION` 缺失、损坏或不兼容时拒绝读写；目录/文件权限分别为 `0700/0600`；
- settings、feedback、jobs 和 locks 均有版本、幂等、原子替换与 previous 恢复测试。

### 022-B：画像和场景

- initial/update/no_change/correction/rollback/delete 全路径；
- 重复增量不产生重复事实，单次弱信号不被规则升级为偏好；
- 临时 Scene Card 只随请求存在，不污染预设；
- 预设 publish 要求显式动作和 `base_version`；两次非法编译只能使用请求显式绑定的合法回退。

### 022-C：内容和实时终选

- 内容刷新 staging 校验失败不覆盖 active；展示前 B站不可验证时不投递；
- 硬资格白名单逐项测试，新增硬规则必须升级策略版本；
- 设置账本中的屏蔽创作者在本地排除，Hermes 输入不含设置或反馈明细；
- `HostCandidateSnapshot` 在 99/100/101 条时分别发送 99/100/100 条；101 条按稳定源顺序截断，
  `eligible_total`、`sent_count`、`truncated` 和视图哈希正确；
- `FinalSelection` 默认 1、最多 3，候选外 ID、陌生证据、错哈希、过期和漂移均拒绝；
- 展示前失效只从 Hermes 已选集合做减法，不补选、不重做快照。

### 022-D：队列

- 每个 active preset 产生 ready、empty 或 degraded 的明确结果；
- `QueueSelection` 深度、顺序、重复 ID、快照成员关系和生成版本均校验；
- daily run 幂等且并发只发布一代；失败保留未过硬有效期的上一代；
- claim 写账本后不重复领取，投递前按最新反馈、设置、硬资格和可用性复核；
- 明确临时要求绕过旧队列；合法空集不对同一集合无限重试。

### 022-E：Skill、每日维护和隔离环境

- Skill 只能调用 `curator-host-cli`，静态拒绝直接文件编辑、Cookie/密钥提取和旧 CLI；
- Hermes 输入快照证明不含 facts、历史/反馈明细、设置账本、被排除 ID/原因或绝对路径；
- 四条链路的超时、非法输出、版本漂移、状态损坏和恢复均有测试；
- 真实 Skill/cron 只有在单独批准后安装；Hermes 隔离 smoke 通过后再产品验收；

022-E 专项还必须覆盖：无画像/行为时稳定跳过、公开采集局部/整体失败、画像与 QueueSelection
最多两次、全部 active preset 整代发布、内容输入与 generation 落盘后的中断恢复、同一 daily 并发
只允许一个持锁者、Hermes 载荷去敏和损坏维护记录拒绝猜测；实时 FinalSelection 还要验证首次
非法/过期输出重试、第二次 `no_selection`，以及 `shown` 落盘后中断的原输入恢复。

### 022-F：删除

- 022-F 每批删除前保存精确文件清单，删除后重跑传递 import、保留能力和全量测试；
- `taxonomy.mjs` 与 Hermes 契约测试始终保留，只有 `taxonomy-hierarchy.mjs` 及其语义测试删除。

## 旧测试分类

### 保留并迁移为新质量信号

- 内容 Schema、公开 API 采集、展示前可用性检查；
- `SceneSpec` / `FinalSelection` Schema 与成员、哈希、证据、时效校验；
- `taxonomy.mjs` 基础枚举校验；
- 观看历史白名单解析、授权、删除、权限、原子写和恢复；
- 硬资格规则（抽到干净模块后）。

### 已从活动测试删除、仅在 Git 中作迁移证据

- 六节点 `ProductionRuntime` 顺序、旧 `next_action` 和旧 API；
- 旧 profile curator、joint curation、Hermes 角色包和旧 cron；
- TASK-014 Phase E 的旧端到端链路。其隐私/事实守恒用例可提炼，旧编排不能照搬。

### 已随冻结模块分批删除

- `taxonomy-hierarchy.mjs` 层级语义匹配、taste profile、Profile v3 数值投影；
- 六通道召回、旧确定性语义回退、profile compatibility/agent/versioning；
- Phase C-2 实验运行层及只证明旧 Runtime 的测试。

删除时没有静默忽略旧测试失败：每批先保存精确清单，再运行活动 import、保留专项和全量测试，
结果已写入 022-F 证据。归档材料不进入新生产入口或 `npm test`。

## 失败判定

- 保留能力或新宿主专项失败：阻塞对应阶段；
- 传递 import 出现任一冻结模块：阻塞进入下一阶段；
- 隐私载荷测试失败、私有文件被 Git 跟踪或权限错误：P0，阻塞所有发布；
- Hermes 实测失败：保留上一份合法画像、内容池和队列，不接回旧软算法；
- 真实增量数据、Skill、cron、push、merge 或旧工作树删除没有单独批准：不得执行。
