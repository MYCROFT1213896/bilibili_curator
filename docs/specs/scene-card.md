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

## 可听性契约

每个固定场景和 Hermes 生成的自定义场景都必须明确：

- `context.screen_availability`：用户能否持续看屏幕。
- `preferences.minimum_listenability`：候选视频最低可听性。
- `preferences.maximum_visual_dependency`：可接受的最高画面依赖。

当 `screen_availability` 为 `none` 时，可听性是硬门槛，不能仅靠主题匹配、热度或用户兴趣绕过。可听性不足或画面依赖过高的内容不得进入该场景终选；字段置信度不足时，应先触发 Hermes 字幕/音频复审，复审不可用则降权或暂不进入终选。

当用户可以看屏幕时，可听性可以作为软偏好，不需要从总内容池永久删除视觉型内容。自定义场景中如果用户没有说明屏幕条件，Hermes 应根据活动描述保守推断；该推断会显著改变候选范围时，应在结果中保留推断依据，而不是悄悄写成用户长期偏好。

TASK-012 阶段 3 已把该原则实现为确定性校验：未明确屏幕条件时，临时 SceneSpec 只能使用 `none` 或 `occasional`，并必须在 `assumptions` 中引用本轮用户描述；明确无屏幕或只能偶尔看时，Hermes 输出不能放宽上限。`sceneSpecToSceneCard()` 只做字段和权重表示转换，生成的临时卡与固定卡继续共用 `recommendForScene()`、`evaluateEligibility()` 和 `realtime-hard-v2`，不会产生另一套资格逻辑。

临时卡的运行时元数据会标记来源契约、提示词版本、有效期和 `persist_to_profile:false`。阶段 3 没有保存临时场景的入口；如果未来需要把场景保存为常用设置，必须另行设计授权和持久化规则。

TASK-012 阶段 1 的 `realtime-hard-v2` 具体顺序为：内容可用性与广告/类型、全局创作者屏蔽、用户反馈状态、场景时长、排除主题/类型、最低质量，最后是无屏幕场景的可听性与画面依赖。无屏幕场景中，`listenability` 或 `visual_dependency` 只要不是 `known`，就先以 `*_review_required` 退出候选；阶段 4 的复审成功后才能重新进入。`legacy-v1` 只用于显式迁移回退，不满足此契约。

## 场景反馈

静态 Scene Card 不保存伪造的零值摘要。推荐时根据当前 profile 的 `not_fit_scene` 状态派生 `feedback_summary`，包括样本数和主题、内容类型、UP 主风格的负向计数。它只影响对应场景，不进入用户全局兴趣。
