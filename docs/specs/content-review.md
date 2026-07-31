# Hermes 内容分析与可听性复审规格

> **局部复用，待 TASK-022-C 收敛。** 字段证据和 Schema 校验可保留；旧独立角色、旧 Runtime
> adapter 及经 `recommender.mjs` 带入的软语义依赖不能进入新宿主活动路径。

Hermes 内容分析角色通过独立、可校验的 JSON 边界补充内容标签，尤其是
`listenability`（可听性）和 `visual_dependency`（画面依赖）。当前生产 adapter
已接入该模块；它不负责采集媒体、决定总池成员或绕过实时硬约束。

代码入口：

- `src/content-review/content-review.mjs`：请求构建、校验、补丁应用、按需路由与版本缓存协议。
- `src/content-review/evaluation.mjs`：固定去标识评价集的可听性与画面依赖评分。
- `tools/content-review-cli.mjs`：供真实 Hermes 使用的 `prepare`、`resolve` 和 `plan` JSON CLI。
- `data/evaluation/listenability-review-golden-set.json`：八类受控合成反例，不对应真实 B站视频或账号。

## 三层内容理解

1. 现有 `rule-v1` 和公开元数据继续提供低成本粗标签。
2. `metadata` 复审可由 Hermes 校正主题、形式、节奏、使用条件等字段，但仅凭元数据不能把可听性或画面依赖升级为 `known`。
3. `deep` 复审只路由高价值、关键字段低置信度、且可能进入严格无屏幕场景的内容。它至少需要一项调用方已经合法取得的公开字幕、音频或章节摘要。

教程步骤、图表、字幕梗、游戏操作、舞蹈、混剪和视觉叙事属于关键反例。即使存在人声，也不能据此推断为适合纯听。

## 输入与隐私边界

`buildContentAnalysisRequest()` 只向 Hermes 提供：

- 视频 ID、标题、公开简介、UP 主名称、时长、发布时间、公开统计和公开分区；
- 当前粗标签及逐字段置信度；
- 规范词表、合法场景 ID、复审深度和触发原因；
- 最多三项、单项不超过 4000 字、总计不超过 8000 字的去标识公开证据摘要。

当前模块不新增字幕、音频或章节抓取器，不接收原始音频缓冲区、完整字幕、
Cookie、Token、用户画像或观看历史。主动获取方式、授权范围、保留时间和
成本预算仍需产品负责人另行决定；在此之前，调用方必须保证摘要来源合法。

## 输出与信任边界

Hermes 只能返回 `ContentAnalysisPatch`：

- `video_id`、公开视频内容版本、提示词版本、证据引用、场景 ID 和有效期必须与请求一致；
- `runtime` 必须为 `hermes`，角色必须为 `content_analyst`；
- 主题、内容类型、创作者风格、等级和节奏只能使用请求给定的枚举；
- 深度复审把可听性或画面依赖标为 `known` 时，逐字段置信度必须引用深度摘要证据；
- 普通元数据复审的两个关键字段只能是 `low_confidence` 或 `unknown`。

合法补丁以 `hermes-v1` 写回 VideoItem 的分析字段，再由现有 `validateVideoItem()` 和 `evaluateEligibility(..., realtime-hard-v2)` 复核。Hermes 不能删除 VideoItem、改变公开视频版本或把硬约束违规内容送入终选。

## 路由、缓存与失败降级

`planDeepContentReviews()` 只选择质量分达到默认 `0.65`（或调用方显式标记为高价值）、关键字段低置信度、且被严格无屏幕资格检查以复审原因暂缓的内容。已被时长、排除项、质量等其他硬条件淘汰的内容不会浪费深度复审预算。默认每轮最多 20 条，调用方可进一步收紧。

缓存键绑定视频 ID、公开视频内容版本、复审深度、提示词版本和每项证据的来源版本；合法结果最长复用 30 天。内容、提示词或证据版本变化会自动失效。模块只返回 `cache_entry`，不默认持久化；缓存存储位置与保留策略必须由后续获批的调用方明确管理。

以下情况均保留原标签并返回 `blocks_pool_publication:false`：

- 没有合法公开证据；
- Hermes 不可用或超时；
- 输出非法、过期或绑定信息不一致；
- 预算耗尽；
- 缓存损坏或失效。

因此深度复审失败不会阻塞总内容池发布，也不会通过放宽无屏幕硬门槛伪造候选。

## CLI

```bash
# 从受控输入生成最小化 Hermes 请求
node tools/content-review-cli.mjs prepare \
  --input-file tests/fixtures/task-012-stage4-content-review-input.json

# 校验 Hermes 输出并返回更新后的视频和可选缓存条目
node tools/content-review-cli.mjs resolve \
  --request-file /tmp/content-review-request.json \
  --video-file tests/fixtures/task-012-stage4-content-review-input.json \
  --output-file /tmp/content-review-output.json

# 验证不可用降级，不要求模型输出
node tools/content-review-cli.mjs resolve \
  --request-file /tmp/content-review-request.json \
  --video-file tests/fixtures/task-012-stage4-content-review-input.json \
  --unavailable
```

CLI 只读写显式 JSON 文件和 stdout，不修改正式内容池、画像、反馈状态或 Hermes 账本。

## 自动化门槛

```bash
npm run smoke:task012-stage4
npm run test:task012-stage4
npm test
npm run test:coverage
```

固定评价集必须保持严格听觉场景的“必须看画面”违规率为 0。自动评价证明结构和守卫有效，不替代真实 Hermes 对代表性语义反例的实机验收。
