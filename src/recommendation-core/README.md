# 推荐核心

本目录提供无外部依赖的确定性资格、基础打分、反馈状态和故障回退。生产调用方是 `ProductionRuntime` 与 `joint-curation`，不再提供独立 Demo CLI。

## 当前流程

```text
schema 校验 -> 排除过期/失效 -> 去重 -> 硬约束过滤
-> 用户与场景评分 -> 生命周期和反馈修正 -> Top 20 -> 规则 Top 1
```

本目录本身不调用 LLM；它消费上游已经校验的结构化内容池、画像和 Scene Card。

## 核心接口

```js
recommendForScene(sceneCards, contentPool, sceneId, userProfile, feedbackState, options)
applyFeedback(state, { profileId, sceneId, video, action })
recordRecommendation(state, { profileId, sceneId, video })
recordPlayback(state, { profileId, video })
```

`recommendForScene` 返回确定性候选、清洗诊断和可选合法快照。反馈状态的 `profile_id` 必须与画像一致，否则立即报错。

生产资格固定使用 `realtime-hard-v2`：场景时长、排除主题/类型、最低质量，以及无屏幕场景的可听性、画面依赖和字段置信度都由 `evaluateEligibility` 一次性执行。`legacy-v1` 只保留为代码兼容枚举，生产门面和 Skill 不暴露该模式。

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
npm run test:task013
```
