# Hermes 节点契约规格

> **局部复用，不是目标编排。** 四角色/六节点协议已被 TASK-022 取代；仅保留
> `SceneSpec`、`FinalSelection` 及其 Schema、基础词表、成员/哈希/证据/时效硬校验。
> `ProfilePatch`、旧召回请求和旧 Runtime adapter 不进入新宿主。

本文描述切换前控制器使用的四个 Hermes 业务角色及共享状态契约。
`SceneSpec`、`ContentAnalysisPatch`、`ProfilePatch` 和 `FinalSelection` 均已由
旧 `src/production-runtime/` adapter 已由 022-F 删除。当前宿主只复用 SceneSpec、
FinalSelection 等硬契约所需部分；Hermes 负责语义判断，本地代码负责契约、权限、候选快照、
状态恢复和确定性降级。

代码入口：

- `src/hermes-contracts/schemas.mjs`：可序列化、不可变的 JSON Schema。
- `src/hermes-contracts/validators.mjs`：结构校验、跨字段语义校验、候选快照校验和隐私闸门。
- `src/hermes-contracts/fallbacks.mjs`：无副作用或候选集内的确定性降级。
- `src/hermes-contracts/index.mjs`：统一导出入口。

## 共同字段

五类契约使用 Schema `1.0`，并统一包含：

| 字段 | 作用 |
|---|---|
| `schema_version`、`contract_type` | 明确结构版本和契约类型 |
| `generated_by.runtime` | 区分真实 `hermes` 输出和仓库内部 `deterministic` 降级 |
| `generated_by.role`、`prompt_version` | 绑定角色和提示词版本 |
| `evidence_refs` | 只保存不含原文的证据引用、来源版本和观察时间 |
| `field_confidence` | 按字段保存 `known/low_confidence/unknown`、0～1 分数和证据引用 |
| `generated_at`、`valid_until` | 控制生成时间和有效期 |
| `fallback_reasons`、`review_reasons` | 记录降级与后续复审原因 |

证据引用只能使用白名单类型，例如公开视频元数据、公开字幕摘要、最小化画像摘要、聚合行为、用户当前请求、固定场景模板和候选快照。它不是存放字幕原文、完整观看历史或提示词正文的容器。

外部 Hermes 结果通过 `resolve*` 接口时必须声明 `runtime: hermes`。调用方还可以传入 `expectedPromptVersion`，阻止旧提示词或伪造的内部降级输出被当成新结果接收。`runtime: deterministic` 只允许仓库降级器生成。

业务节点不得仅调用 `validate*` 后就接收外部输出；`validate*` 也用于检查仓库内部降级结果，因此默认允许两种 runtime。所有不可信 Hermes 输出必须经过对应的 `resolve*` 接口。

## 五类契约

### ContentAnalysisPatch

内容分析员只针对一个 `video_id + base_content_version` 提交字段补丁。主题、内容类型和创作者风格必须来自规范词表；等级字段使用统一五级枚举。`null` 表示保留现有值，不能借补丁删除完整 VideoItem 或绕过内容池 Schema。

非法输出降级为全部字段为 `null` 的无副作用补丁，现有标签继续服务，并写入复审原因。

内容复审 adapter 进一步绑定视频内容版本、提示词、证据原始引用、合法场景和
时效。普通元数据复审不能把可听性或画面依赖标为 `known`；深度复审的
`known` 必须引用公开字幕、音频或章节摘要证据。完整规则见
`docs/specs/content-review.md`。

### ProfilePatch

画像策展员不能返回或覆盖完整画像，只能提出最多 20 个受控操作：

- 兴趣权重小幅调整；
- 增删明确回避项；
- 调整消费偏好；
- 设置创作者亲和；
- 增加只作用于单一场景的回避。

兴趣权重增量必须是 `-1～1` 内的非零值，最终权重由本地限幅到 `0～1`；代码
不预设固定语义增量。全局操作不能冒充场景操作，场景回避也不能写入全局
偏好。画像策展 adapter 进一步绑定画像版本、提示词、全部证据、允许
场景/创作者和时效；负向变化与全局回避需要明确证据。确定性合并保护手动
覆盖，并提供幂等、审计、撤销和重放。模块只输出影子预览，正式提交由生产
闸门另行控制。完整规则见 `docs/specs/profile-curator.md`。

非法输出降级为空操作数组，画像保持原样。

### SceneSpec

场景编译器输出临时场景或固定场景降级，必须明确：

- 注意力和屏幕可用性；
- 目标和时长范围；
- 最低可听性、最高画面依赖、信息与情绪强度；
- 主题、内容类型、创作者风格和节奏软偏好；
- 排除主题、排除内容类型和最低质量；
- 排名权重以及对未说明条件的显式假设。

结构化输出中的加权偏好使用数组，避免动态对象键破坏严格 JSON Schema。
场景 adapter 把它转换为现有 Scene Card 权重映射，再交给同一个实时资格接口。

非法输出在调用方提供固定 Scene Card 时降级到该模板；没有模板时返回 `request_user_clarification`，不能自行猜测场景。

### FinalSelection

终选策展员必须绑定 `request_id` 和 `candidate_snapshot_hash`，只能从调用方提供的权威候选 ID 中选择一个、最多三个。`selected` 必须包含 1～3 个不重复、顺序连续的选择；`no_selection` 必须为空。

没有权威候选上下文时，任何终选都不能通过校验。非法、过期或候选集外输出只会选择调用方明确提供且仍在候选集内的确定性回退首选；否则返回不推荐。

调用方必须传入 `expectedRequestId`，防止不同请求的合法候选快照被串用。
联合终选还会逐项核对请求中的原始证据元数据：输出必须包含场景、画像摘要和
候选快照证据，每个 selection 必须同时引用并携带对应的公开视频证据和候选
快照证据。resolve 时输入版本或当前候选哈希发生变化，旧 FinalSelection 即使
结构合法也会被拒绝，并只对重新计算的当前合法快照执行回退。

### RecommendationState

共享状态只保存运行 ID、输入版本引用、节点状态、派生契约、候选 ID 和降级
原因。它不保存密钥、Cookie、完整画像、完整观看历史或敏感属性推断。六个
节点状态固定为场景编译、内容分析、画像策展、硬过滤、召回和终选，并由
`ProductionRuntime` 跨进程持久推进。

损坏状态降级为新的最小安全状态，不从损坏值复制候选、画像或节点结果。

## 校验与降级顺序

1. JSON Schema 检查必填字段、类型、枚举、长度和额外字段。
2. 隐私闸门检查密钥、Cookie、完整观看历史和敏感推断字段。
3. 检查证据引用、字段置信度、时间顺序、runtime 和提示词版本。
4. 执行契约特有语义规则，例如画像限幅、场景冲突和候选快照成员关系。
5. 全部通过才接收；失败只返回稳定的路径/错误码，不复制非法字段值。
6. 使用调用方提供的可信上下文执行确定性降级。

自动化入口：

```bash
npm run test:task012-stage2
```

专项测试不读取真实画像、观看历史、密钥或正式 Hermes 账本，也不写入 `data/`。
