# 宿主工具门面目标规格

> **状态：022-D 门面已实现。** 当前支持 doctor、behavior、profile、scene、content、settings、
> recommend 与 queue；maintenance 留待 022-E。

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

## 022-B 画像与场景契约

### 行为导入

`behavior import` 只接受 stdin/输入文件中的白名单字段，并要求：

- `authorization.granted=true`、`purpose=profile_maintenance`、
  `retention=host_private_state` 和受支持的 `source_kind`；
- `profile_id`、`source_id`、`base_version`、`idempotency_key`；
- `cursor.before` 必须等于该来源已保存游标，成功后原子切换到 `cursor.next`；
- 观看、关注、显式偏好、项目反馈和用户修正分别最小化保存；凭据键或凭据样式内容直接拒绝；
- 同一幂等键重放返回原结果；同一批次换幂等键重传也不产生重复事实。

真实来源读取不属于 022-B 的默认授权；当前只用合成 fixture 验证导入契约。

### 画像维护

`profile prepare` 读取行为事实仓和 active 画像，生成绑定请求、事实摘要、30 分钟有效期以及
`host-profile-proposal.v1` Schema。提案模式为 `initial/update/no_change/correction`：

- 没有新证据时只接受 `no_change`，且不得携带新画像；
- 其余模式只能携带 `minimal-profile.v1`；
- `manual_corrections` 必须与授权事实逐字一致；
- resolve 绑定请求、画像基础版本、行为版本和 facts digest 后才发布不可变版本与 active；
- rollback 复制历史合法快照并发布为新版本，不倒转版本号；
- delete-preview 统计 active、历史版本和关联短期快照，delete 精确清理这些状态。

### 场景生命周期

`scene prepare` 即使没有任何 preset 也能创建临时 SceneSpec 请求，只发送用户原话、最多 800 字
画像摘要、active preset 模板和合法词表。`scene resolve` 第一次非法返回错误供 Hermes 修正，
第二次仍非法时只使用请求显式绑定的合法 fallback，否则要求用户澄清。

合法临时卡只写 `selections/<request-id>/scene.json` 并随 30 分钟请求过期。只有用户明确提交
`SAVE_PRESET_SCENE`、名称、`base_version` 和仍合法的来源请求时，`scene publish` 才创建或更新
版本化 preset；修改已有 preset 的名称/active 状态也必须匹配基础版本。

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

## 022-C 内容刷新契约

`content refresh` 从 stdin 或输入文件接收受控采集器已经标准化的公开 VideoItem 列表，以及
`base_version`、`idempotency_key`、`pool_id`、`source_kind` 和生成时间。第一版支持
`public_bilibili_api` 与测试专用 `synthetic_fixture`；它不接收 Cookie、Token、UID 或浏览器状态。

刷新先写 `content/staging/latest.json` 的去标识化校验结果。Schema、基础 taxonomy 枚举或重复
视频 ID 校验失败时保留旧 active；通过后写不可变版本并原子切换 `content/active.json`。active
只保存合法且标记为 available 的公开内容，维持输入源顺序。公开 API 的采集器仍是可替换上游，
不会把旧画像规划、Scene 软排序或旧 recommender 接入宿主活动路径。

## 推荐解析契约

- `FinalSelection` 默认 1 条、最多 3 条；每个 ID 必须属于本次候选视图；
- 请求、快照哈希、画像/场景/内容版本、证据引用、生成时间和有效期必须一致；
- 展示前重新检查可用性、最新反馈和硬设置；
- 单项失效只从 Hermes 已选结果删除；全部失效返回 `no_selection`；
- 不从未选候选补位，不在 resolve 内重做 prepare，不调用旧确定性软终选。
- resolve 成功投递后以确定性事件 ID 幂等记录 `shown`；工具重放不重复记账。

## 022-D 每日队列契约

- `queue prepare` 只接受 active preset，默认深度 5、可配置 3～10；临时 Scene Card 不参与枚举；
- 合法候选为空时本地直接生成 empty 草稿，不请求 Hermes；其余情况只向 Hermes 发送与实时终选
  相同边界内的画像、当前场景和过滤后公开候选；
- `queue resolve` 严格绑定 QueueSelection 的请求、快照、版本、证据、顺序与时效；非法输出最多
  修正一次，第二次仍失败即停止；
- `queue publish` 必须精确覆盖全部 active preset，先写不可变 generation，再切 active pointer；
  任一步失败保留旧 active，幂等重放可恢复已落盘但尚未切 pointer 的 generation；
- `queue claim` 每次最多一条，按当前画像/场景版本、当前内容池成员、反馈、设置、硬资格和 B站
  可用性逐项复核；旧 generation 只可复用当前池仍存在且合法的条目，失效项只写本 generation 的
  tombstone，成功后才写 `shown` 与 claim journal；
- empty 稳定返回 `no_selection`；队列耗尽、过期或版本漂移要求实时终选；明确临时要求始终绕过旧队列。

## 静态依赖闸门

从 CLI 和 Skill 可达的传递 import 图不得出现旧 Runtime、Profile v3、taste profile、六通道召回、
`taxonomy-hierarchy.mjs` 或 Phase C-2 实验运行层。`taxonomy.mjs` 基础词表属于合法白名单。
