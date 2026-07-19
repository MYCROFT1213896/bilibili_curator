# 内容池规格

内容池是规则推荐的候选输入。TASK-001 基线使用 schema `4.0` 的确定性 mock 回归池。

## 清洗流程

处理顺序固定为：schema 校验、排除 `expired/invalid`、按 `video_id` 去重。重复项优先保留较新的 `collected_at`，再比较 `quality_score`。当前预期为 500 条原始记录、484 条可用记录、去重后 480 条候选。

## 状态边界

- 视频内在状态 `availability`：`available`、`expired`、`invalid`。
- Profile 投递状态：`available`、`recommended`、`played`、`skipped`、`saved`。
- `expired/invalid` 永不进入推荐；`saved` 暂停推荐；`skipped` 抑制三轮；`recommended/played` 分别承担重复推荐惩罚。

## VideoItem 字段

- 身份与展示：`video_id`、`title`、`up_name`、`url`、`cover_url`。
- 时间与来源：`source`、`collected_at`、`published_at`。
- 基础特征：`duration_seconds`、`basic_stats`、`quality_score`、`availability`。
- 内容理解：`ai_tags`、`summary`。
- `_mock`：仅用于离线样本分类和测试报告。

## 标签体系 v3

`topics`、`content_types`、`creator_styles` 可多选；`duration_bucket` 使用 `short/medium/long/extra_long`。信息密度、可听性、画面依赖和情绪强度统一使用：

```text
very_low, low, medium, high, very_high
```

未知等级是致命错误，不能静默降级。辅助标签 `pace`、`suitable_scenes` 和 `tag_confidence` 只作为弱信号。

## 验证

```bash
node --test tests/recommender.test.mjs
```

真实 B 站内容采集不在 TASK-001 范围内；未来接入时需重新定义来源字段、发布门槛和失败降级。
