# 宿主工具门面目标规格

> **状态：022-A 门面骨架已实现。** 当前支持 `doctor run` 与 settings 四个动作；
> behavior/profile/scene/content/recommend/queue/maintenance 仍按 022-B～E 分阶段实现。

## 通用协议

```bash
node tools/curator-host-cli.mjs <domain> <action> [--input-file <path>]
```

- stdout 只输出一个 JSON 对象；大输入使用 stdin 或 `--input-file`；
- 错误包含稳定 `code`、可操作 `message` 和去标识化 `details`；
- 不输出密钥、私有记录、绝对路径、完整提示或堆栈；
- 写动作要求幂等键和预期基础版本；采用 Schema 校验、锁、临时文件、原子替换与 previous 快照；
- 工具启动先校验宿主状态 `VERSION`，不兼容时返回 `HOST_STATE_VERSION_INCOMPATIBLE`。

## 域与动作

| 域 | 动作 | 责任 |
|---|---|---|
| doctor | run | 去标识化检查版本、权限、状态和 Skill 边界 |
| behavior | import / inspect | 导入已授权增量行为、维护游标 |
| profile | prepare / resolve / inspect / rollback / delete-preview / delete | 维护 minimal 画像 |
| scene | prepare / resolve / list / publish | 临时场景编译和预设版本管理 |
| content | refresh / inspect | 公开内容 staging、校验和发布 |
| settings | inspect / update / delete-preview / delete | 显式硬设置与全局屏蔽创作者 |
| recommend | prepare / resolve | 硬过滤、候选视图和安全终选 |
| queue | prepare / resolve / publish / claim / inspect | 每日队列生成、切换和领取 |
| maintenance | daily | 幂等编排授权导入、内容刷新和队列生成 |

## 推荐准备契约

本地读取 active 画像、Scene Card、内容池、反馈、设置和当前要求。设置账本转换为：

```json
{
  "profile_id": "opaque-profile-id",
  "blocked_creators": ["explicit creator name"]
}
```

这只是 `HardEligibilityContext` 示例；不得从自然语言画像补充 `blocked_creators`。

对全部可用内容使用干净资格模块。本地 `HostCandidateSnapshot` 保存完整合法集合，Hermes 载荷为：

```json
{
  "request_id": "opaque-request-id",
  "snapshot_hash": "sha256",
  "eligible_total": 137,
  "sent_count": 100,
  "truncated": true,
  "candidates": []
}
```

候选按内容池稳定源顺序，不按画像、topic、创作者、taste 或 recall score 预排序。合法候选不超过
100 条时全部发送；超过时取稳定前 100 条。被过滤或截断候选的 ID 和原因不发送给 Hermes。

## 推荐解析契约

- `FinalSelection` 默认 1 条、最多 3 条；每个 ID 必须属于本次候选视图；
- 请求、快照哈希、画像/场景/内容版本、证据引用、生成时间和有效期必须一致；
- 展示前重新检查可用性、最新反馈和硬设置；
- 单项失效只从 Hermes 已选结果删除；全部失效返回 `no_selection`；
- 不从未选候选补位，不在 resolve 内重做 prepare，不调用旧确定性软终选。

## 静态依赖闸门

从 CLI 和 Skill 可达的传递 import 图不得出现旧 Runtime、Profile v3、taste profile、六通道召回、
`taxonomy-hierarchy.mjs` 或 Phase C-2 实验运行层。`taxonomy.mjs` 基础词表属于合法白名单。
