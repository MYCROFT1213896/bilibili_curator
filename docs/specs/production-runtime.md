# 生产运行门面规格

> **已被 TASK-022 目标架构取代。** 本文只描述切换前仍可执行的旧 Runtime 和迁移证据，
> 不得作为新宿主实现依据。目标入口见 [`host-tools.md`](host-tools.md)；物理清理由 022-F 执行。

## 状态

TASK-013 的工程实现、自动化 QA 与 Hermes 实机验收均已完成。TASK-014 已把
生产门面升级到 `task-014-production-runtime-v2` /
`task-014-production-adapters-v2`，新增可选 `profile_evidence_batch`；旧摘要
输入继续兼容。门面尚未安装到默认 Hermes profile，正式画像和内容写入也仍
保持关闭；安装与灰度分别由 TASK-015、TASK-016 管理。

## 唯一入口

Hermes 只调用：

```bash
node tools/curator-runtime-cli.mjs <业务动作>
```

所有命令只向标准输出写一行 JSON。成功为 `{"ok":true,...}`，失败为 `{"ok":false,"code":"...","error":"..."}`。需要较大结构化输入的命令从标准输入或 `--input-file` 读取 JSON，上限为 1 MiB。

稳定业务动作如下：

| 动作 | 用途 |
|---|---|
| `doctor` | 检查版本、数据、权限、候选供给、旧 Skill 和 cron 冲突 |
| `status` | 查看去标识运行摘要和正式写入闸门 |
| `recommend start` | 创建一次推荐运行 |
| `recommend continue` | 提交当前 `next_action` 对应的 Hermes 输出 |
| `recommend inspect` | 跨进程读取当前状态和下一步动作 |
| `feedback record` | 记录展示、打开、播放及偏好反馈 |
| `profile commit/revert` | 受控提交或撤销已校验画像补丁 |
| `content commit` | 受控提交已校验内容补丁 |
| `gate status/configure` | 查看或显式配置正式写入闸门 |
| `cleanup preview/execute` | 预览或删除过期终态运行 |

## 推荐开始输入

固定场景：

```json
{
  "profile_id": "profile_tech_analyst",
  "scene_id": "scene_commute",
  "mode": "shadow"
}
```

临时自然语言场景：

```json
{
  "profile_id": "profile_tech_analyst",
  "user_description": "通勤路上，只能偶尔看屏幕，想听科技内容",
  "fallback_scene_id": "scene_commute",
  "mode": "shadow",
  "explicit_request": {
    "summary": "优先科技",
    "topics": ["科技"]
  }
}
```

`scene_id` 和 `user_description` 二选一。`mode` 默认为 `shadow`。画像可以使用
已授权并通过 Schema 校验的 `profile_evidence_batch`，旧调用方也可继续传
`profile_evidence_summaries`；内容复审使用 `content_evidence_by_video`。
这些字段都不接受 Cookie、Token、未经白名单提取的原始历史或原始媒体。

成功结果中的 `next_action` 是 Hermes 唯一需要理解的控制协议：

```json
{
  "action_id": "act_...",
  "role": "scene_compiler",
  "request": {},
  "expires_at": "..."
}
```

Hermes 按 `request.instructions` 和 `request.output_schema` 生成输出，再提交：

```json
{
  "run_id": "run_...",
  "action_id": "act_...",
  "role": "scene_compiler",
  "output": {}
}
```

生产门面校验输出后自动推进所有确定性节点，直到返回下一个 `next_action` 或终态。相同 `action_id` 与相同输出重复提交返回 `duplicate:true`；相同 ID 的不同输出返回 `ACTION_REPLAY_CONFLICT`。

## 六节点真实 adapter

`src/production-runtime/adapters.mjs` 直接调用 TASK-012 已验收模块：

1. `scene_compiler`：自然语言与最小画像摘要生成 SceneSpec 请求；
2. `profile_curator`：精选证据生成 ProfilePatch 请求和影子预览；
3. `hard_filter`：正式池、Scene Card、画像和反馈统一执行 `realtime-hard-v2`；
4. `content_analyst`：只路由有合法公开证据的高价值低置信度内容；
5. `recall`：生成唯一联合候选快照和哈希；
6. `final_curator`：只接受当前快照内选择，漂移时重算当前快照并回退。

TASK-013 完成时的生产 adapter 版本为 `task-013-production-adapters-v1`。TASK-014 增加 BehaviorEvidenceBatch 后，当前版本为 `task-014-production-adapters-v2`，仍不引用 TASK-012 controlled fixture adapter。

## 投递和反馈

终选完成后，生产门面创建本机私有请求账本并记录终选。展示和反馈必须分开：

```json
{"run_id":"run_...","event_id":"event_show_001","action":"shown"}
{"run_id":"run_...","event_id":"event_play_001","action":"played"}
{"run_id":"run_...","event_id":"event_like_001","action":"like"}
```

支持 `shown`、`opened`、`played`、`like`、`skip`、`dislike`、`not_fit_scene` 和 `later`，同时接受“展示、打开、播放、喜欢、换一个、不喜欢、场景不适配”等别名。`shown` 固定 `accepted:false`；只有后续明确行为形成接受或偏好事件。`event_id` 幂等，相同 ID 的冲突内容被拒绝。

## 状态、恢复与清理

默认状态目录为项目根目录的 `.runtime/production/`，已加入 Git 忽略：

- 目录权限 `0700`，运行文件和闸门文件权限 `0600`；
- 每次写入包含 SHA-256 校验和，使用临时文件和原子替换；
- 写新状态前保存 `.previous.json`，当前文件损坏时读取上一已提交快照；
- 每个运行记录输入版本、节点状态、候选哈希、稳定错误码、耗时、降级和补丁预览；
- 不保存 Cookie、Token、密码或隐藏推理；画像中的聚合计数不是原始观看记录；
- 锁文件避免两个进程同时推进同一运行，十分钟以上的崩溃遗留锁可自动清理；
- 终态运行默认保留 30 天。`cleanup preview` 先列出范围，只有确认词 `DELETE_EXPIRED_RUNS` 才执行。

## 正式写入闸门

正式画像和内容写入默认关闭。即使运行使用 `mode:"formal"`，在闸门未同时满足以下条件时，`profile commit` 和 `content commit` 仍返回 `FORMAL_WRITE_GATE_CLOSED`：

- 通用 `evidence_readiness_id`；
- 独立 `product_approval_id`；
- 有效的批准和到期时间；
- 对应的画像或内容写入 scope；
- 显式确认词 `I_APPROVE_FORMAL_WRITES`。

闸门协议不再包含已取消任务的编号。旧调用方传入 `task011RealBaselineReady` 时，画像采用评价函数仍兼容读取，但输出统一使用 `deployment_readiness_ready` 并标记兼容输入。TASK-013 没有开启本机正式闸门；TASK-014 完成真实证据验收和产品批准后才能配置。

画像提交前保存私有快照，要求基础画像版本完全一致；提交和撤销都幂等，画像已有后续变化时拒绝旧撤销。内容提交要求正式内容池与运行开始时完全一致，写入前保存私有快照；候选漂移或池变化时拒绝覆盖。

## 版本闸门

`config/production-runtime-version.json` 冻结：

- Node.js 最低主版本 20，实测 22.22.3；
- Hermes 实测 0.19.0；
- 运行时、adapter、契约 Schema、四角色提示词和 `realtime-hard-v2` 版本。

`recommend start` 会阻止 Node、运行时、adapter 或资格策略版本不匹配。
`doctor` 额外报告工作树、真实候选供给、旧 Hermes Skill 和 cron 冲突。

## 当前部署边界

- 默认 Hermes profile 的旧 `bilibili-personal-recommender` Skill 仍会被
  `doctor` 标记为冲突，交由 TASK-015 备份、隔离和替换。
- 当前真实池只有通勤场景有严格候选，其他三个场景仍需补齐供给。
- Path A 仅作为内部故障回退保留至 2026-10-23；Path B 六节点始终使用
  `realtime-hard-v2`。
