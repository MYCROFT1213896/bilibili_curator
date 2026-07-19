# User Profile 规格

User Profile 描述跨场景长期偏好；Scene Card 描述当前环境。两者分别参与规则评分，避免把“喜欢某类内容”和“当前场景不能接受”混成一个信号。

## 基础画像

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
