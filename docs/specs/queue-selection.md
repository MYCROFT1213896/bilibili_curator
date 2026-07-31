# 每日终选队列目标规格

> **状态：022-D 已实现并通过合成数据 QA。** 真实 Hermes 队列生成与产品质量验收留待 022-E；
> 当前不会自动安装 Skill 或定时任务。

## QueueSelection

`QueueSelection` 与在线 `FinalSelection` 分离。它为一个 active preset 和一个确定候选快照表达
Hermes 的有序队列提案，默认深度 5，可配置 3～10。

最小字段：

- `scene_id`、`scene_version`；
- `request_id`、`snapshot_hash`、画像与内容池版本；
- 有序 `items`，每项含候选 ID、理由、证据引用和 `source_rank`；
- `generated_at`、`expires_at`、`selection_schema_version`。

本地 resolve 拒绝重复 ID、候选视图外 ID、陌生证据、错版本、错哈希、过期或非法结构。

## 每日生成

```text
maintenance daily
→ 授权范围内的增量导入与必要画像维护
→ content refresh 成功发布
→ 枚举 active preset
→ recommend/queue prepare
→ Hermes QueueSelection
→ queue resolve + publish generation
```

- 临时 Scene Card 永不被 daily 枚举；
- 内容刷新失败不覆盖 active；可用旧池时按明确有效期降级，否则本轮不生成；
- 同一作业幂等键和输入版本只能发布一代；并发运行由锁合并或拒绝；
- 一个场景可以得到 ready、empty 或 degraded，不能伪造填满队列。

## 发布与领取

发布先写不可变 generation，再原子切换 active pointer。预生成不记录 `shown`。

`queue claim`：

1. 读取当前 active generation；
2. 按最新反馈、显式设置、硬资格、版本和 B站可用性逐项检查；
3. 跳过已播放、近期展示、明确拒绝、`not_fit_scene` 或已失效项目；
4. 每次最多返回 1 条；成功投递才原子写 claim journal 和 `shown`；
5. “换一个”领取下一条，不能重复已领取项。

明确临时要求绕过旧队列进入实时终选。队列全部失效时可进入实时终选；若实时合法集为空，返回
`no_selection`，不能降低硬门槛。

## 失败降级

- 新 generation 生成失败：继续使用未过硬有效期的上一代；
- 新 generation 合法为空：发布 empty 结果，不对同一空集合重复请求 Hermes；
- active pointer 切换失败：原 active 保持不变；
- claim 写账本失败：不返回未记账的结果，防止重复投递；
- Hermes 非法或超时：同一快照最多重试一次，仍失败则保留旧队列或返回无结果。
