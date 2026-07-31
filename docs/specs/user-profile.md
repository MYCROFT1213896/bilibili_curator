# User Profile 规格

> **已被 TASK-022 目标架构取代。** 本文的 Profile v3、数值权重和软评分只作历史迁移证据，
> 不得限制或指导新实现；唯一目标语义画像是 `minimal-profile.v1`。

User Profile 描述跨场景长期偏好；Scene Card 描述当前环境。两者分别参与规则评分，避免把“喜欢某类内容”和“当前场景不能接受”混成一个信号。

## Profile Schema v3.0

画像分为四层，避免不同来源互相覆盖：

- `long_term_weights`：可跨场景持续使用的稳定偏好；更新必须有授权证据，并受
  画像版本、断崖保护和撤销机制约束。
- `short_term_weights`：最近 30 天偏好，可以快速变化。
- `feedback_adjustments`：like/dislike 的可撤销、幂等增量。
- `manual_overrides`：用户明确设置的最终值，优先级最高。

最终兼容字段 `interest_weights` 的计算方式：有手动值时直接使用；否则使用 `0.7 × 长期 + 0.3 × 短期 + 反馈增量`，并限制在 0 到 1。某个标签只存在长期或短期一侧时直接使用该侧作为基础值，因此 v2 迁移后的有效权重完全不变。

`profile_metadata` 记录生成时间、数据来源、观看历史数量、模型成本、已应用反馈 ID、当前反馈效果、场景惩罚摘要和最近 1000 条手动编辑记录。

## 基础画像字段

- `interest_weights`：主题、内容类型、UP 主风格的 0 到 1 权重。
- `consumption_preferences`：时长、信息密度、可听性、画面依赖、情绪强度和节奏。
- `creator_affinity`：对具体 UP 主的基础亲和度。
- `avoidance`：软回避项和硬屏蔽名单。
- `exploration`：熟悉内容与新内容的平衡。

信息密度、可听性、画面依赖和情绪强度统一使用 `very_low/low/medium/high/very_high`。

## 反馈覆盖层

每个 profile 使用独立反馈状态。同一 `profile_id + video_id` 只保存一条当前记录，其中内容反馈、场景反馈和投递状态可以同时存在。

- `like/dislike` 相互替换，UP 主和标签信号从当前记录派生。
- `not_fit_scene` 只进入对应 Scene Card 摘要。
- `skip/later/played/recommended` 只控制投递生命周期。

当前三种画像是离线受控测试夹具，不代表产品支持多账号系统。

同一视频的 like/dislike 使用当前状态对账：动作未变化时不重复应用；like 改为 dislike 时先撤销 `+0.05`，再应用 `-0.15`。全量重算只替换长期和短期基础层，不覆盖反馈增量或手动设置。
