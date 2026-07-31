# Hermes 场景编译器规格

> **022-B 已接入新宿主。** `SceneSpec`、最小化输入和本地硬校验继续保留；
> 旧 `next_action`、Runtime adapter 和降级编排已由统一宿主工具契约取代。

场景编译器把用户对“这一轮想看什么、怎么消费内容”的简单描述编译为临时
`SceneSpec`。Hermes 负责语义理解，Node.js 负责最小化输入、Schema、证据和
时效校验、已批准预设适配以及确定性降级。

模块不调用仓库内的大模型客户端，不读取完整画像或观看历史，也不写画像或
反馈状态。生产控制器通过 `next_action` 把最小请求交给真实 Hermes，再校验
其结构化输出。

## 输入边界

`buildSceneCompilationRequest()` 只接受并发送：

- 最多 280 字的当前需求描述；
- 最多 800 字的画像摘要；
- 运行时标记为 `type=preset` 的已批准 Scene Card 结构化模板；`draft` 卡不会进入；
- topics、content types、creator styles、五级消费条件和 pace 合法枚举；
- 本次请求的 ID、证据引用、提示词版本和最长 30 分钟有效期；
- 当前 `SceneSpec` JSON Schema。

调用方即使额外传入完整画像或观看历史，也不会进入 `hermes_input`。密钥、Cookie、Token 等凭据样式会被隐私闸门直接拒绝。画像摘要仍须由上游按最小化原则生成，不能借“摘要”字段塞入逐条观看记录。

## 输出与信任边界

Hermes 必须输出 `SceneSpec 1.0`，并满足：

- `generated_by.runtime` 为 `hermes`，角色为 `scene_compiler`，提示词版本与请求一致；
- `scene_id` 原样复用请求值，`scene_type` 为 `temporary`；
- 证据引用只能复制当前请求中的引用，用户描述和画像摘要两项不能省略，引用元数据不能改写；
- `generated_at` 不早于请求，`valid_until` 不晚于请求的 30 分钟上限；
- 屏幕、注意力、目标、时长、最低可听性、最高画面依赖、情绪强度、节奏、硬排除、软偏好和五项排名权重完整；
- 十个关键字段都有置信度和证据引用；
- 软偏好不与硬排除冲突，排名权重之和为 1。

任一条件不满足时，非法输出不会进入推荐核心。

## 屏幕条件

程序先识别用户明确说出的“完全不看、只能偶尔看、可以持续看”等上限：

- 明确完全不看时，Hermes 只能输出 `none`；
- 明确只能偶尔看时，Hermes 不能输出 `available`；
- 没有明确说明时，只能保守输出 `none` 或 `occasional`，并在 `assumptions` 中记录原因且引用本轮用户描述；
- 不能识别的模糊说法按“未明确”处理，不会自动放宽为 `available`。

这是 Node.js 硬校验，Hermes 无权通过文字解释绕过。

## Scene Card 适配

`sceneSpecToSceneCard()` 把 SceneSpec 的加权数组转换成 Scene Card 已有的权重映射，并保留上下文、消费条件、硬约束和排序权重。适配后的临时 Scene Card 与固定场景都直接进入：

```js
recommendForScene(sceneCards, contentPool, sceneId, profile, feedbackState, {
  eligibilityMode: "realtime-hard-v2"
});
```

因此配置场景和自定义场景不维护第二套过滤逻辑；无屏幕时仍由生产唯一资格
函数执行可听性和画面依赖硬门槛。

## 临时性与降级

成功结果和降级结果都固定返回 `persist_to_profile: false`。模块不接收 Profile Store，也没有写文件或写账本代码；临时场景只在调用方当前请求中使用。

宿主允许同一请求最多两次 SceneSpec 生成。第一次非法返回稳定校验错误供 Hermes 修正；
第二次仍非法时：

1. 请求显式给出合法 `fallback_scene_id`：生成 `preset_fallback`，使用对应已批准预设 Scene Card；
2. 没有预设回退：返回 `request_user_clarification`，请用户补充“持续看、偶尔看或完全不看”；
3. 预设模板自身损坏：不复制模板或非法 Hermes 字段，继续请求用户补充。

## 公开接口

- `src/scene-compiler/index.mjs`：构建、校验、解析和适配函数；
- `tools/scene-compiler-cli.mjs prepare --input-file <JSON>`：生成最小化 Hermes 请求；
- `tools/scene-compiler-cli.mjs resolve --request-file <JSON> --output-file <JSON>`：校验并解析 Hermes 输出；
- `tools/scene-compiler-cli.mjs resolve --request-file <JSON> --unavailable`：显式模拟 Hermes 不可用；
- `tools/scene-compiler-smoke.mjs`：无真实数据、无模型调用的八项实机冒烟。

CLI 只向 stdout 输出一行 JSON，错误写入 stderr。它只读传入文件和运行时已批准预设 Scene Card，不修改输入文件或正式状态。
