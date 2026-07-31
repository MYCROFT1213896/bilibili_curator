# TASK-014 Phase E：画像生成链路 v2

> **已被 TASK-022 目标画像维护链路取代。** 本文保留已验收的隐私、事实守恒和真实测试证据；
> 旧两阶段编排、六维画像和下文 CLI 已由 022-F 删除，不是新实现依据。

**版本**：2.2
**日期**：2026-07-28
**状态**：Hermes 性能版复测与产品验收通过；TASK-014 COMPLETED
**来源**：Claude 技术外援方案，经 ChatGPT 复审、修订并实现

## 1. 结论

采用“先逐条语义去噪，再单次生成画像”的主方向，但不原样采用 Claude 方案。

保留：

- 观看事实按时间升序、会话边界优先切片；
- 第一阶段只做逐条去噪，不生成画像；
- 去噪结果形成私有、可审计、可断点续跑的决策账本；
- 第二阶段读取保留的原始事实，单次生成六维影子画像；
- 压缩创作者统计和关注关系，降低固定提示开销；
- 正式画像写入闸门保持关闭。

修订：

- 不使用位置决策串和标题前缀探针，改为逐行复制短 `row_key`，本地严格校验顺序、数量和唯一性；
- 不输出“自动播放、一次性搜索、后台播放、助眠”等无法从现有字段直接观察的原因；
- 不把不确定记录直接丢弃；区分核心、证据不足、疑似短期和高置信排除四类动作；
- 不让全量统计参与画像语义。全量统计只证明覆盖范围，画像语义只使用保留集合统计；
- 不扩展 `InitialProfileInsight` Schema，在现有 `analysis_trace.filtering` 中记录过滤来源；
- 不以“应保留多少条”作为准入阈值，质量以逐条契约、真实语义 QA 和产品实测判断；
- 已淘汰的 MapReduce 对照已归档并移出可执行入口；失败时只保留上一份有效画像。

## 2. 实际链路

```text
授权后的 BehaviorEvidenceBatch
        │
        ├─ Stage 0：本地确定性切片
        │  时间升序、会话边界优先、硬上限、边界上下文、短 row_key
        │
        ├─ Stage 1：Hermes 逐条保守去噪（默认最多 3 批并发）
        │  K/P 核心保留
        │  U/M 证据不足，保守保留
        │  R/Q 疑似短期，保留但限制用途
        │  D/C|S|L 仅在字段直接支持时高置信排除
        │
        ├─ 私有决策账本
        │  绑定批次、输入、切片策略、提示版本、模型和 provider
        │
        └─ Stage 2：Hermes 单次画像
           保留原始事实 + 保留集合统计 + 核心集合统计
           + 只含覆盖数字与时间边界的源摘要
           → 本地契约校验
           → 影子预览
```

## 3. Stage 0：确定性切片

实现入口：`buildFilterInputSlices(batch, options)`。

### 3.1 顺序和边界

- 使用 `watched_at` 升序；相同时间按 `evidence_id` 稳定排序；
- 默认目标 200 条，硬上限 240 条；
- 在目标大小附近优先选择至少 30 分钟的会话间隔；
- 找不到会话边界时，在硬上限处切断；
- 每个切片携带前后各最多 2 条只读边界上下文；
- 跨本地午夜但仍处在同一短会话时，不因日期变化强制切断。

该排序只用于过滤输入，不改写原始证据包。

### 3.2 逐行字段

每行包含原始白名单事实和以下确定性注解：

- `row_key`：由 `batch_id + evidence_id` 派生的短对齐键；
- `source_index`：原证据包位置，只用于本地审计；
- `creator_total_events`、`creator_active_days`；
- `title_total_events`；
- `seconds_since_previous`；
- 原始切片仍保留上一条的观看秒数和完成比例，供本地 `D/C` 确定性校验；提示表不重复发送这两列，Hermes 直接读取上一行或边界上下文；
- 重复观看和项目反馈改为稀疏注解，仅在实际存在时发送；
- 精确时间压缩为 `YYYYMMDDThhmmZ`，日期压缩为 `YYYYMMDD`，不丢失年份或 UTC 标记。

`row_key` 只在请求和响应对齐中使用，不进入正式画像。

## 4. Stage 1：保守语义去噪

提示版本：`task-014-phase-e-evidence-filter-v2`。

### 4.1 并发执行

- 默认 `--concurrency 3`，允许范围 `1–4`；该参数只影响执行调度，不改变账本请求哈希；
- 多个待处理切片可同时调用 Hermes，但账本更新仍通过单一提交队列逐批原子落盘；
- 任一批失败时等待已启动批次结束，成功批次照常保存，再返回失败；重跑只处理未完成批次；
- 并发模式只按各调用 `usage-file` 返回的 session ID 精确清理会话，不使用可能混淆并发调用的工作区差分猜测；
- `--concurrency 1` 是限流或 provider 不支持并发时的安全回退。

### 4.2 动作与原因码

| 输出 | 账本动作 | 含义 | 下游用途 |
|---|---|---|---|
| `K/P` | `keep_core` | 有明确分析价值 | 可参与全部画像判断 |
| `U/M` | `keep_uncertain` | 字段不足、语义不明或证据冲突 | 保留；不能单独支撑 stable |
| `R/Q` | `keep_transient` | 疑似短期任务或临时关注 | 保留；只能作为近期或不确定上下文 |
| `D/C` | `discard_high_confidence` | 当前与上一条均低参与，且处于同一短会话 | 不进入画像语义 |
| `D/S` | `discard_high_confidence` | 观看不超过 30 秒或完成度不超过 3% | 不进入画像语义 |
| `D/L` | `discard_high_confidence` | 视频至少 1 小时且完成度不超过 15% | 不进入画像语义 |

数字只用于验证 `D` 是否有直接可观察支持，不计算偏好分数，也不会自动把符合条件的记录判为 `D`。最终是否排除仍由 Hermes 逐条判断；字段不足或有冲突时必须 `U/M`。

现有输入没有播放来源、搜索日志、前后台状态或助眠场景，因此过滤结果不得声称：

- 自动播放；
- 搜索进入；
- 后台播放；
- 助眠；
- 用户厌恶。

### 4.3 输出契约

```json
{
  "slice_id": "slice_...",
  "decisions": [
    ["r_...", "K", "P"],
    ["r_...", "U", "M"]
  ],
  "limitations": []
}
```

本地校验：

1. `slice_id` 必须匹配请求；
2. 每行必须返回且只返回一次；
3. `row_key` 的值和顺序必须逐字匹配；
4. 动作与原因组合必须合法；
5. `D` 必须满足对应的可观察字段条件；
6. 不允许额外字段；
7. 最多重试 2 次，仍不合法则停止，不生成新画像。

## 5. 决策账本

目录：`.runtime/production/filter-ledgers/`。目录权限 `0700`，文件权限 `0600`，不进入 Git。

账本包含：

- `profile_id`、`batch_id`、授权回执 ID；
- 过滤提示版本和切片策略版本；
- 目标大小、硬上限和会话间隔；
- 明确的模型和 provider；
- 完整过滤输入哈希、请求哈希；
- 已完成切片、逐条 `evidence_id` 决策；
- 仅由可观察字段构成的支持摘要；
- 每批提示长度、尝试次数和耗时；
- 四类动作计数；
- `writes_formal_profile:false`。

账本不保存标题、UP 主、完整提示、自由文本判断理由或隐藏推理。

### 5.1 断点续跑

- 相同批次、输入、策略、提示、模型和 provider 才能命中同一账本；
- 每完成一个切片即原子落盘；
- 使用带 30 秒心跳的运行锁避免两个进程同时续跑；失去心跳超过 2 分钟才按陈旧锁清理；
- 写入使用 `updated_at` 乐观并发检查；
- 任一绑定项变化都会产生新的请求哈希，不能混用旧结果；
- 完整账本再次执行时直接返回，不重复调用 Hermes。

## 6. Stage 2：过滤后单次画像

提示版本：`task-014-phase-e-initial-profile-insight-v10`。
分析模式：`filtered-population-single-pass-v1`。

### 6.1 三种统计口径

| 口径 | 内容 | 能否支撑画像语义 |
|---|---|---|
| `source_population_summary` | 原始全量的数量、观看总时长和时间边界 | 否，只证明覆盖 |
| `population_summary` | `K + U + R` 保留集合的完整统计 | 是 |
| `core_population_summary` | 仅 `K` 的统计 | 是，stable 应优先依赖此口径 |

这样既能诚实声明“源批次覆盖了多少条”，又不会让已排除创作者、标题或分类通过全量聚合重新进入画像。

### 6.2 提示压缩

- 保留集合中的原始证据全部进入单次画像请求；
- 画像统计只展开至少出现 2 次的创作者，未展开数量单独记录；
- 关注关系只展开在保留集合中有观看事实的创作者，其余只保留名字数组；
- 分区统计保留；
- 源摘要不包含创作者名、标题或分区明细；
- 每条保留事实携带紧凑的 `filter_code`（`K/U/R`），但不得被扩写成未观测因果。
- 重复观看和项目反馈使用按证据下标对齐的稀疏注解；没有该信号时不产生逐行占位。
- 时间保留年份与 UTC 标记，只舍弃对画像稳定性判断无实质作用的秒和毫秒。

### 6.3 输出与校验

- 沿用 `InitialProfileInsight` Schema `3.0`；
- `coverage.population_event_count` 和 `population_content_count` 仍表示原始源覆盖；
- `coverage.semantic_evidence_count` 表示实际送入画像的保留事实数；
- 过滤详情写入预览现有的 `analysis_trace.filtering`；
- 创作者、分区、关注关系和证据引用只能来自保留集合；
- 被排除记录不能通过引用或统计重新成为画像结论；
- 合法结果只写影子预览，`writes_formal_profile:false`。

## 7. 失败与降级

- 过滤任一切片失败：保留已完成的部分账本，允许安全续跑；不生成新画像；
- 账本损坏、绑定不一致或不完整：拒绝 Stage 2；
- Stage 2 超时、非 JSON 或契约失败：不覆盖上一份有效画像；
- Hermes 会话按本次可验证 session ID 清理；
- 正式画像写入闸门始终关闭；
- 不存在自动切换到其他画像算法的回退；过滤或生成失败时保留上一份有效画像。

## 8. 隐私、保留与删除

- 账本属于行为证据的派生数据，采用与证据包一致的 30 天边界；
- `evidence delete-preview` 同时列出相关过滤账本；
- `evidence delete --confirm DELETE_CURATOR_PROFILE_EVIDENCE` 级联删除相关账本；
- 也可单独使用 `DELETE_CURATOR_PROFILE_FILTER_LEDGERS` 删除过滤账本；
- 原始来源文件仍不复制进项目；
- 不保存 Cookie、Token、UID、原始链接或无关账号数据。

## 9. CLI

```bash
# 1. 逐批过滤；模型和 provider 必须明确，以保证续跑绑定
npm run profile-preview -- filter \
  --batch-id <batch_id> \
  --model <model> \
  --provider <provider> \
  --concurrency 3 \
  --resume true \
  --confirm SEND_CURATOR_EVIDENCE_TO_HERMES

# 2. 查看完整账本摘要；不发送数据给 Hermes
npm run profile-preview -- filter-inspect \
  --batch-id <batch_id>

# 3. 使用最新完整账本生成过滤后影子画像
npm run profile-preview -- run-filtered \
  --batch-id <batch_id> \
  --model <model> \
  --provider <provider> \
  --confirm SEND_CURATOR_EVIDENCE_TO_HERMES

# 4. 单独删除某画像的过滤账本
npm run profile-preview -- delete-filter-ledgers \
  --profile-id <profile_id> \
  --confirm DELETE_CURATOR_PROFILE_FILTER_LEDGERS
```

## 10. 验收

本地自动化必须证明：

- 时间升序、会话边界、硬上限和边界上下文；
- `row_key` 错位、重复或缺失会被拒绝；
- 无字段支持的 `D` 会被拒绝；
- 账本绑定输入、模型、provider、提示和切片策略；
- 部分账本可续跑，并发旧写会冲突；
- 3 路调用在隔离 Hermes 中真实重叠执行，账本提交仍保持完整；
- 紧凑时间保留年份/UTC，重复观看和项目反馈通过稀疏注解保留；
- 账本权限和级联删除正确；
- `U/R` 保留，只有合法 `D` 被移出画像；
- 双口径统计不会把排除内容绕回画像；
- 输出仍是影子预览，不写正式画像；
- TASK-014 专项和全仓回归通过。

首轮 Hermes 实测已经验证：

1. 1,278 条授权事实的 7 个过滤切片全部一次通过；
2. 决策账本完整，`run-filtered` 一次生成合法影子画像；
3. 产品负责人确认画像基本准确、未见噪声污染。

性能版 Hermes 复测验收项：

1. 默认 3 路并发是否被真实 provider 稳定接受；
2. 总耗时相对首轮约 24 分 50 秒是否明显下降；
3. v2/v10 压缩结果与首轮已认可画像在关键语义上保持一致；
4. 失败或限流时可否用相同命令续跑，必要时以 `--concurrency 1` 回退。

Hermes 已完成性能版复测，产品负责人于 2026-07-28 验收 TASK-014。正式画像写入仍需独立批准；本规格验收不自动打开正式写入闸门。
