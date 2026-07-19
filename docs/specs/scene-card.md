# Scene Card 规格

Scene Card 描述当前环境需求。用户只看到名称和说明，推荐核心读取上下文、偏好、硬约束和排序权重。

## 核心结构

```json
{
  "scene_id": "scene_sleep",
  "name": "睡前助眠",
  "context": {
    "attention_mode": "low",
    "screen_availability": "none",
    "desired_outcome": "relaxed"
  },
  "preferences": {
    "information_density": "low",
    "minimum_listenability": "very_high",
    "maximum_visual_dependency": "low",
    "maximum_emotional_intensity": "low"
  },
  "hard_constraints": {
    "excluded_topics": ["电竞"],
    "excluded_content_types": ["高能混剪"],
    "minimum_quality": 0.55
  },
  "ranking_weights": {
    "user_profile": 0.28,
    "scene_fit": 0.5,
    "quality": 0.1,
    "freshness": 0.02,
    "novelty": 0.1
  }
}
```

四类等级字段统一使用五级枚举。`hard_constraints` 只放确定不能接受的条件；`ranking_weights` 总和应为 1，推荐核心仍会校验并归一化。

## 场景反馈

静态 Scene Card 不保存伪造的零值摘要。推荐时根据当前 profile 的 `not_fit_scene` 状态派生 `feedback_summary`，包括样本数和主题、内容类型、UP 主风格的负向计数。它只影响对应场景，不进入用户全局兴趣。
