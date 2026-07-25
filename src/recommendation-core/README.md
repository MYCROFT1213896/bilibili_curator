# 推荐核心

本目录提供无外部依赖的规则推荐实现，当前读取 mock 内容池、User Profile、Scene Card 和 profile 级反馈状态。

## 当前流程

```text
schema 校验 -> 排除过期/失效 -> 去重 -> 硬约束过滤
-> 用户与场景评分 -> 生命周期和反馈修正 -> Top 20 -> 规则 Top 1
```

当前不调用 LLM，也不读取真实 B 站数据。未来如接入模型或真实采集，必须另立任务评审。

## 核心接口

```js
recommendForScene(sceneCards, contentPool, sceneId, userProfile, feedbackState, options)
applyFeedback(state, { profileId, sceneId, video, action })
recordRecommendation(state, { profileId, sceneId, video })
recordPlayback(state, { profileId, video })
```

`recommendForScene` 返回 Top 1、Top 20、清洗诊断和 `breakdown`。反馈状态的 `profile_id` 必须与画像一致，否则立即报错。

资格策略默认使用 `realtime-hard-v2`：场景时长、排除主题/类型、最低质量，以及无屏幕场景的可听性、画面依赖和字段置信度都由 `evaluateEligibility` 一次性执行。迁移期可在 `options.eligibilityMode` 传入 `legacy-v1` 复现 TASK-008 旧资格行为；该模式只用于兼容和回滚，不代表满足新硬约束。

## 反馈语义

- `like/dislike`：相互替换，派生全局 UP 主与标签信号。
- `not_fit_scene`：排除当前场景中的该视频，并对相似内容施加场景惩罚。
- `skip`：抑制后续三轮，不改变兴趣。
- `later`：映射为 `saved`，恢复前不推荐。
- `bad_scene_fit`：仅作为旧名称兼容输入。

所有摘要从当前视频记录计算，因此重复反馈幂等，反转反馈不会留下旧计数。

## 验证

```bash
node --test tests/recommender.test.mjs
node demo/cli.mjs --profile tech --scene focus
```
