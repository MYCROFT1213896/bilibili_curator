# Hermes 接入 TASK-008 挽具 CLI

本文档供产品负责人和 Hermes 配置负责人使用。仓库已经交付确定性工具；它不调用任何 LLM，也不会修改外部 Hermes Skill。真实 Hermes 只需要把下列命令封装成 4 个业务动作。

## 1. 固定入口

在仓库工作树根目录执行：

```bash
node tools/harness-cli.mjs <command>
```

必须直接调用 Node 入口，不要用会额外打印运行横幅的包管理器包装。CLI 的 stdout 始终只有一行 JSON；诊断信息只写 stderr。记录命令失败时返回非零退出码。

正式账本默认写入 `data/shadow-comparison/formal/`，文件权限为 0600，且已被 Git 忽略。测试或试接入时必须设置独立目录：

```bash
export BILIBILI_CURATOR_HARNESS_DIR=/absolute/path/to/test-harness
export BILIBILI_CURATOR_STATE_DIR=/absolute/path/to/test-state
```

测试目录的结果不能复制进正式目录。

## 2. Hermes 的四个动作

### 2.1 prepare

```bash
node tools/harness-cli.mjs prepare \
  --profile profile_tech_analyst \
  --scene scene_commute \
  --mode technical-shadow
```

实验模式：

- `technical-shadow`：阶段 B1。Hermes 正常做 B 终选并回写，但用户只看到 Path A；不计入质量裁决。
- `blind-choice`：阶段 B2。A/B 不同时返回匿名甲乙；相同时返回一条普通推荐。
- `production`：非实验单推荐模式，当前不用于裁决。

Hermes 从输出读取：

- `request_id`：后续三个记录动作都必须原样带回；
- `profile_summary`：200～400 字，只作为完整画像的语义投影；
- `path_b.top_10`：Hermes 只能从这里终选；
- `path_a.baseline_top_1`：只用于降级，不能塞回 B 候选；
- `warnings`、`degraded`：决定是否提醒用户或直接降级。

Hermes 可结合当前对话中的临时要求、`profile_summary` 和候选公开信息选择一个 B 候选。不要向用户泄露路径名、排名、分数或内部比较。

### 2.2 record-selection

Hermes 选好 B 候选后，把 JSON 写入 stdin：

```json
{
  "request_id": "req_550e8400-e29b-41d4-a716-446655440000",
  "event_id": "evt_selection_550e8400-e29b-41d4-a716-446655440000",
  "video_id": "BV...",
  "reason": "一句只针对当前场景的推荐理由",
  "latency_ms": 3200
}
```

```bash
node tools/harness-cli.mjs record-selection
```

`event_id` 由 Hermes 为这一次业务动作生成；重试必须复用同一个 ID，新的动作必须换新 ID。`reason` 必须为 1～280 个字符，`latency_ms` 必须是非负数字。三个记录命令都不得传 `occurred_at`，事件时间由工具内部生成。

成功输出中的 `presentation` 是唯一允许展示的结构：

- `hidden-shadow`：展示 `presentation.display`（Path A）；B 选择保持隐藏。
- `single`：展示 `presentation.display`。
- `blind-choice`：逐字使用固定中性模板，并只展示 `presentation.options` 的甲、乙。不得补充排序、分数、路径或推荐理由。

超时、空输出或解析失败也必须回写，用 `failure_type` 标记为 `timeout` 或 `invalid_output`。候选外 ID、缺失理由或其他非法选择会以退出码 2 拒绝，stdout JSON 中的 `fallback` 即 Path A Top-1。所有这些失败都会进入可靠性统计分母。

退出码 2 不是回退已经完成。Hermes 必须实际展示 `fallback`，并用同一个 `request_id`、新的 `event_id` 再调用一次 `record-delivery`：

```json
{
  "request_id": "req_550e8400-e29b-41d4-a716-446655440000",
  "event_id": "evt_fallback_delivery_550e8400-e29b-41d4-a716-446655440000",
  "video_id": "fallback.video_id"
}
```

只有这条 delivery 成功写成 `shown`，报告才把本次故障计为“回退成功”。

### 2.3 record-delivery

只有真正展示且最终选定的视频才能进入 delivery。

普通单推荐：

```json
{
  "request_id": "req_550e8400-e29b-41d4-a716-446655440000",
  "event_id": "evt_delivery_550e8400-e29b-41d4-a716-446655440000",
  "video_id": "BV..."
}
```

匿名双选：

```json
{
  "request_id": "req_550e8400-e29b-41d4-a716-446655440000",
  "event_id": "evt_delivery_550e8400-e29b-41d4-a716-446655440000",
  "blind_choice": "甲"
}
```

用户回答“都不想看”时传 `"blind_choice": "neither"`。此时不写任何视频的推荐次数或画像状态。

```bash
node tools/harness-cli.mjs record-delivery
```

delivery 只表示 `shown`，输出中的 `accepted` 固定为 `false`。隐藏的另一个候选不会更新 recommendation count、played、skip 或画像。

### 2.4 record-feedback

后续明确行为通过 stdin 回写：

```json
{
  "request_id": "req_550e8400-e29b-41d4-a716-446655440000",
  "event_id": "evt_feedback_550e8400-e29b-41d4-a716-446655440000",
  "action": "opened"
}
```

```bash
node tools/harness-cli.mjs record-feedback
```

动作语义：

| action | accepted | 是否进入偏好状态机 |
|---|---:|---:|
| `opened`、`played`、`confirmed` | 是 | 只有 `played` 更新播放状态 |
| `like`、`dislike`、`skip`、`not_fit_scene`、`later` | 否 | 是 |
| `unknown` | 否 | 否；只能在展示满 24 小时且没有明确接受行为后记录 |

`accepted` 不等于 `like`。用户沉默、会话结束或没有“换一个”不能立即推断 accepted。

## 3. 阶段 B 的执行顺序

### B1 技术影子

1. 使用隔离测试目录完成一次全链路冒烟，不计样本。
2. 切换正式目录，运行 5 次 `technical-shadow`。
3. 四个场景各至少一次。
4. 验证候选读取、合法终选回写、延迟、候选外拦截和 Path A 回退。
5. 这 5 次只计可靠性，不计推荐质量。

### B2 匿名双选

1. 使用 `blind-choice` 累计至少 20 次真实推荐，每场景至少 5 次。
2. A/B 相同时展示单推荐；不同时展示匿名甲乙。
3. 至少收集 10 次有效分歧；不足时最多继续至 40 轮或 4 周。
4. 到 20 轮时若分歧率低于 30%，工具会自动暂停并拒绝新的 blind-choice `prepare`。只有产品负责人明确决定继续后，才可在后续每次 prepare 加 `--continue-paused true`。
5. `neither` 单列为共同失败，不计 A/B 胜率。

随时生成汇总报告：

```bash
node tools/harness-cli.mjs report
```

报告是去标识汇总，不包含 request_id、标题或画像摘要。报告只有在以下证据同时满足时才会给出保留/退役建议：5 次技术影子且覆盖四个场景、至少 20 次匿名推荐且每场景至少 5 次、至少 10 次有效分歧与足够的明确 A/B 选择、故障注入存在、全部可靠性门槛通过。否则统一返回“证据不足”。

ChatGPT 负责代码、统计规则和报告复核；Hermes 负责真实会话中的终选、展示和实机记录；产品负责人做最终裁决。Claude 仅在产品负责人需要第二意见时参与。

## 4. 清理

最终裁决后仍保留原始账本 30 天。保留期结束后执行：

```bash
node tools/harness-cli.mjs cleanup --decision-at 2026-09-01T10:00:00+08:00
```

cleanup 会先刷新去标识汇总报告，再删除裁决日前的请求快照和事件；不足 30 天会拒绝执行。Path A 代码的 3 个月可选回退期与原始日志 30 天保留期是两件不同的事。

## 5. 禁止事项

- 不在仓库内调用 OpenAI、DeepSeek 或其他 LLM 来模拟 Hermes。
- 不把 Path A Top-1 强制注入 Path B Top-10。
- 真实阶段 B 启动后，不修改已重新冻结的 Path A 权重、资格规则或排序行为。
- 不把完整画像、请求快照、甲乙映射或内部评分写入 Hermes 长期 memory。
- 不把测试数据计入正式实验，不在裁决前删除 Path A、profile visualizer、scheduler 或 weekly refresh。
