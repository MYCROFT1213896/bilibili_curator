# 真实数据授权与画像证据规格

> **迁移证据，旧实现已由 022-F 删除。** 授权、白名单提取、事实守恒和删除边界已进入新宿主；
> 下文旧 CLI、Phase E 编排、过滤账本和六维画像命令不可执行。

**状态**：TASK-014 历史验收记录；本文只描述切换前旧链路和可复用证据。

## 目标与边界

当前画像链路遵循：

```text
用户明确授权的本机来源
→ 本地白名单提取、校验、去重和最小化保存
→ BehaviorEvidenceBatch
→ Hermes 并发逐条保守过滤
→ 私有、可续跑的 FilterLedger
→ 保留事实的单次画像
→ InitialProfileInsight 影子预览
```

原始导出文件不复制到 `.runtime`，Hermes 不直接读取未经清洗的完整历史。
规则只处理授权、结构、时区、值域、引用和持久化安全；兴趣、噪声和不确定性
的语义判断由 Hermes 完成。

## 授权

模板：`config/data-authorization.template.json`。

允许的来源：

- `watch_history`
- `favorites`
- `follows`
- `likes`
- `project_feedback`

允许交给 Hermes 的最小字段包括：匿名证据 ID、公开内容 ID、标题、UP 主、
分区、观看时间、时长、观看秒数、完成比例、重复次数、项目内显式反馈、
最小统计和公开关注关系。Cookie、Token、UID、私信、原始链接和敏感属性均
不在白名单内。

授权必须绑定画像、来源、字段、目的、开始/到期时间、保留期和公开视频证据
权限。扩大字段或新增来源必须重新授权。当前真实授权回执位于被 Git 忽略的
`.runtime/production/data-authorization.json`，权限为 `0600`。

```bash
# 校验和配置
npm run data-readiness -- authorization validate --input-file <授权 JSON>
npm run data-readiness -- authorization configure \
  --input-file <授权 JSON> \
  --confirm AUTHORIZE_CURATOR_DATA_USE

# 查看或撤销
npm run data-readiness -- authorization status
npm run data-readiness -- authorization revoke \
  --confirm REVOKE_CURATOR_DATA_USE
```

撤销后立即停止生成新证据。已有证据遵守授权中的保留期，也可先预览后以
`DELETE_CURATOR_PROFILE_EVIDENCE` 删除指定画像数据。

## BehaviorEvidenceBatch

本地代码负责：

- 读取已授权的观看历史和关注列表 JSON；
- 去重并提取白名单字段；
- 从 Unix 秒生成 UTC `watched_at`，并按声明时区生成 `watched_date`；
- 保留未知观看进度，不把未知改造成零；
- 生成事件数、内容数、观看时长、分区、创作者和每日事件计数；
- 校验批次、画像 ID、时区和引用一致性。

`watched_at` 的 `.000Z` 只表示 Unix 秒被格式化为 ISO，不代表掌握毫秒精度。
旧批次可只有 `watched_date`，但不得补造具体时刻。代码不生成峰值标签、
稳定分数、偏好权重或负面偏好。

```bash
# 从单个输入文件准备
npm run data-readiness -- evidence prepare --input-file <输入 JSON>

# 或只读本机来源文件
npm run data-readiness -- evidence prepare \
  --watch-history-file <观看历史 JSON> \
  --follows-file <关注列表 JSON> \
  --profile-id <profile_id>

# 检查和删除
npm run data-readiness -- evidence list
npm run data-readiness -- evidence inspect --batch-id <batch_id>
npm run data-readiness -- evidence delete-preview --profile-id <profile_id>
```

## Phase E 过滤

Stage 0 按观看时间升序切片，默认目标 200 条、硬上限 240 条，并优先使用
至少 30 分钟的会话间隔。每行使用短 `row_key` 对齐，边界上下文只帮助判断，
不形成额外决策。

Stage 1 由 Hermes 逐条返回：

| 动作 | 含义 | 下游用途 |
|---|---|---|
| `keep_core` | 明确有分析价值 | 可支撑全部画像判断 |
| `keep_uncertain` | 字段不足或证据冲突 | 保留，不能单独支撑稳定兴趣 |
| `keep_transient` | 疑似短期关注 | 保留，只作近期或不确定上下文 |
| `discard_high_confidence` | 可观察字段直接支持低参与 | 不进入画像语义 |

过滤不等于“用户不喜欢”。现有数据没有播放来源、搜索日志、前后台状态或
助眠场景，因此不得把动作解释成自动播放、搜索、后台播放、助眠或厌恶。

多个切片默认最多 3 路并发，允许 `1–4`。每个成功切片仍经单一提交队列
原子写入账本；失败后保留已完成切片，重跑只补未完成部分。模型、provider、
输入哈希、提示版本和切片策略必须完全一致才能续跑。

```bash
npm run profile-preview -- filter \
  --batch-id <batch_id> \
  --model <model> \
  --provider <provider> \
  --concurrency 3 \
  --resume true \
  --confirm SEND_CURATOR_EVIDENCE_TO_HERMES

npm run profile-preview -- filter-inspect --batch-id <batch_id>
```

账本位于 `.runtime/production/filter-ledgers/`，目录/文件权限为 `0700/0600`。
它保存绑定信息、逐条动作、计数、调用耗时和校验摘要，不保存标题、UP 主、
完整提示或隐藏推理。

## 过滤后单次画像

只有完整账本可进入 Stage 2：

```bash
npm run profile-preview -- run-filtered \
  --batch-id <batch_id> \
  --model <model> \
  --provider <provider> \
  --confirm SEND_CURATOR_EVIDENCE_TO_HERMES
```

输入包含三种严格隔离的统计：

- `source_population_summary`：只证明原始覆盖和时间边界，不支撑兴趣；
- `population_summary`：`keep_core + keep_uncertain + keep_transient`；
- `core_population_summary`：只包含 `keep_core`，稳定结论应优先依赖它。

Hermes 输出六维 `InitialProfileInsight` 草案；本地代码校验 Schema、值域、
结构化引用、时区和已知创作者/场景，再保存为 `ready` 影子预览。失败时继续
使用上一份有效画像，不能自动切换到另一条画像算法。已淘汰的单次全量实验和
MapReduce 实验已移出生产入口，退役说明见
[`archive/code/task-014-map-reduce/`](../../archive/code/task-014-map-reduce/README.md)。

```bash
npm run profile-preview -- inspect \
  --profile-id <profile_id> \
  --batch-id <batch_id>

npm run profile-preview -- delete-preview --profile-id <profile_id>
npm run profile-preview -- delete \
  --profile-id <profile_id> \
  --confirm DELETE_CURATOR_PROFILE_PREVIEWS
```

## 初始化、设置与生产连接

合法 `ready` 预览默认可供推荐上下文使用，但正式写入仍要求部署闸门、旧版本
快照和撤销能力。画像设置页只监听 `127.0.0.1`：

```bash
npm run profile-settings -- --profile-id <profile_id>
```

生产 `recommend start` 可接收合法 `profile_evidence_batch`。生产 adapter
只挂载已校验的画像摘要；终选优先读取用户手动自然语言偏好和 Hermes 的
`overall_summary`。详细过滤契约见
[`profile-pipeline-v2.md`](profile-pipeline-v2.md)，生产门面见
[`production-runtime.md`](production-runtime.md)。

## 失败与删除

- 授权无效：不读取来源、不生成证据；
- 过滤调用或契约失败：保存已完成切片，不生成新画像；
- 账本损坏或绑定漂移：拒绝续跑或进入 Stage 2；
- Stage 2 失败：保留上一份有效画像；
- 正式写入闸门关闭：只生成影子预览；
- 删除证据：按确认词执行，并级联清理同画像的过滤账本。
