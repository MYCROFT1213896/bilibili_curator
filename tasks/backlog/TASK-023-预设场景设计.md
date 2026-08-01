# TASK-023：首批预设场景基础设施与可靠路由

**状态**：IN_PROGRESS

**设计审阅**：Hermes 与 Claude 已审阅；产品负责人已确认修正方向

**当前负责人**：ChatGPT 负责后续实现与 QA；Hermes 负责实机验证；Claude 按需独立复审

**创建日期**：2026-08-01

**启动日期**：2026-08-01

**实施分支**：`codex/task-023-preset-scenes`

**依赖**：TASK-022、D-003、D-005、D-006、D-008、D-012

**审阅记录**：Hermes 与 Claude 的审阅意见及产品负责人裁决已合并到本卡；临时反馈文件不再保留。
产品负责人于 2026-08-01 接受经技术复核后的修正建议。

## 用户问题

Hermes 实机测试通勤推荐时，正式运行时没有 active preset，常见场景请求只能从零生成临时
`SceneSpec`。场景编译指令只要求 `field_confidence` 覆盖“十个关键字段”，却没有列出精确字段名；
输出 Schema 也只把 `field` 定义为普通字符串。Hermes 连续漏填不同字段，两次生成机会耗尽后进入
`clarification_required`，本次推荐中断。

仓库虽然存在通勤、睡前、专注和电台四张历史 Scene Card，但它们只是工程样本，不等于已经进入私有
运行时。现有 `scene publish` 的首次创建又必须引用仍在有效期内、已通过校验的临时场景，不能把产品批准的
静态定义确定性初始化为 preset。直接用脚本写 `.runtime` 会绕过统一 CLI、Schema、版本、幂等和审计边界。

因此本任务要解决的是“预设场景基础能力”，而不是一次性完成场景供给运营：

- 建立四张产品批准、以消费条件为主的官方 Scene Card；
- 通过受控宿主命令把官方卡初始化为 inactive preset；
- 让 Hermes 能识别 active preset 并优先复用，不再无谓现场编译；
- 修复临时 SceneSpec 的十字段契约和错误分类；
- 把真实公开供给、首次激活和真实队列验收交给后续 TASK-024。

## 目标与价值

建立可审计、可版本化、可复用的首批预设场景基础设施，使常见场景在后续具备供给后可以直接使用 preset
队列或 preset 实时终选；同时保持个体主题兴趣由 `minimal-profile.v1` 和本轮明确要求决定，预设只表达
屏幕、注意力、时长、节奏和内容消费方式，不把历史工程样本中的个人口味固化成通用硬约束。

TASK-023 完成时，四张官方卡必须已经通过受控入口进入运行时，但保持 inactive，不宣称已经上线。
TASK-024 负责补足真实供给、逐场景达到首次激活门槛、独立激活并完成真实队列验收。

## 范围

### 本次要做

- 定义四张官方 Scene Card：通勤、睡前助眠、专注工作、人声电台；
- 新增统一宿主 CLI 下的受控官方 preset bootstrap，只读取仓库批准的定义并创建 inactive preset；
- bootstrap 复用当前 Scene Card 本地契约、不可变版本、幂等键、基础版本和权限边界；
- 在官方卡运行时元数据中保存来源和别名，`scene list` 返回可路由的去标识摘要；
- Hermes 命中 active preset 时优先 `queue claim`，队列不可用时使用同一 `scene_id` 做实时终选；
- 临时 SceneSpec 请求一次性公开全部十个 `field_confidence` 精确路径，并在 Schema 中限制合法路径；
- 修复生成失败后的错误分类，禁止把所有二次失败都转换成固定的屏幕澄清问题；
- 使用合成数据覆盖 bootstrap、inactive 隔离、preset 路由、SceneSpec、fallback、版本和隐私边界；
- 更新 TASK-023 范围内的权威文档和 Hermes Skill 工作手册，但不安装默认 Skill 或 cron。

### 明确不做

- 不在本任务采集新的 B站公开内容，不生成搜索计划，不修改生产内容池；
- 不在本任务实现 `suitable_scenes` 场景语义标注、供给诊断、首次激活门槛或长期供给监控；
- 不在本任务激活四张官方 preset，不生成或发布其真实每日队列；
- 不创建 stage / activate / deactivate 包状态机、pack journal、`pack_id` 或 `catalog_version`；
- 不直接写 `.runtime`，不创建绕过统一宿主 CLI 的 seed 脚本；
- 不改变用户从已校验临时场景保存自定义 preset 的现有 `scene publish` 语义；
- 不新增 taxonomy、数值画像、taste profile、隐藏语义预排序或第二套推荐引擎；
- 不使用 Cookie、UID、首页推荐、关注动态、浏览器登录态或其他未授权个人来源；
- 不把一次通勤、睡前或专注请求自动写入长期画像；
- 不在本任务真实安装或替换 Hermes 默认 Skill/cron；仍遵守 D-006 的单独批准要求；
- 不创建 TASK-024 文件；本卡只记录明确的后续交接边界。

## 成功标准

- 可自动验证：
  - 四张官方 Scene Card 全部通过 taxonomy、SceneSpec fallback 和 preset 本地契约；
  - bootstrap 只接受仓库白名单内的 seed ID，不接受调用方提交任意 Scene Card 正文；
  - bootstrap 要求确认词、幂等键和每张场景的基础版本；重复调用可重放，不覆盖来源不符的已有 preset；
  - bootstrap 首次创建四张独立的 version 1 preset，均为 `active=false`；局部中断可通过幂等重放收口；
  - inactive 官方卡不会进入 `scene prepare` 模板、fallback、queue prepare、在线 claim 或 maintenance 队列枚举；
  - `scene list` 返回场景 ID、名称、明确别名、版本、来源和 inactive 状态，不返回路径或卡片全文；
  - SceneSpec instructions、机器可读字段清单、Schema、fallback 和本地校验共用同一份十字段常量；
  - 缺少多个置信度字段时一次返回完整缺失列表；纯 preset 路由不调用 `scene prepare`；
  - `screen_availability=none` 的通勤卡触发现有可听性和画面依赖硬门槛；
  - 活动传递 import 图不重新引入 022-F 已删除或冻结模块，专项和全量测试通过。
- 必须实机验证：
  - 在隔离状态根执行 bootstrap，四张卡均可列出且保持 inactive；
  - bootstrap 重放、版本冲突、来源冲突和中断恢复均返回稳定结果；
  - 使用合成 active preset/queue 验证名称、别名、preset claim 和 preset 实时终选路由；
  - 自定义临时场景一次生成成功；构造多字段缺失时一次看到完整错误；
  - 构造非屏幕类二次错误时不再向用户提出无关的屏幕问题；
  - 确认没有读取真实个人行为、修改正式内容池、激活 preset、生成真实队列或安装 Skill/cron。
- 用户可感知结果：TASK-023 本身只建立能力，不宣称场景已上线；TASK-024 激活场景后，用户说“通勤、
  睡前、专注、听电台”等明确请求时可以优先使用稳定 preset，不再因重复拼装 `field_confidence` 中断。

## 隐私边界

- 数据来源与授权：本任务只读取仓库内产品批准的静态场景定义，测试使用合成画像、内容和队列；不读取新的
  B站公开数据或个人行为数据。
- 最小字段：官方 Scene Card、名称、明确别名、来源标记、版本、active 状态和必要的审计字段。
- 保留与删除：官方卡通过现有 `0700/0600` 私有 preset 版本结构保存；bootstrap 失败只保留稳定状态和
  去敏错误码。inactive 版本没有用户交付影响，错误定义通过新版本修正，不直接删除或编辑状态文件。
- 是否调用外部服务：自动化与隔离 bootstrap 不调用外部服务；Hermes 仅用于结构化契约和路由实机验证，
  不接收新的个人数据来源。真实 B站公开采集与内容理解属于 TASK-024。

## 需要产品负责人决定

无。产品负责人已经确认：

- 删除官方 pack 状态机，改为受控官方 preset bootstrap；
- bootstrap 只初始化 inactive preset，不负责供给、激活或队列；
- 通勤默认 `screen_availability=none`，保证无需看屏幕；
- TASK-023 建立能力，TASK-024 负责真实供给、首次门槛、独立激活和真实队列；
- 专注场景扩大到低视觉依赖的环境音、音乐和慢节奏人声等内容，但不声称本地硬过滤已保证全部“低打扰”；
- 五条严格语义候选是 TASK-024 的首次激活最低条件，不代表持续供给保证；
- 保留 preset 优先路由、SceneSpec 十字段公开化和错误分类修复；
- 睡前维持 12～90 分钟，电台维持 15～120 分钟；
- `field_confidence` 保留现有十项兼容口径，`hard_constraints` 继续使用聚合路径。

## 技术方案

### 批判性评估

审阅反馈正确指出，原方案把产品定义、官方包生命周期、真实供给、激活和队列全部绑在 TASK-023，工程上
过度耦合。四场景整包激活还会让一个供给较弱的场景阻塞其他场景。按场景独立激活更符合当前
`scene publish`、preset version 和 queue binding 的既有模型。

但“现有 `scene publish` + 直接 seed 脚本”不能原样实施：首次 `scene publish` 必须引用已校验临时场景，
而直接写 `.runtime` 又违反统一 CLI 边界。本任务采用更小的折中方案：新增受控 `scene bootstrap` 命令，
只把仓库批准的静态卡写成 inactive preset；后续 TASK-024 达到门槛后，再用现有 `scene publish` 对已经存在的
preset 独立切换 `active=true`。这样不改变用户保存临时场景的 publish 语义，也不维护第二套 pack 生命周期。

通勤安全也必须以代码事实为准。当前可听性与画面依赖硬检查只在 `screen_availability=none` 时执行；因此
默认通勤若保持 `occasional`，不能声称“所有候选都无需看屏幕”。本卡将默认通勤改为 `none`。未来如要提供
“地铁上可以看手机”的宽松变体，应单独设计，不污染默认通勤。

专注场景可以放宽正向供给，但需降低承诺：本地资格目前不硬检查 `information_density`、`pace` 或
`emotional_intensity`。TASK-023 只声明期望值和低视觉依赖硬门槛；“实际低打扰”由 TASK-024 的语义标注、
供给验证和 Hermes 终选共同验收。

### 首批官方场景定义

四张卡统一遵守：主题硬排除为空；主题兴趣主要来自 active profile；正向形式表达消费方式；所有 `pace`
都使用数组；`minimum_quality` 仍为确定性门槛。

| 场景 | ID / 明确别名 | 上下文 | 消费条件 | 正向形式 | 硬排除形式 |
|---|---|---|---|---|---|
| 通勤 | `scene_commute`；通勤、上班路上、下班路上、地铁上、公交上、走路时 | `partial` / `none` / `informed` | 10～45 分钟；中等信息；最低可听性 high；最高画面依赖 low；最高情绪 medium；`["steady", "fast"]` | 资讯解读、知识讲解、深度分析、人声杂谈、播客、故事叙述 | 高能混剪、游戏实况 |
| 睡前助眠 | `scene_sleep`；睡前、准备睡觉、睡觉前、助眠 | `low` / `none` / `relaxed` | 12～90 分钟；低信息；最低可听性 very_high；最高画面依赖 low；最高情绪 low；`["relaxed"]` | 故事叙述、读书分享、人声杂谈、播客、环境音 | 高能混剪、新闻盘点、游戏实况 |
| 专注工作 | `scene_focus`；专注、工作时、学习时、写作时、背景音 | `background` / `none` / `sustained_focus` | 20～180 分钟；低信息；最低可听性 very_high；最高画面依赖 very_low；最高情绪 low；`["relaxed", "steady"]` | 环境音、音乐表演、人声杂谈、播客；正向主题可含白噪音、环境音、氛围音乐、音乐 | 高能混剪、游戏实况、幽默短片 |
| 人声电台 | `scene_radio_talk`；电台、听播客、人声陪伴、随便听人聊聊 | `background` / `none` / `accompanied` | 15～120 分钟；中等信息；最低可听性 very_high；最高画面依赖 very_low；最高情绪 medium；`["relaxed", "steady"]` | 人声杂谈、播客、访谈、故事叙述 | 高能混剪、游戏实况、音乐表演 |

专注场景不再硬排除知识讲解、教程、深度分析和资讯解读；这些内容若要进入后续正式供给，仍须满足无屏幕
可听性/画面依赖硬门槛，并在 TASK-024 中证明信息密度、节奏和情绪确实适合背景播放。

“开车”不列为首版通勤明确别名，避免产品在没有驾驶专项交互和责任说明时主动鼓励使用；如果用户自行明确
表达驾驶需求，临时场景仍必须保持 `screen_availability=none`，不能放宽。

首版排名权重固定为：

| 场景 | user_profile | scene_fit | quality | freshness | novelty |
|---|---:|---:|---:|---:|---:|
| 通勤 | 0.40 | 0.35 | 0.15 | 0.05 | 0.05 |
| 睡前助眠 | 0.35 | 0.45 | 0.10 | 0.02 | 0.08 |
| 专注工作 | 0.15 | 0.60 | 0.15 | 0.02 | 0.08 |
| 人声电台 | 0.40 | 0.38 | 0.10 | 0.02 | 0.10 |

`minimum_quality`：通勤为 0.55；睡前、专注和电台为 0.50。具体正向权重写入仓库批准定义并接受契约测试，
不得根据临时采集结果自动改写。

### 受控官方 preset bootstrap

仓库保存固定 seed `core_listening_v1`，内容包括四张 Scene Card、明确别名和来源信息。CLI 只接收 seed ID、
确认词、幂等键和四个目标场景的基础版本，不接收场景正文：

```json
{
  "seed_id": "core_listening_v1",
  "base_versions": {
    "scene_commute": 0,
    "scene_sleep": 0,
    "scene_focus": 0,
    "scene_radio_talk": 0
  },
  "idempotency_key": "bootstrap_core_listening_v1",
  "confirm": "BOOTSTRAP_OFFICIAL_PRESETS"
}
```

- 命令入口为统一宿主 CLI 的 `scene bootstrap`，不得新增直接写状态的旁路脚本；
- 只加载仓库白名单 seed；未知 ID、Schema 错误、词表外值或调用方附带 Scene Card 正文一律拒绝；
- 每张卡独立写入现有 preset immutable version 和 active pointer 记录，但固定 `active=false`；
- `runtime_metadata.source="core_listening_v1"`、`approved_by="TASK-023"`，明确别名也保存在运行时元数据中；
- 每张卡使用调用方提供的 `base_versions` 做冲突检查，不覆盖非同源或版本漂移的已有 preset；
- 同一幂等键只允许完全相同的输入；局部中断时已写入的卡仍为 inactive，重放负责完成剩余成员；
- 不引入整包 active 状态、pack journal 或原子四卡激活，因为局部 inactive 不会进入用户路径；
- TASK-024 对每张卡独立完成首次供给验收后，使用现有 `scene publish`、匹配的 `base_version` 和
  `SAVE_PRESET_SCENE` 把该卡切为 active；不需要新的 activate 命令。

### preset 优先路由

```text
用户请求 → profile inspect + scene list
       ├→ 明确命中 active preset 且未改变消费硬条件 → queue claim
       │        └→ 队列过期/耗尽 → recommend prepare(scene_id) 实时终选
       ├→ 只补充主题偏好 → preset + current_request 实时终选
       └→ 改变屏幕/时长/节奏/硬排除 → scene prepare 临时编译
                                      └→ 仅在 preset 不放宽明确硬条件时绑定 fallback
```

- `scene list` 返回名称、明确别名、来源、版本和 active 状态，不返回内部路径或卡片全文；
- inactive 官方卡只能用于检查和后续 TASK-024，不参与路由或 fallback；
- 名称或别名明确命中 active preset 时不调用 `scene prepare`；含糊表达或多个 preset 同时匹配时不猜；
- preset 队列不可用不等于场景不存在，优先以同一 `scene_id` 走实时终选；
- 用户只增加“想听 AI、历史、人物故事”等主题时，不重写 Scene Card，使用 `current_request`；
- 用户改变无屏幕、时长范围或明确排除条件时生成临时 SceneSpec；fallback 不能放宽用户明确硬条件。

### field_confidence 契约

SceneSpec 继续要求以下十个精确路径，并从单一导出常量生成 instructions、机器可读请求字段、专用 Schema、
fallback 和本地校验：

```text
context.attention_mode
context.screen_availability
context.desired_outcome
soft_preferences.duration_minutes
soft_preferences.information_density
soft_preferences.minimum_listenability
soft_preferences.maximum_visual_dependency
soft_preferences.maximum_emotional_intensity
soft_preferences.pace
hard_constraints
```

- SceneSpec 专用 `field_confidence.items.properties.field` 使用上述枚举，并要求恰好 10 项；重复项继续由语义校验拒绝；
- `scene prepare` 增加机器可读 `required_field_confidence`，instructions 同时逐项列出十个名称；
- `hard_constraints` 的 status 表示“这一组约束是否有可靠用户/模板依据”，不是过滤代码是否确定执行；
- `hard_constraints.excluded_topics` 等叶子路径不能代替聚合路径；本轮不改成 9 项或 12 项；
- 提示词版本升级，已准备的旧请求按原版本在 30 分钟内自然过期，不迁移或篡改；
- 校验继续一次返回完整 `validation_errors`；上层不得只取第一项，也不得在修复时丢失正确条目；
- 第二次失败时：有安全 preset fallback 则使用；确实缺少用户屏幕信息才询问屏幕；纯格式或证据错误返回
  可诊断生成失败并建议重试或选择 preset，不向用户提出无关问题。

### TASK-024 交接边界

TASK-024（待单独建卡和批准）负责：

- 从 inactive Scene Card 的正向主题、形式和时长生成匿名公开搜索计划；
- 热门、分区、搜索串行采集、时长预筛、去重和 total pool staging；
- 传入 Scene Card 做规则/必要语义标注和 `suitable_scenes` 判断；
- 使用 `realtime-hard-v2 + suitable_scenes` 做双门槛诊断；
- 把“每场景至少 5 条严格语义候选”作为首次激活最低条件，而非长期供给保证；
- 每个场景达标后独立 `scene publish active=true`，不阻塞其他已达标场景；
- 为已激活场景生成真实队列并完成 Hermes claim 验收；
- 另行规划长期 maintenance monitor，处理数量下降、下架、重复和质量漂移。

TASK-024 以 TASK-023 的仓库定义和 inactive preset 为输入；TASK-023 不依赖 TASK-024 才能完成。

### 模块与数据流

```text
仓库批准 seed → scene bootstrap → 四张独立 inactive preset
                                      ├→ scene list / 合成路由 QA
                                      └→ TASK-024 公开供给与语义验收
                                               └→ 单场景 ≥ 5 → 独立 scene publish active=true

用户原话 → active preset 名称/别名与硬条件判断
        ├→ preset queue / preset realtime
        └→ 临时 SceneSpec（公开十字段契约）→ 本地校验 → 临时推荐 / 安全 fallback
```

### 风险与降级

- 风险：官方 seed 与已有同 ID preset 冲突。
- 失败处理：bootstrap 要求每张卡的基础版本和来源匹配；不覆盖不同来源，返回稳定冲突码供人工处理。
- 风险：bootstrap 在四张卡之间中断，出现部分 inactive 记录。
- 失败处理：所有新记录固定 inactive，不进入推荐；相同输入幂等重放完成剩余记录，无需 pack journal。
- 风险：别名过宽导致错误命中。
- 失败处理：只保存产品批准的明确表达；inactive 不参与路由；含糊或改变硬条件时走临时编译。
- 风险：专注允许知识或人声内容后，现有硬资格无法证明其信息密度和节奏低打扰。
- 失败处理：TASK-023 不激活；TASK-024 必须通过语义标注、场景匹配和 Hermes QA 后才可独立激活。
- 风险：五条候选在下架、去重或反馈后快速耗尽。
- 失败处理：五条只作为首次激活门槛；claim 继续做实时硬复核并可诚实返回无结果，长期监控另行规划。
- 回滚方式：TASK-023 只产生 inactive 版本；错误定义不进入用户路径，通过修正版 seed/version 收口。
  TASK-024 激活后的回滚使用现有 `scene publish active=false` 和基础版本，不删除用户画像、反馈或内容池。

### 实现清单

- [ ] 四张官方 Scene Card 和 seed 白名单
- [ ] 受控 `scene bootstrap`、来源/别名、版本与幂等
- [ ] inactive preset 隔离与 scene list 摘要
- [ ] preset 优先路由和安全 fallback
- [ ] SceneSpec 十字段契约与错误分类
- [ ] 单元/集成/中断恢复/隐私测试
- [ ] 权威文档、Hermes Skill 和隔离实机说明

## 代码 QA

### 独立复审发现

- 当前底层缺失字段校验已经批量收集错误，重点是请求不可发现和 Hermes 重建输出时反复遗漏；
- 当前 `scene publish` 首次创建必须引用有效临时场景，不能承担静态官方卡初始化；
- 直接 seed 脚本会绕过“所有业务写入只走统一宿主 CLI”的边界；
- 原 pack 状态机和四卡原子激活相对本地单用户场景过度设计；独立 inactive 写入允许安全幂等收口；
- 当前可听性和画面依赖硬门槛只在 `screen_availability=none` 时执行，默认通勤必须据此改为 none；
- 当前本地资格不硬检查信息密度、情绪强度和节奏，专注场景的低打扰承诺必须交给 TASK-024 验收；
- 五条候选是首次激活门槛，不是长期供给或可用性承诺；
- 当前固定澄清文案把所有二次失败都解释为屏幕不明确，与实际契约错误不一致。

### 修复

- 尚未开始；本卡已经根据 Hermes、Claude 和产品负责人裁决完成设计修订，等待后续启动实现。

### 证据

```text
专项测试：待实现
全量回归：待实现
覆盖率：待实现
语法/差异检查：待实现
当前只读基线：scene_count=0；content=320；queue scene_count=0
```

详细 QA 可另写 `TASK-023-QA-REPORT.md`。

## Hermes 实机验证

- [ ] 在隔离状态根执行受控 bootstrap，四张卡均可列出且保持 inactive
- [ ] 验证 bootstrap 重放、版本冲突、来源冲突和中断收口
- [ ] 使用合成 active preset/queue 验证名称、别名、claim、preset 实时终选和 fallback
- [ ] 验证 inactive preset 不进入 prepare、fallback、maintenance、queue 或在线路由
- [ ] 验证临时 SceneSpec 十字段一次生成和多字段错误汇总
- [ ] 验证非屏幕类二次错误不会产生无关屏幕澄清
- [ ] 确认没有读取真实个人行为、修改正式内容池、激活 preset、生成真实队列或安装 Skill/cron
- [ ] 将去标识结果写回任务卡或 QA 报告

## 完成检查

- [ ] 四张官方 Scene Card 和受控 bootstrap 完成
- [ ] 四张运行时 preset 均为 inactive，来源、别名和版本可审计
- [ ] preset 路由、SceneSpec 十字段契约与错误分类完成
- [ ] 自动化测试与代码 QA 通过
- [ ] 必要的 Hermes 隔离实机验证通过
- [ ] TASK-024 交接输入和首次激活口径明确
- [ ] 文档与实现一致
- [ ] 无未处理 P0/P1
- [ ] 产品负责人完成必要决策
- [ ] 任务已移入 `tasks/completed/`

## 决策记录

| 日期 | 决策者 | 决策 | 原因 |
|---|---|---|---|
| 2026-08-01 | 产品负责人 | 首批定义通勤、睡前助眠、专注工作和人声电台四张官方卡 | 覆盖当前最常见的纯听消费场景 |
| 2026-08-01 | 产品负责人 | 删除 pack 状态机，新增统一 CLI 下的受控官方 preset bootstrap | 保留校验、版本、幂等和审计，同时避免第二套生命周期 |
| 2026-08-01 | 产品负责人 | bootstrap 只创建 inactive preset；TASK-024 负责真实供给和独立激活 | 解除单场景供给对其他场景的阻塞，避免未验收场景进入用户路径 |
| 2026-08-01 | 产品负责人 | 默认通勤使用 `screen_availability=none` | 让现有可听性和画面依赖硬门槛真正生效，保证无需看屏幕 |
| 2026-08-01 | 产品负责人 | 专注扩大为低视觉依赖的环境音、音乐和慢节奏人声等内容，同时降低“低打扰”承诺 | 扩大合理供给，但承认信息密度和节奏仍需 TASK-024 语义验收 |
| 2026-08-01 | 产品负责人 | 每场景 5 条严格语义候选是首次激活最低条件，不是长期供给保证 | 安全过滤与持续可用性是两个不同问题 |
| 2026-08-01 | 产品负责人 | 保留 preset 优先路由和 `field_confidence` 十字段公开化 | 直接解决常见请求重复现场编译和当前实机报错 |
| 2026-08-01 | 产品负责人 | 睡前为 12～90 分钟，电台为 15～120 分钟 | 维持已确认的中长内容消费口径 |

## 复盘

- 做得好的：在实现前区分了“场景定义能力”和“真实供给运营”，并用当前代码验证了 bootstrap、通勤安全
  和专注低打扰承诺中的错误假设。
- 可以改进：初稿把四场景原子激活当成安全必要条件，忽略了 inactive 局部写入没有用户影响，也把
  `scene publish` 的用户保存语义与官方初始化混在一起。
- 对后续任务的启发：任务边界应沿状态生命周期拆分。TASK-023 提供受控定义和路由能力；TASK-024 以真实
  供给证明每个场景何时可以独立进入用户路径；长期可用性监控不能被一次五条候选验收替代。
