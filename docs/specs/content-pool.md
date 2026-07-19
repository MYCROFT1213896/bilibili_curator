# 内容池规格

内容池是规则推荐的候选输入。TASK-002 使用 schema `4.0` 的真实 B站公开视频池；单元测试继续使用隔离的 mock API 响应，不依赖外部网络。

## 清洗流程

采集处理顺序为：热门/画像分区采集、过滤小于 30 秒和广告内容、规则标签、schema 校验、按 BVID 去重、合并 7 天内旧池。发布门槛为 300 条，上限 350 条，热门内容约占 30%。重复项合并采集来源，优先保留热门版本，再比较采集时间和质量分。

## 状态边界

- 视频内在状态 `availability`：`available`、`expired`、`invalid`。
- Profile 投递状态：`available`、`recommended`、`played`、`skipped`、`saved`。
- `expired/invalid` 永不进入推荐；`saved` 暂停推荐；`skipped` 抑制三轮；`recommended/played` 分别承担重复推荐惩罚。

## VideoItem 字段

- 身份与展示：`video_id`、`title`、`up_name`、`url`、`cover_url`。
- 时间与来源：`source`、`collected_at`、`published_at`。
- 基础特征：`duration_seconds`、`basic_stats`、`quality_score`、`availability`。
- 内容理解：`ai_tags`、`summary`。
- B站来源边界：`origin: "bilibili"`、`content_kind: "video"`、`is_ad: false`、`collection_sources`、首次/最后采集时间和公开 API 字段置信度。

## 标签体系 v3

`topics`、`content_types`、`creator_styles` 可多选；`duration_bucket` 使用 `short/medium/long/extra_long`。信息密度、可听性、画面依赖和情绪强度统一使用：

```text
very_low, low, medium, high, very_high
```

未知等级是致命错误，不能静默降级。辅助标签 `pace`、`suitable_scenes` 和 `tag_confidence` 只作为弱信号。

## 验证

```bash
npm test
npm run update-pool:dry-run
```

rule-v1 标签来自标题、简介、分区、时长和互动量，必须携带 `tagging_metadata`；当前统一标记 `needs_llm_enrichment: true`，避免把规则推断冒充高质量语义理解。
