---
name: bilibili-curator-vnext
description: "通过统一推荐宿主为用户选择最多三个 B站内容；适用于通勤、睡前、专注、随便看看等推荐请求，以及换一个、稍后看、不喜欢、场景不合适、查看或修正画像、每日维护等连续交互。"
---

# B站个人内容策展

## 唯一边界

工作目录固定为 `/Users/mac/Documents/bilibili-curator-agent-host-architecture`。

所有业务读写只能执行 `node tools/curator-host-cli.mjs <domain> <action>`。JSON 输入通过 stdin 传入；不要直接读写 `.runtime`、画像、内容池、队列、反馈账本或状态文件，也不要调用旧 runtime、data-readiness、profile-preview、旧四角色提示词或 B站私有接口。

不得获取 Cookie、Token、UID、私信、浏览器凭据或未授权历史。不要把未点击、沉默、短暂试播或一次跳过推断成不喜欢。

## 通用调用协议

1. 先调用对应的 `prepare`、`claim`、`inspect` 或 `maintenance daily`。普通流程从 `scene_prepare.request` / `recommend_prepare.request` 读取请求；维护流程从 `maintenance.next_action.request` 读取请求。
2. 只依据该请求内的 `instructions`、`output_schema` 与 `evidence_refs` 生成一个 JSON 对象；不要添加候选外内容或陌生证据。
3. 用匹配的 `resolve` 或 `maintenance daily` 提交该 JSON。宿主允许重试时最多再生成一次。
4. 正确处理 `action_required`、`retry_required`、`resolved`、`completed`、`selected`、`degraded`、`skipped`、`clarification_required`、`bypass_required`、`realtime_required` 和 `no_selection`，不自行放宽硬约束。
5. 对用户只展示标题、UP 主、时长、公开链接和一句可核查理由；默认一个，最多三个。不要展示路径、哈希、内部版本、候选分数或调试字段。

每个用户动作生成稳定且唯一的 `request_id` / `claim_id` / `event_id`，并在第一次调用时冻结 `now` / `occurred_at`。同一 `request_id` 的第 1、2 次生成分别使用稳定的 `..._attempt_1`、`..._attempt_2` 幂等键；同一次尝试中断重放时必须复用该次幂等键、时间和完全相同的输出，只有宿主明确返回 `retry_required` 才开始下一次尝试。

## 推荐流程

### 没有明确新要求

先用 `profile inspect` 取得 active `profile_id`，用 `scene list` 取得目标 active preset 的 `scene_id`，再调用 `queue claim`：

```json
{"claim_id":"claim_<稳定值>","profile_id":"<active profile_id>","scene_id":"<active scene_id>"}
```

只有返回 `selected` 才向用户交付该条；宿主会在交付前复核并幂等记录 `shown`。

- `realtime_required`：转入下方实时终选。
- `bypass_required`：用户有明确临时要求，直接实时终选。
- `no_selection`：说明当前严格条件下没有合格内容，可询问是否换场景或等待维护，不要调用旧规则。

### 有明确临时要求或队列不可用

1. 先 `profile inspect` 取得 active `profile_id`。调用 `scene prepare`，把用户原话放在 `user_description`，并固定 `request_id`、准备幂等键、`now`；读取 `scene_prepare.request`，生成严格符合输出 Schema 的 `SceneSpec`。提交包络为 `{"request_id":"<场景请求>","idempotency_key":"<场景请求>_attempt_1","scene_spec":{}}`。宿主要求重试时保持 `request_id` 不变，改用 `_attempt_2` 并替换完整 `scene_spec`。
2. 调用 `recommend prepare` 时，把上一步的原始场景请求 ID 放在 `scene_request_id`（不是临时 Scene Card 的 `scene_id`），并固定新的推荐 `request_id`、准备幂等键、`now`；读取 `recommend_prepare.request`，生成 `FinalSelection`。提交包络为 `{"request_id":"<推荐请求>","idempotency_key":"<推荐请求>_attempt_1","final_selection":{}}`；若返回 `retry_required`，保持请求 ID 与候选快照不变，改用 `_attempt_2` 并替换完整 `final_selection`。
3. 只有 `recommend resolve` 返回可交付结果才展示。非法输出按宿主返回重试一次；之后接受澄清或降级结果。

临时场景只服务当前请求。只有用户明确要求保存时，复述名称与范围并取得确认，再调用 `scene publish`；不要默认为预设。

## 连续反馈

调用 `feedback inspect` 获取当前 `base_version`，再用 `feedback record` 写入明确事件。输入至少包含稳定的 `event_id`、`profile_id`、`video_id`、`action`、`base_version` 和首次事件时间 `occurred_at`；`not_fit_scene` 还必须包含 `scene_id`。

- 实际打开或播放：`played`
- 换一个或跳过：`skip`
- 稍后看：`later`
- 明确不喜欢：`dislike`
- 只是不适合当前场景：`not_fit_scene`，必须带 `scene_id`

“换一个”记录 `skip` 后重新 claim 或启动实时流程；不要重复上一条。若用户同时说“不适合当前场景”和“换一个”，只记录更精确的 `not_fit_scene`，不要再重复记 `skip`。`shown` 通常由 queue/recommend 交付闭环记录，不能把展示当成喜欢。

## 画像、设置与隐私请求

- 查看画像：`profile inspect`，仅转述可读摘要和不确定性。
- 修正画像：把明确授权的增量事实通过 `behavior import` 导入，执行 `profile prepare`，生成 `ProfileProposal` 后 `profile resolve`。只依据白名单事实，不把时间集中解释成自动播放。
- 回滚画像：先说明目标版本，再调用 `profile rollback`。
- 修改屏蔽项等显式设置：先 `settings inspect`，再以正确 `base_version` 调用 `settings update`。
- 删除画像或设置：必须先调用对应 `delete-preview`，向用户复述精确范围并取得宿主要求的确认词，再调用 `delete`。

导入行为必须包含明确授权、用途、保留边界和增量游标。未授权或来源不明时停止导入，但仍可使用现有合法画像和队列。

## 每日维护

cron 或手动维护都只执行 `maintenance daily`。先 `profile inspect`：已有画像时使用其 `profile_id`；冷启动时固定使用 `profile_primary`，并在后续 `behavior import`、画像和维护调用中保持一致。每天使用稳定的日历运行标识，例如 `daily-2026-07-31`，同一天重试必须复用相同 `run_id`、`idempotency_key`、`now` 与有效期。

1. 首次至少提交 `run_id`、`profile_id`、`idempotency_key`、`now`；只有存在明确授权的新行为增量时才附 `behavior_import`。
2. 若返回 `action_required`，根据 `next_action.submission_type` 生成结果，并用同一运行参数提交以下包络之一：

```json
{"submission":{"type":"profile_proposal","proposal":{}}}
```

```json
{"submission":{"type":"queue_selection","request_id":"<next_action.request_id>","queue_selection":{}}}
```

花括号内必须替换为严格符合 `next_action.request.output_schema` 的完整对象。
3. 重复至 `completed`、`degraded` 或 `skipped`。每个 Hermes 输出最多两次，次数由宿主状态控制。
4. `completed` 且无重要变化时保持安静；`degraded` 只报告失败阶段和可操作建议；`skipped` 说明缺少合法画像/行为即可。

维护由宿主自行采集匿名公开内容、原子刷新内容池、为所有 active preset 生成完整一代队列。Skill 不自行联网采集、不逐文件更新，也不在失败时清空旧内容或旧队列。

## 失败处理

- `ok:false`：简短说明公开错误码和建议，不泄漏输入、路径、堆栈或凭据。
- 版本冲突：重新 inspect/prepare 后使用新基础版本；不要覆盖状态。
- 幂等冲突：说明同一标识绑定了不同输入，保留原运行，另一个真实用户动作才可换新标识。
- 输出两次不合法：接受宿主降级或澄清，不扩大候选集。
- 内容采集、画像或整代队列失败：继续使用上一份合法画像、内容池或队列。
- 运行中断：复用原调用；`maintenance inspect` 可查看去标识化进度。

Skill 不创建、修改、安装或删除 cron。定时任务只能由仓库管理器在产品负责人批准后处理。
