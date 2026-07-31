# 内容池规格

> **TASK-022-C 已收敛宿主发布边界。** 公开采集、Schema 和可用性检查继续复用；新宿主通过
> `content refresh` 完成 staging/active 发布。下文旧画像驱动采集策略只作迁移证据，不进入
> 新宿主传递 import 图或候选排序。
> 下文 `update-pool` 命令属于已删除旧采集链，仅保留历史证据；当前使用 `content refresh` 或
> `maintenance daily`。

## 新宿主发布边界

- 受控公开采集器先产出标准化 VideoItem，宿主 `content refresh` 不读取 Cookie、Token、UID 或
  浏览器登录状态；
- staging 校验 Schema、基础 taxonomy 枚举和重复 BVID，失败时不覆盖上一 active；
- 通过后保存不可变版本并原子切换 active，只将合法且标记为 `available` 的视频按源顺序发布；
- `recommend prepare` 再基于当前场景、反馈和显式设置执行 `realtime-hard-v2`，内容池本身不按
  画像、话题、创作者、taste 或 recall score 重排；
- `recommend resolve` 只对 Hermes 已选内容做展示前 B站可用性复核。

内容池是规则推荐的候选输入。TASK-002 使用 schema `4.0` 的真实 B站公开视频池；单元测试继续使用隔离的 mock API 响应，不依赖外部网络。

## 清洗流程

采集处理顺序为：用户画像与全部运行时 Scene Card 形成动态分区计划、热门/分区采集、过滤小于 30 秒和广告内容、rule-v1 粗标签、按 BVID 去重、合并 7 天内旧池、llm-v1 批量增强、schema 校验。发布门槛为 300 条，上限 350 条，热门内容约占 30%。重复项合并采集来源，优先保留热门版本，再比较采集时间和质量分。

Scene Card 只影响供给规划和可重建的场景候选视图，不参与正式总池的成员裁决。不适合任何当前固定场景的视频仍可进入总池；`candidatesByScene` 不落入 `pool.items` 的真相边界，也不能替代请求时的实时资格检查。旧 `applyMultiScenePreFilter` 不再用于减少正式池或 LLM 标注输入。

新构建结果在 `collection_summary.pool_boundary_version` 记录 `total-pool-v1`；`funnel_stats.candidate_view_only` 为 `true`。旧池没有该元数据时仍可读取，但下一次构建会补齐。

## 状态边界

- 视频内在状态 `availability`：`available`、`expired`、`invalid`。
- Profile 投递状态：`available`、`recommended`、`played`、`skipped`、`saved`。
- `expired/invalid` 永不进入推荐；`saved` 暂停推荐；`skipped` 抑制三轮；`recommended/played` 分别承担重复推荐惩罚。

## VideoItem 字段

- 身份与展示：`video_id`、`title`、`up_name`、`url`、`cover_url`。
- 时间与来源：`source`、`collected_at`、`published_at`。
- 基础特征：`duration_seconds`、`basic_stats`、`quality_score`、`availability`。
- 内容理解：`ai_tags`、`summary`。
- LLM 公开上下文：标题、最长 2000 字公开简介、UP 主、分区、时长、公开统计和 rule-v1 粗标签。
- B站来源边界：`origin: "bilibili"`、`content_kind: "video"`、`is_ad: false`、`collection_sources`、首次/最后采集时间和公开 API 字段置信度。

## 标签体系 v4.1

`topics`、`content_types`、`creator_styles` 可多选；`duration_bucket` 使用 `short/medium/long/extra_long`。信息密度、可听性、画面依赖和情绪强度统一使用：

```text
very_low, low, medium, high, very_high
```

其中：

- `listenability` 衡量用户不持续看屏幕时，能否主要依靠声音理解内容并获得完整体验。
- `visual_dependency` 衡量图表、演示、字幕、画面笑点、操作步骤等视觉信息对理解内容的重要程度。
- 两者必须独立填写：有清晰人声的视频仍可能高度依赖画面；画面简单的环境音内容则可能具有很高可听性。
- `tagging_metadata.field_confidence` 必须分别记录这两个字段的置信度。证据不足时不得把可听性猜成 `high/very_high`。

未知等级和词表外标签是致命错误，不能静默接受。`suitable_scenes` 可以为空，因为并非所有内容都适合四个预设场景；空数组比强制制造场景匹配更准确。

对于可能进入听觉优先场景的高价值候选，Hermes 可按需结合公开字幕、音频、章节或内容摘要复审可听性。复审结果仍需经过等级枚举与字段校验，并按视频 ID、内容版本和分析时间缓存；字幕或音频不可用时保留原标签和低置信度，不阻塞总内容池发布。

`tagging_metadata.source` 支持：

- `rule-v1`：粗标签，`needs_llm_enrichment: true`。
- `llm-v1`：通过 strict JSON Schema、规范词表和 VideoItem 校验的增强标签，`needs_llm_enrichment: false`，包含按字段置信度、短理由和增强时间。
- `hermes-v1`：通过 `ContentAnalysisPatch`、公开视频/证据版本绑定和运行时语义校验的复审标签，`needs_llm_enrichment: false`；深度复审的关键字段 `known` 必须引用公开摘要证据。

LLM 调用失败、输出不合法或预算用尽时，单条视频保留 rule-v1；不会因为一条失败而丢弃整个内容池。

`collection_summary.strategy` 为 `popular-plus-dynamic-profile-scene-demand-v3` 时，`demand_sources` 记录本次读取的画像与场景 ID，`plan` 记录反向映射后的实际分区配额。环境音、白噪音和氛围音乐在分区映射中归入音乐分区；其他场景标签同样通过映射数据匹配，不在 Planner 中硬编码场景逻辑。

## 验证

```bash
npm test
npm run update-pool:dry-run
npm run evaluate-tags
```

黄金集固定 30 条真实池样本，整体加权得分必须 >80% 才满足 LLM 标签质量门槛。Mock 测试只验证工程契约，不能替代真实模型评分和人工复核。
