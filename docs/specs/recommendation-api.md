# 本机推荐 API 规格

> **过渡期旧门面。** 本机 API 在切换前仍可运行，但不是 TASK-022 的目标宿主入口。
> 可复用的令牌、回环绑定、幂等和安全测试需经白名单迁移；目标门面见 [`host-tools.md`](host-tools.md)。

版本：1.0。仅供本机 App 使用。

## 启动与权限

```bash
npm run serve
```

服务固定监听 `127.0.0.1`，默认端口 `3210`。启动时生成随机令牌；请求必须使用
`Authorization: Bearer <token>` 或 `X-Curator-Token: <token>`。浏览器请求的
`Origin` 也必须来自 `127.0.0.1`。请求体上限 1 MiB，只接受 JSON。

## POST /recommend

请求：

```json
{
  "request_id": "req_example-001",
  "profile_id": "profile_tech_analyst",
  "scene_id": "scene_commute",
  "explicit_request": "可选的本轮简短要求"
}
```

- `request_id` 是幂等键；相同 ID 和相同内容返回原结果，不同内容返回冲突。
- MVP 只接受已有 Scene Card。自然语言临时场景由 Hermes Skill 处理。
- 每次只返回一个视频。

成功或确定性降级：

```json
{
  "ok": true,
  "status": "degraded",
  "recommendation": {
    "recommendation_id": "rec_...",
    "title": "视频标题",
    "bvid": "BVxxxxxxxxxx",
    "url": "https://www.bilibili.com/video/BVxxxxxxxxxx",
    "duration_seconds": 1800,
    "reason": "推荐理由"
  },
  "trace_id": "trc_...",
  "fallback_used": true,
  "availability": {
    "status": "available",
    "checked_at": "2026-07-28T07:00:00.000Z",
    "code": "VERIFIED"
  }
}
```

无合适内容：

```json
{
  "ok": true,
  "status": "no_suitable_video",
  "recommendation": null,
  "reason_code": "NO_ELIGIBLE_CANDIDATE",
  "retryable": false,
  "trace_id": "trc_...",
  "fallback_used": true
}
```

服务总期限 20 秒，最多检查 3 个候选。明确下架时排除该候选并重试；网络、限流或
超时导致无法验证时，返回可重试的无结果。

## POST /feedback

请求：

```json
{
  "event_id": "evt_example_001",
  "profile_id": "profile_tech_analyst",
  "recommendation_id": "rec_...",
  "type": "visual_dependent"
}
```

支持：

- `like`
- `dislike_topic`
- `already_heard`
- `too_long`
- `too_short`
- `visual_dependent`
- `skip`

`event_id` 幂等；推荐记录必须属于同一 `profile_id`。`dislike_topic` 作为内容负反馈
写入，`already_heard` 作为已播放硬抑制，其余场景适配类反馈只影响当前场景，不直接
修改正式画像或内容池。
