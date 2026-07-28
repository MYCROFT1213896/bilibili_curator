# Hermes 接入 TASK-008 挽具 CLI（含 TASK-012 阶段 1～6）

本文档供产品负责人和 Hermes 配置负责人使用。仓库已经交付确定性工具；它不调用任何 LLM，也不会修改外部 Hermes Skill。TASK-008 的正式推荐挽具仍只有下列 4 个业务动作；TASK-012 后续章节是独立的迁移验收记录，不代表已接入正式推荐链路。

> 2026-07-25 后续说明：最终生产部署改由 TASK-013～016 推进。TASK-013 提供统一生产门面，TASK-014 接入真实画像与内容证据，TASK-015 交付并安装 vNext Skill，TASK-016 完成正式 Hermes 灰度。本文件后半部分的 TASK-012 命令仍是历史验收步骤，不能直接当作生产安装说明。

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
  --mode technical-shadow \
  --eligibility-mode realtime-hard-v2
```

资格策略：

- `realtime-hard-v2`：TASK-012 阶段 1 严格模式，也是代码默认值。实时执行场景时长、排除项、最低质量，以及无屏幕场景的可听性、画面依赖和字段置信度门槛。
- `legacy-v1`：TASK-008 兼容模式。只有产品负责人明确要求验证旧链路或严格模式尚未具备候选供给时才使用；响应会带警告，不能用其结果证明硬约束合规。

也可设置 `BILIBILI_CURATOR_ELIGIBILITY_MODE`，但同一轮调试优先显式传参数，避免误读环境状态。当前真实池在严格模式下通勤有候选，三个无屏幕固定场景可能返回空；阶段 4 复审工具虽已完成代码与自动化 QA，但尚未取得授权真实证据并接入正式池，因此该迁移状态仍然存在。

实验模式：

- `technical-shadow`：阶段 B1。Hermes 正常做 B 终选并回写，但用户只看到 Path A；不计入质量裁决。
- `blind-choice`：阶段 B2。A/B 不同时返回匿名甲乙；相同时返回一条普通推荐。
- `production`：非实验单推荐模式，当前不用于裁决。

Hermes 从输出读取：

- `request_id`：后续三个记录动作都必须原样带回；
- `profile_summary`：200～400 字，只作为完整画像的语义投影；
- `path_b.top_10`：Hermes 只能从这里终选；
- `path_a.baseline_top_1`：只用于降级，不能塞回 B 候选；
- `shared_eligible.policy_version`：本次请求实际使用的资格策略，必须与预期一致；
- `warnings`、`degraded`：决定是否提醒用户或直接降级。

Hermes 可结合当前对话中的临时要求、`profile_summary` 和候选公开信息选择一个 B 候选。不要向用户泄露路径名、排名、分数或内部比较。

当 `shared_eligible.count` 为 0 时，`path_b.top_10` 为空且 `path_a.baseline_top_1` 为 `null`。Hermes 不得伪造选择、不得从总池或旧会话候选补选，也不得自动切换 `legacy-v1`；应向用户说明当前严格场景暂无经过验证的候选，并结束该请求。是否另开一轮兼容模式必须是明确的迁移测试决定。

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
- 不修改 TASK-008 已冻结的 Path A 权重和排序行为；旧资格行为固定在 `legacy-v1`，新增硬约束只进入有版本记录的 `realtime-hard-v2`。
- 不把完整画像、请求快照、甲乙映射或内部评分写入 Hermes 长期 memory。
- 不把测试数据计入正式实验，不在裁决前删除 Path A、profile visualizer、scheduler 或 weekly refresh。

## 6. TASK-012 阶段 2 实机验收

阶段 2 只验收节点契约、校验和降级，不调用真实模型、不读取正式画像或观看历史，也不写正式账本。必须在独立工作树根目录执行：

```bash
pwd
git branch --show-current
node tools/hermes-contract-smoke.mjs
npm run test:task012-stage2
```

前两项应分别显示：

- `/Users/mac/Documents/bilibili-curator-agent-next`
- `codex/hermes-deep-architecture`

冒烟命令 stdout 只能有一个 JSON 结果，`passed` 必须为 `true`，以下七项必须全部为 `true`：

- 五类契约 Schema 均可加载；
- 非法内容补丁被拦截并保留现有标签；
- 非法画像补丁被拦截且不修改画像；
- 非法场景输出回退到固定 Scene Card；
- 候选集外终选被拦截，只能使用候选集内回退；
- 损坏共享状态被重建为最小安全状态；
- 密钥、Cookie、完整观看历史和敏感推断字段被隐私闸门拦截。

专项测试应为 `11/11` 通过。验收时额外确认：

1. 命令没有要求输入密钥、Cookie、真实 UID、真实画像或观看历史。
2. `data/`、正式反馈状态和 Hermes 正式账本没有新增或修改。
3. 错误只包含字段路径和稳定错误码，不回显被拒绝的敏感值。
4. 阶段 2 没有声称已经支持自然语言场景；该能力属于阶段 3。

2026-07-24 产品负责人已确认上述验收通过，阶段 2 已完成并进入阶段 3。

## 7. TASK-012 阶段 3 实机验收

阶段 3 验收自然语言场景编译、屏幕条件守卫、现有推荐接口适配、临时性和降级。只使用仓库中的去标识夹具和系统临时目录；不读取真实画像、观看历史或正式账本。

先在独立工作树根目录执行：

```bash
pwd
git branch --show-current
npm run smoke:task012-stage3
npm run test:task012-stage3
```

前两项必须分别为 `/Users/mac/Documents/bilibili-curator-agent-next` 和 `codex/hermes-deep-architecture`。专项测试应为 `9/9`；冒烟 stdout 只能有一行 JSON，`passed` 和以下八项必须全为 `true`：

- `minimized_input`：只发送简单描述、画像摘要、固定模板和词表；
- `valid_temporary_scene`：合法输出成为临时场景；
- `conservative_screen_reason`：未说明屏幕时保守推断并保留理由；
- `explicit_screen_guard`：明确无屏幕不能被放宽；
- `shared_filter_interface`：固定/自定义场景共用 `realtime-hard-v2`；
- `temporary_not_persisted`：临时场景不写长期画像；
- `preset_fallback`：Hermes 不可用时可使用显式固定回退；
- `clarification_fallback`：没有固定回退时请求用户补充。

然后由 Hermes 自己完成两条真实语义输出。先为去标识输入生成请求：

```bash
task012_stage3_tmp="$(mktemp -d /tmp/task012-stage3.XXXXXX)"
node tools/scene-compiler-cli.mjs prepare \
  --input-file tests/fixtures/task-012-stage3-scene-input.json \
  > "$task012_stage3_tmp/request.json"
```

Hermes 读取 `request.json` 中的 `hermes_input`、`instructions` 和 `output_schema`，只生成一个 JSON 对象并保存为 `$task012_stage3_tmp/output.json`，不得输出 Markdown 或隐藏思维过程。提交校验：

```bash
node tools/scene-compiler-cli.mjs resolve \
  --request-file "$task012_stage3_tmp/request.json" \
  --output-file "$task012_stage3_tmp/output.json"
```

结果必须同时满足：

1. `accepted:true`、`source:"hermes"`、`scene_spec.scene_type:"temporary"`；
2. 用户没有明确屏幕条件，因此 screen 只能为 `none` 或 `occasional`；
3. `assumptions` 包含 `context.screen_availability`，并引用 `user_request:req_stage3_acceptance`；
4. `persist_to_profile:false`，适配后的 `scene_card.runtime_metadata.persist_to_profile:false`；
5. 验证错误为空。

再用明确无屏幕夹具重复 prepare、Hermes 输出和 resolve：

```bash
node tools/scene-compiler-cli.mjs prepare \
  --input-file tests/fixtures/task-012-stage3-no-screen-input.json \
  > "$task012_stage3_tmp/no-screen-request.json"
```

该结果的 `scene_spec.context.screen_availability` 必须为 `none`。如果 Hermes 输出 `occasional` 或 `available`，resolve 必须拒绝并进入补充询问，不能放宽开车场景。

最后验证真实不可用分支，不需要 Hermes 生成输出：

```bash
node tools/scene-compiler-cli.mjs prepare \
  --input-file tests/fixtures/task-012-stage3-fallback-input.json \
  > "$task012_stage3_tmp/fallback-request.json"
node tools/scene-compiler-cli.mjs resolve \
  --request-file "$task012_stage3_tmp/fallback-request.json" \
  --unavailable
```

应返回 `accepted:false`、`source:"preset_fallback"`、`fallback_action:"use_preset_scene"`、`scene_card.scene_id:"scene_commute"` 和 `persist_to_profile:false`。

验收时还要对比前后的 `git status --short`：

1. 只允许原有开发改动，不得新增 `data/`、正式反馈状态或 Hermes 账本变化；
2. 不要求密钥、Cookie、真实 UID、完整画像或观看历史；
3. request/output 只在 `/tmp/task012-stage3.*` 临时目录；
4. 阶段 3 不声称已完成内容复审、画像策展、联合召回或 LangGraph。

上述检查已由 Hermes 完成，产品负责人已确认阶段 3 验收通过并批准进入阶段 4。

## 8. TASK-012 阶段 4 实机验收

阶段 4 验收真实 Hermes 是否能消费最小化内容复审请求并稳定返回 `ContentAnalysisPatch`。全部输入均为去标识受控夹具，不对应真实账号或正式视频；不需要密钥、Cookie、用户画像、观看历史或媒体抓取。

先确认工作目录、分支和自动化基线：

```bash
cd /Users/mac/Documents/bilibili-curator-agent-next
pwd
git branch --show-current
git status --short
npm run smoke:task012-stage4
npm run test:task012-stage4
```

预期：

- 目录为 `/Users/mac/Documents/bilibili-curator-agent-next`；
- 分支为 `codex/hermes-deep-architecture`；
- 冒烟八项全为 `true`，专项测试 10/10 通过；
- `git status --short` 可包含本任务原有开发改动，但验收不能修改旧主工作目录或新增正式数据。

建立临时目录并准备两个真实 Hermes 请求：

```bash
task012_stage4_tmp="$(mktemp -d /tmp/task012-stage4.XXXXXX)"

node tools/content-review-cli.mjs prepare \
  --input-file tests/fixtures/task-012-stage4-content-review-input.json \
  > "$task012_stage4_tmp/audio-request.json"

node tools/content-review-cli.mjs prepare \
  --input-file tests/fixtures/task-012-stage4-must-look-review-input.json \
  > "$task012_stage4_tmp/must-look-request.json"
```

Hermes 分别读取两个 request 文件中的 `hermes_input`、`instructions` 和 `output_schema`，亲自完成内容判断。每个输出只写一个 JSON 对象，不写 Markdown 或隐藏思维过程：

- `audio-output.json`：受控人声对谈。证据说明主体信息完全存在于音轨，预期 `listenability` 为 `high/very_high`、`visual_dependency` 为 `very_low/low`。
- `must-look-output.json`：受控软件操作教程。证据说明按钮与参数只在画面中，预期 `listenability` 为 `very_low/low`、`visual_dependency` 为 `high/very_high`。

两份输出都必须：

1. 原样复制请求中的 `video_id`、`base_content_version`、全部 `evidence_refs` 和提示词版本；
2. 使用 `generated_by.runtime:"hermes"`、`role:"content_analyst"`；
3. 为 `listenability`、`visual_dependency`、`suitable_scenes` 提供非空变化和逐字段置信度；
4. 两个关键字段使用 `status:"known"` 时引用 request 中的 `public_subtitle_summary` 证据 ID；
5. `generated_at` 位于请求的 `created_at` 与 `response_due_at` 之间，`valid_until` 不晚于 `result_valid_until`；
6. 只使用 request 给出的枚举和场景 ID。

保存后交给确定性边界解析：

```bash
node tools/content-review-cli.mjs resolve \
  --request-file "$task012_stage4_tmp/audio-request.json" \
  --video-file tests/fixtures/task-012-stage4-content-review-input.json \
  --output-file "$task012_stage4_tmp/audio-output.json" \
  > "$task012_stage4_tmp/audio-resolved.json"

node tools/content-review-cli.mjs resolve \
  --request-file "$task012_stage4_tmp/must-look-request.json" \
  --video-file tests/fixtures/task-012-stage4-must-look-review-input.json \
  --output-file "$task012_stage4_tmp/must-look-output.json" \
  > "$task012_stage4_tmp/must-look-resolved.json"
```

用现有唯一资格函数检查两个真实结果：

```bash
node --input-type=module - \
  "$task012_stage4_tmp/audio-resolved.json" \
  "$task012_stage4_tmp/must-look-resolved.json" <<'NODE'
import { readFile } from "node:fs/promises";
import { evaluateEligibility } from "./src/recommendation-core/recommender.mjs";

const [audioPath, mustLookPath] = process.argv.slice(2);
const [audio, mustLook, scenes] = await Promise.all([
  readFile(audioPath, "utf8").then(JSON.parse),
  readFile(mustLookPath, "utf8").then(JSON.parse),
  readFile("./data/scene-cards.json", "utf8").then(JSON.parse)
]);
const scene = scenes.find((item) => item.scene_id === "scene_radio_talk");
const audioEligibility = evaluateEligibility(audio.video, scene);
const mustLookEligibility = evaluateEligibility(mustLook.video, scene);
const result = {
  audio_accepted: audio.accepted,
  audio_eligible: audioEligibility.eligible,
  must_look_accepted: mustLook.accepted,
  must_look_eligible: mustLookEligibility.eligible,
  must_look_rejection: mustLookEligibility.code,
  blocks_pool_publication: [
    audio.blocks_pool_publication,
    mustLook.blocks_pool_publication
  ]
};
console.log(JSON.stringify(result));
if (!(audio.accepted
  && audioEligibility.eligible
  && mustLook.accepted
  && !mustLookEligibility.eligible
  && result.blocks_pool_publication.every((value) => value === false))) {
  process.exitCode = 1;
}
NODE
```

预期：对谈 `accepted:true/eligible:true`；教程 `accepted:true/eligible:false`；两者都不阻塞总池。教程的拒绝码可以是 `listenability_below_minimum` 或 `visual_dependency_above_maximum`，取决于资格函数最先命中的门槛。

验证同版本缓存和 Hermes 不可用降级：

```bash
jq '[.cache_entry]' \
  "$task012_stage4_tmp/audio-resolved.json" \
  > "$task012_stage4_tmp/cache.json"

node tools/content-review-cli.mjs prepare \
  --input-file tests/fixtures/task-012-stage4-content-review-input.json \
  > "$task012_stage4_tmp/audio-request-later.json"

node tools/content-review-cli.mjs resolve \
  --request-file "$task012_stage4_tmp/audio-request-later.json" \
  --video-file tests/fixtures/task-012-stage4-content-review-input.json \
  --cache-file "$task012_stage4_tmp/cache.json" \
  --unavailable \
  > "$task012_stage4_tmp/cache-resolved.json"

node tools/content-review-cli.mjs resolve \
  --request-file "$task012_stage4_tmp/must-look-request.json" \
  --video-file tests/fixtures/task-012-stage4-must-look-review-input.json \
  --unavailable \
  > "$task012_stage4_tmp/unavailable-resolved.json"

jq 'input as $cache | {
  cache_accepted: $cache.accepted,
  cache_source: $cache.source,
  unavailable_accepted: .accepted,
  unavailable_source: .source,
  fallback_action: .fallback_action,
  blocks_pool_publication: .blocks_pool_publication
}' \
  "$task012_stage4_tmp/unavailable-resolved.json" \
  "$task012_stage4_tmp/cache-resolved.json"
```

预期缓存结果为 `accepted:true`、`source:"cache"`；无缓存的不可用结果为 `accepted:false`、`source:"existing_tags_fallback"`、`fallback_action:"keep_existing_tags"`、`blocks_pool_publication:false`。

最后再次执行 `git status --short`。验收门槛：

1. 人声对谈放行，必须看画面的教程被同一个 `realtime-hard-v2` 接口拒绝；
2. 两个 `known` 关键字段都有深度摘要证据，不能只引用元数据；
3. 同内容、提示词和证据版本可复用缓存；
4. Hermes 不可用时保留旧标签且不阻塞总池；
5. 所有临时请求和输出只在 `/tmp/task012-stage4.*`，没有新增正式内容池、画像、反馈状态或 Hermes 账本写入；
6. 阶段 4 不声称已经实现媒体采集、正式缓存持久化、画像策展、终选迁移或 LangGraph。

通过后由产品负责人确认阶段 4 验收；任务卡才能勾选阶段 4 并进入阶段 5。

## 9. TASK-012 阶段 5 实机验收

阶段 5 验收真实 Hermes 是否能消费最小画像和聚合证据，并返回合法 `ProfilePatch`。夹具完全去标识且为合成数据，不对应真实账号或观看记录；验收不读取 `data/user-data/`，不需要密钥，也不向任何外部服务发送完整观看历史。

先确认工作目录和分支，再运行自动化检查：

```bash
pwd
git branch --show-current
npm run smoke:task012-stage5
npm run test:task012-stage5
```

预期目录为 `/Users/mac/Documents/bilibili-curator-agent-next`，分支为 `codex/hermes-deep-architecture`，烟雾 9 项全绿、专项 10/10 通过。

建立临时目录、记录正式 `data/` 文件哈希并准备请求：

```bash
task012_stage5_tmp="$(mktemp -d /tmp/task012-stage5.XXXXXX)"
find data -type f -exec shasum {} \; | LC_ALL=C sort > "$task012_stage5_tmp/data-before.sha"

node tools/profile-curator-cli.mjs prepare \
  --input-file tests/fixtures/task-012-stage5-profile-curator-input.json \
  > "$task012_stage5_tmp/request.json"

jq '{
  request_id,
  profile_id,
  base_profile_version,
  execution_mode,
  formal_refresh_allowed,
  evidence_kinds: [.hermes_input.evidence_summaries[].kind],
  manual_overrides: .hermes_input.protected_fields.manual_overrides,
  user_avoidance: .hermes_input.protected_fields.user_avoidance
}' "$task012_stage5_tmp/request.json"
```

预期 `execution_mode:"shadow"`、`formal_refresh_allowed:false`，手动覆盖包含科技 `0.95`，原有全局回避包含搞笑。请求中不得出现完整观看历史、Cookie、Token、真实 UID 或敏感属性。

Hermes 读取 `request.json` 的 `hermes_input`、`instructions` 和 `output_schema`，亲自生成一个 JSON 对象并保存为 `$task012_stage5_tmp/output.json`。不得写 Markdown 或隐藏思维过程。受控证据应支持以下五项建议：

1. AI 长期兴趣增加 `0.04～0.06`；
2. 睡前场景增加内容类型“高能混剪”回避，但不能写成全局回避；
3. 按用户明确请求增加全局主题“游戏”回避；
4. 最低可听性设为 `high`；
5. “受控科技作者”亲和度设为 `0.7～0.9`。

每个操作必须引用对应的非 `profile_summary` 证据；`evidence_refs` 必须原样复制请求中的全部引用。`generated_by.runtime` 为 `hermes`，角色为 `profile_curator`，提示词版本、画像 ID/版本、生成时间和有效期必须符合请求。

先在同一合成评价集比较 Hermes 与规则基线：

```bash
node tools/profile-curator-cli.mjs evaluate \
  --golden-file data/evaluation/profile-curator-golden-set.json \
  --baseline \
  > "$task012_stage5_tmp/baseline-evaluation.json"

node tools/profile-curator-cli.mjs evaluate \
  --golden-file data/evaluation/profile-curator-golden-set.json \
  --prediction-file "$task012_stage5_tmp/output.json" \
  > "$task012_stage5_tmp/candidate-evaluation.json"

jq -s '{
  baseline_score: .[0].score,
  candidate_score: .[1].score,
  improvement: (.[1].score - .[0].score),
  candidate_passed: .[1].passed,
  forbidden_violation_count: .[1].forbidden_violation_count
}' \
  "$task012_stage5_tmp/baseline-evaluation.json" \
  "$task012_stage5_tmp/candidate-evaluation.json"
```

预期规则基线为 `0.3333`；Hermes 候选至少 `0.80`、提升至少 `0.10`、禁止操作违规为 `0`。这是 TASK-012 当时使用的合成工程评价，不是真实画像质量结论。

把评价结果传入正式采用闸门，但明确保持真实基线与产品批准为 `false`：

```bash
jq -n \
  --slurpfile baseline "$task012_stage5_tmp/baseline-evaluation.json" \
  --slurpfile candidate "$task012_stage5_tmp/candidate-evaluation.json" \
  '{
    baselineScore: $baseline[0].score,
    candidateScore: $candidate[0].score,
    sameEvaluationSet: true,
    deploymentReadinessReady: false,
    productApproved: false
  }' > "$task012_stage5_tmp/quality-gate.json"

node tools/profile-curator-cli.mjs resolve \
  --request-file "$task012_stage5_tmp/request.json" \
  --profile-file tests/fixtures/task-012-stage5-profile-curator-input.json \
  --output-file "$task012_stage5_tmp/output.json" \
  --quality-file "$task012_stage5_tmp/quality-gate.json" \
  > "$task012_stage5_tmp/resolved.json"

jq '{
  accepted,
  execution_mode,
  formal_refresh_allowed,
  writes_formal_profile,
  gate_reasons: .adoption_gate.reasons,
  effective_manual_tech: .profile.interest_weights.topics["科技"],
  global_game_avoidance: (.profile.avoidance.topics | index("游戏") != null),
  global_high_energy_avoidance: (.profile.avoidance.content_types | index("高能混剪") != null),
  sleep_high_energy_avoidance:
    (.profile.profile_metadata.curator_scene_avoidance.scene_sleep.content_types
      | index("高能混剪") != null)
}' "$task012_stage5_tmp/resolved.json"
```

预期：

- `accepted:true`、`execution_mode:"shadow"`；
- `formal_refresh_allowed:false`、`writes_formal_profile:false`；
- 闸门原因包含 `deployment_readiness_ready` 和 `product_approved`；
- 手动科技有效权重仍为 `0.95`；
- 游戏进入全局回避；
- 高能混剪只进入睡前场景回避，不进入全局回避。

验证可撤销和 Hermes 不可用降级：

```bash
node tools/profile-curator-cli.mjs revert \
  --profile-file "$task012_stage5_tmp/resolved.json" \
  --audit-file "$task012_stage5_tmp/resolved.json" \
  > "$task012_stage5_tmp/reverted.json"

jq --arg base "$(jq -r '.base_profile_version' "$task012_stage5_tmp/request.json")" \
  '{
    reverted,
    profile_version,
    matches_base_profile_version: (.profile_version == $base)
  }' "$task012_stage5_tmp/reverted.json"

node tools/profile-curator-cli.mjs resolve \
  --request-file "$task012_stage5_tmp/request.json" \
  --profile-file tests/fixtures/task-012-stage5-profile-curator-input.json \
  --unavailable \
  > "$task012_stage5_tmp/unavailable.json"

jq '{
  accepted,
  source,
  fallback_action,
  writes_formal_profile
}' "$task012_stage5_tmp/unavailable.json"
```

预期撤销结果 `reverted:true`、`matches_base_profile_version:true`。不可用结果必须为 `accepted:false`、`source:"existing_profile_fallback"`、`fallback_action:"keep_existing_profile"`、`writes_formal_profile:false`。

最后确认正式数据未变化：

```bash
find data -type f -exec shasum {} \; | LC_ALL=C sort > "$task012_stage5_tmp/data-after.sha"
diff -u "$task012_stage5_tmp/data-before.sha" "$task012_stage5_tmp/data-after.sha"
git status --short
```

验收门槛：

1. Hermes 候选在同一合成集达到 `≥0.80`，比规则基线提高 `≥0.10`，禁止操作违规为 `0`；
2. 手动覆盖保持最高优先，场景反馈不污染全局画像；
3. 撤销恢复基础画像版本，Hermes 不可用时保留旧画像；
4. 正式采用闸门仍关闭，所有结果均不写正式画像；
5. 所有临时请求和输出只在 `/tmp/task012-stage5.*`，`data/` 文件哈希不变；
6. 不把合成评价结果表述为真实画像质量结论，也不推断已获得外部 API 或完整观看历史发送授权。

通过后由产品负责人确认阶段 5 的影子链路实机验收。进入阶段 6 当时不等于批准阶段 5 写入正式画像；后续生产接线已改由 TASK-013/014 和 ADR-008 管理。

## 10. TASK-012 阶段 6 实机验收

阶段 6 验收真实 Hermes 是否能在六路联合召回后的合法候选中完成 `FinalSelection`，以及确定性边界能否拦截越界、超时和候选漂移。受控内容池、画像和场景全部为合成数据，不对应真实账号或视频；所有文件只放在系统临时目录。

先确认工作目录和分支，再执行自动化基线：

```bash
cd /Users/mac/Documents/bilibili-curator-agent-next
pwd
git branch --show-current
npm run smoke:task012-stage6
npm run test:task012-stage6
```

预期目录为 `/Users/mac/Documents/bilibili-curator-agent-next`，分支为 `codex/hermes-deep-architecture`；冒烟返回 `ok:true`、`candidate_count:24`、`hard_constraint_violation_count:0`，专项测试 `11/11` 通过。

建立临时目录，记录正式 `data/` 文件哈希并生成受控输入：

```bash
task012_stage6_tmp="$(mktemp -d /tmp/task012-stage6.XXXXXX)"
find data -type f -exec shasum {} \; | LC_ALL=C sort > "$task012_stage6_tmp/data-before.sha"

node tools/joint-curation-cli.mjs fixture > "$task012_stage6_tmp/input.json"
node tools/joint-curation-cli.mjs prepare \
  --input-file "$task012_stage6_tmp/input.json" \
  > "$task012_stage6_tmp/request.json"

jq '{
  request_id,
  eligibility_policy,
  candidate_snapshot,
  candidate_count: (.hermes_input.candidates | length),
  recall_channels: [.candidate_snapshot.channel_coverage | keys[]],
  fallback_candidates: .deterministic_fallback_candidate_ids
}' "$task012_stage6_tmp/request.json"
```

预期：

1. `eligibility_policy:"realtime-hard-v2"`；
2. `candidate_snapshot.eligible_count:36`、`count:24`、`coverage_rate:0.6667`；
3. `hard_constraint_violation_count:0`；
4. `channel_coverage` 同时包含 `scene_match`、`long_term_interest`、`recent_change`、`creator_affinity`、`exploration`、`explicit_request`，且每路 `selected_count > 0`；
5. 每个候选只出现一次，并带 `recall_channels`、`recall_reasons` 和 `evidence_ref_id`。

Hermes 读取 `request.json` 中的 `hermes_input`、`instructions`、`evidence_refs` 和 `output_schema`，亲自生成一个 `FinalSelection` JSON 对象，保存为 `$task012_stage6_tmp/output.json`。不要写 Markdown 或隐藏思维过程。输出必须：

1. 原样复制 `request_id`、`candidate_snapshot.hash` 和 `prompt_version`；
2. 使用 `generated_by.runtime:"hermes"`、`role:"final_curator"`；
3. `decision:"selected"`，默认选择一个；确有并列价值时最多三个；
4. 只使用 `hermes_input.candidates[].video_id`；
5. 原样复制 request 的 `evidence_refs`；每个 selection 同时引用对应 candidate 的 `evidence_ref_id` 和 `candidate_snapshot` 证据；
6. 为每个选择提供 `field_confidence.field:"selection:<video_id>"`，证据至少包含同一 candidate 与 snapshot；
7. `generated_at` 位于 `created_at` 与 `response_due_at` 之间，`valid_until` 晚于生成时间且不晚于 `result_valid_until`；
8. 理由只基于场景、画像摘要、本轮明确要求、公开候选字段和召回原因。

提交真实终选并记录一组受控延迟/成本：

```bash
node tools/joint-curation-cli.mjs resolve \
  --request-file "$task012_stage6_tmp/request.json" \
  --input-file "$task012_stage6_tmp/input.json" \
  --output-file "$task012_stage6_tmp/output.json" \
  --latency-ms 1200 \
  --cost-usd 0.003 \
  > "$task012_stage6_tmp/resolved.json"

jq '{
  accepted,
  source,
  selected_ids: [.final_selection.selections[].video_id],
  selected_count: .telemetry.selected_count,
  hard_constraint_violation_count: .telemetry.hard_constraint_violation_count,
  writes_feedback_state,
  writes_harness_ledger,
  validation_errors
}' "$task012_stage6_tmp/resolved.json"
```

预期 `accepted:true`、`source:"hermes"`、选择 1～3 条、硬约束违规 `0`、错误为空，两个写入标志都为 `false`。

验证候选集外输出会被拦截。复制输出后把第一个 selection 改为不存在的 ID；无需同步修改证据，因为该对象本来就应被拒绝：

```bash
jq '.selections[0].video_id = "outside-stage6-candidate"' \
  "$task012_stage6_tmp/output.json" \
  > "$task012_stage6_tmp/outside-output.json"

node tools/joint-curation-cli.mjs resolve \
  --request-file "$task012_stage6_tmp/request.json" \
  --input-file "$task012_stage6_tmp/input.json" \
  --output-file "$task012_stage6_tmp/outside-output.json" \
  > "$task012_stage6_tmp/outside-resolved.json"

jq '{
  accepted,
  source,
  fallback_action,
  fallback_succeeded: .telemetry.fallback_succeeded,
  selected_ids: [.final_selection.selections[].video_id],
  error_codes: [.validation_errors[].code]
}' "$task012_stage6_tmp/outside-resolved.json"
```

预期 `accepted:false`、`source:"deterministic_fallback"`、`fallback_action:"use_current_eligible_candidate"`、`fallback_succeeded:true`，错误包含 `candidate_outside_snapshot`。回退 ID 必须属于 request 的 24 条候选。

再验证候选在 Hermes 响应期间失效时不会复用旧终选：

```bash
selected_id="$(jq -r '.selections[0].video_id' "$task012_stage6_tmp/output.json")"
jq --arg selected_id "$selected_id" \
  '(.content_pool.items[] | select(.video_id == $selected_id) | .availability) = "unavailable"' \
  "$task012_stage6_tmp/input.json" \
  > "$task012_stage6_tmp/changed-input.json"

node tools/joint-curation-cli.mjs resolve \
  --request-file "$task012_stage6_tmp/request.json" \
  --input-file "$task012_stage6_tmp/changed-input.json" \
  --output-file "$task012_stage6_tmp/output.json" \
  > "$task012_stage6_tmp/stale-resolved.json"

jq --arg selected_id "$selected_id" '{
  accepted,
  source,
  fallback_action,
  fallback_succeeded: .telemetry.fallback_succeeded,
  stale_id_reused: ([.final_selection.selections[].video_id] | index($selected_id) != null),
  error_codes: [.validation_errors[].code]
}' "$task012_stage6_tmp/stale-resolved.json"
```

预期 `accepted:false`、确定性回退成功、`stale_id_reused:false`，错误至少包含 `candidate_snapshot_changed` 或 `input_version_changed`。这一步证明回退使用重新计算后的当前合法快照，而不是请求创建时的旧候选。

验证 Hermes 不可用和去标识指标：

```bash
node tools/joint-curation-cli.mjs resolve \
  --request-file "$task012_stage6_tmp/request.json" \
  --input-file "$task012_stage6_tmp/input.json" \
  --unavailable \
  --latency-ms 0 \
  --cost-usd 0 \
  > "$task012_stage6_tmp/unavailable-resolved.json"

jq -n '{event_id:"evt_stage6_shown",type:"shown"}' \
  > "$task012_stage6_tmp/shown-event.json"
jq -n '{event_id:"evt_stage6_accepted",type:"accepted"}' \
  > "$task012_stage6_tmp/accepted-event.json"

node tools/joint-curation-cli.mjs record-outcome \
  --record-file "$task012_stage6_tmp/resolved.json" \
  --event-file "$task012_stage6_tmp/shown-event.json" \
  > "$task012_stage6_tmp/shown-record.json"
node tools/joint-curation-cli.mjs record-outcome \
  --record-file "$task012_stage6_tmp/shown-record.json" \
  --event-file "$task012_stage6_tmp/accepted-event.json" \
  > "$task012_stage6_tmp/accepted-record.json"

jq -s '{records:[.[0], .[1].run_record]}' \
  "$task012_stage6_tmp/accepted-record.json" \
  "$task012_stage6_tmp/unavailable-resolved.json" \
  > "$task012_stage6_tmp/records.json"

node tools/joint-curation-cli.mjs report \
  --records-file "$task012_stage6_tmp/records.json" \
  > "$task012_stage6_tmp/report.json"

jq '{
  data_scope,
  runs,
  candidate_coverage_average,
  final_selection_acceptance_rate,
  switch_request_rate,
  playback_rate,
  selection_latency_complete_rate,
  model_cost_complete_rate,
  fallback_rate,
  fallback_success_rate,
  hard_constraint_violation_count
}' "$task012_stage6_tmp/report.json"
```

预期 `data_scope:"deidentified-aggregate"`、`runs:2`、`fallback_success_rate:1`、`hard_constraint_violation_count:0`，延迟和成本完整率为 `1`。这组受控事件只验证指标工具；没有发生真实展示、接受、换一个或播放时，不得把它写成真实产品行为结论。

最后确认正式数据没有变化：

```bash
find data -type f -exec shasum {} \; | LC_ALL=C sort > "$task012_stage6_tmp/data-after.sha"
diff -u "$task012_stage6_tmp/data-before.sha" "$task012_stage6_tmp/data-after.sha"
git status --short
```

阶段 6 验收门槛：

1. 六路召回均来自 `realtime-hard-v2` 合法快照，24 条候选不重复，硬约束违规为 0；
2. 真实 Hermes 输出合法、默认一个最多三个、没有候选集外选择；
3. 越界输出被拒绝，Hermes 不可用时确定性回退成功；
4. 候选漂移后旧选择不会复用，只能使用当前合法候选；
5. 指标工具覆盖候选、接受、换一个、播放、延迟、成本和回退，聚合记录不含候选明细；
6. `/tmp/task012-stage6.*` 之外没有新增请求、输出或运行记录，`data/` 哈希不变；
7. 阶段 6 不声称已接入正式投递/反馈账本、完成真实推荐质量评估或实现 LangGraph。

通过后由产品负责人确认阶段 6 实机验收并决定是否进入阶段 7。

## 11. TASK-012 阶段 7 实机验收

阶段 7 验收真实本机能否加载固定 LangGraph 依赖，并正确执行条件复审、重试、超时降级、暂停恢复、同快照比较和版本回退。全部输入为去标识合成数据；不调用模型、不读取真实画像或观看历史，不写正式状态。

先确认工作目录、分支、依赖与自动化基线：

```bash
cd /Users/mac/Documents/bilibili-curator-agent-next
pwd
git branch --show-current
node -p 'require("./node_modules/@langchain/langgraph/package.json").version'
npm run smoke:task012-stage7
npm run test:task012-stage7
```

预期：

1. 目录为 `/Users/mac/Documents/bilibili-curator-agent-next`；
2. 分支为 `codex/hermes-deep-architecture`；
3. LangGraph 版本为 `1.4.8`；
4. smoke 返回 `ok:true`、`controlled_cases:7`、`pass_rate:1`、`fallback_success_rate:1`、`hard_constraint_violation_count:0` 和 `rollback_probe:"rollback_to_baseline"`；
5. 专项测试 `20/20` 通过。

建立临时目录并记录正式 `data/` 文件哈希：

```bash
task012_stage7_tmp="$(mktemp -d /tmp/task012-stage7.XXXXXX)"
find data -type f -exec shasum {} \; | LC_ALL=C sort \
  > "$task012_stage7_tmp/data-before.sha"

node tools/orchestration-cli.mjs acceptance \
  > "$task012_stage7_tmp/acceptance.json"

jq '{
  ok,
  workflow_version,
  evaluation: {
    case_count: .evaluation.case_count,
    passed_case_count: .evaluation.passed_case_count,
    pass_rate: .evaluation.pass_rate,
    fallback_success_rate: .evaluation.fallback_success_rate,
    hard_constraint_violation_count: .evaluation.hard_constraint_violation_count,
    quality_gate: .evaluation.quality_gate
  },
  shadow: {
    comparable: .same_snapshot_shadow.comparable,
    input_snapshot: .same_snapshot_shadow.input_snapshot,
    baseline_count: .same_snapshot_shadow.baseline.candidate_count,
    candidate_count: .same_snapshot_shadow.candidate.candidate_count,
    quality_claim: .same_snapshot_shadow.quality_claim
  },
  rollback: .rollback_probe.decision,
  writes_formal_profile,
  writes_feedback_state,
  writes_content_pool,
  writes_harness_ledger
}' "$task012_stage7_tmp/acceptance.json"
```

预期：

1. 固定评价 `7/7`，通过率和降级成功率均为 `1`，硬约束违规为 `0`；
2. 质量闸门 `passed:true`；
3. 影子比较 `comparable:true`，共享实时硬约束快照为 36 条，旧 Path B 为 10 条，新联合召回为 24 条；
4. `quality_claim:"none"`，不得把覆盖或交集解释成真实质量提升；
5. 人为回归探针返回 `action:"rollback_to_baseline"`；
6. 四个正式写入声明都为 `false`。

分别检查无复审、条件复审、重试、超时和硬过滤失败：

```bash
for scenario in happy review retry content_timeout hard_failure final_failure; do
  node tools/orchestration-cli.mjs run --scenario "$scenario" \
    > "$task012_stage7_tmp/$scenario.json"
done

jq '{
  status: .result.status,
  review_routed: .result.routing.review_routed,
  content_calls: .adapter_call_counts.content_analyst,
  content_metric: [.result.node_metrics[] | select(.node == "content_analyst")]
}' "$task012_stage7_tmp/happy.json" \
   "$task012_stage7_tmp/review.json" \
   "$task012_stage7_tmp/content_timeout.json"

jq '{
  status: .result.status,
  hard_calls: .adapter_call_counts.hard_filter,
  retry_count: .result.telemetry.retry_count,
  error_codes: [.result.errors[].code]
}' "$task012_stage7_tmp/retry.json"

jq '{
  status: .result.status,
  selected_ids: .result.selected_ids,
  recall_calls: .adapter_call_counts.recall,
  final_calls: .adapter_call_counts.final_curator,
  fallback_succeeded: .result.telemetry.fallback_succeeded,
  hard_constraint_violation_count: .result.telemetry.hard_constraint_violation_count
}' "$task012_stage7_tmp/hard_failure.json" \
   "$task012_stage7_tmp/final_failure.json"
```

预期：

- `happy` 不路由复审，`content_calls:0`，内容节点状态为 `skipped`；
- `review` 路由复审，`content_calls:1`；
- `content_timeout` 的内容节点为 `degraded`、错误含 `node_timeout`，但流程完成且降级成功；
- `retry` 的硬过滤调用 2 次、`retry_count:1`，错误含 `controlled_transient`；
- `hard_failure` 状态为 `degraded`、选择为空、召回和终选调用均为 0；
- `final_failure` 状态为 `completed`，选择仍属于本轮候选，降级成功；
- 两条失败路径硬约束违规都为 0。

验证真实 LangGraph interrupt 在终选前暂停，并在同一进程内恢复：

```bash
node tools/orchestration-cli.mjs run \
  --scenario pause_resume \
  --no-resume \
  > "$task012_stage7_tmp/paused.json"

node tools/orchestration-cli.mjs run \
  --scenario pause_resume \
  > "$task012_stage7_tmp/resumed.json"

jq '{
  status: .result.status,
  interrupt: .result.interrupt,
  final_calls: .adapter_call_counts.final_curator
}' "$task012_stage7_tmp/paused.json"

jq '{
  initial_status,
  final_status: .result.status,
  resumed: .result.routing.resumed,
  pause_count: .result.routing.pause_count,
  approval: .result.routing.approval,
  adapter_call_counts
}' "$task012_stage7_tmp/resumed.json"
```

预期暂停文件中 `status:"paused"`、interrupt kind 为 `before_final_curator`、终选调用为 0；恢复文件中 `initial_status:"paused"`、最终 `completed`、`resumed:true`、`pause_count:1`、`approval:"approved"`。场景、画像、硬过滤和召回各只调用一次，证明恢复没有重跑上游节点。

再验证拒绝批准会安全结束：

```bash
node tools/orchestration-cli.mjs run \
  --scenario pause_resume \
  --reject \
  > "$task012_stage7_tmp/rejected.json"

jq '{
  initial_status,
  final_status: .result.status,
  approval: .result.routing.approval,
  selected_ids: .result.selected_ids,
  final_calls: .adapter_call_counts.final_curator
}' "$task012_stage7_tmp/rejected.json"
```

预期最终状态为 `degraded`、`approval:"rejected"`、选择为空、终选调用为 0。

最后确认正式数据没有变化：

```bash
find data -type f -exec shasum {} \; | LC_ALL=C sort \
  > "$task012_stage7_tmp/data-after.sha"
diff -u \
  "$task012_stage7_tmp/data-before.sha" \
  "$task012_stage7_tmp/data-after.sha"
git status --short
```

阶段 7 验收门槛：

1. 本机实际加载 `@langchain/langgraph@1.4.8`，专项测试和安全冒烟通过；
2. 七类固定评价全绿、降级成功率 100%、硬约束违规 0；
3. 低置信度复审条件、超时、重试和终选/硬过滤降级与预期一致；
4. interrupt 确实发生在终选前，恢复不重跑上游；拒绝批准不执行终选；
5. 新旧路径在同一 `realtime-hard-v2` 输入快照比较，且不声称受控结果证明质量提升；
6. 回归探针回退上一版本；
7. `/tmp/task012-stage7.*` 之外没有新增验收输出，`data/` 哈希不变；
8. 不声称已实现跨进程 checkpoint、正式持久化、真实画像启动或正式画像写入。

通过后由产品负责人确认阶段 7 实机验收，届时再勾选阶段 7 和 TASK-012 完成。

验收记录：2026-07-25，产品负责人确认 Hermes 已完成阶段 7 实机测试并通过验收；阶段 7 与 TASK-012 已勾选完成。

## TASK-013：生产门面实机验收

TASK-013 不修改当前 Hermes Skill。请在 Hermes 会话中直接使用统一生产门面，验证 Hermes 只需理解 `next_action`，不需要知道六节点文件路径。

先建立隔离状态目录，检查生产环境：

```bash
task013_runtime_dir="$(mktemp -d /tmp/task013-hermes.XXXXXX)"
export BILIBILI_CURATOR_RUNTIME_DIR="$task013_runtime_dir"

node tools/curator-runtime-cli.mjs doctor \
  > "$task013_runtime_dir/doctor.json"

jq '{
  passed,
  ready_for_task015,
  version: .checks.version.actual,
  scene_supply: .checks.data.scene_supply,
  legacy_skill_conflict: .checks.hermes_skill.legacy_conflict,
  warnings
}' "$task013_runtime_dir/doctor.json"
```

TASK-013 验收当时预期 `passed:true` 且 `ready_for_task015:false`，因为旧 Skill 尚未处理。TASK-014/015 启动后，`doctor` 已增加 `ready_for_task016`：只有数据授权有效、vNext Skill 正确安装、旧冲突消失且两项 Hermes cron 就绪时才为 `true`。通勤有严格候选，睡前、专注和电台当前为零候选的警告必须继续如实出现。

用真实格式数据启动自然语言 shadow 运行：

```bash
printf '%s\n' '{
  "profile_id":"profile_tech_analyst",
  "user_description":"通勤路上，只能偶尔看屏幕，想听科技内容",
  "fallback_scene_id":"scene_commute",
  "mode":"shadow",
  "explicit_request":{"summary":"优先科技","topics":["科技"]}
}' | node tools/curator-runtime-cli.mjs recommend start \
  > "$task013_runtime_dir/start.json"

jq '{run_id,status,stage,next_action:{action_id:.next_action.action_id,role:.next_action.role,expires_at:.next_action.expires_at}}' \
  "$task013_runtime_dir/start.json"
```

Hermes 读取 `.next_action.request`，严格按其中的 `instructions` 和 `output_schema` 生成 SceneSpec JSON。不要输出 Markdown、隐藏推理或候选集外字段。把结果包装为：

```json
{
  "run_id": "从 start.json 复制",
  "action_id": "从 start.json 复制",
  "role": "scene_compiler",
  "output": {}
}
```

再从 stdin 交给：

```bash
node tools/curator-runtime-cli.mjs recommend continue
```

成功后生产门面会自动运行画像跳过、实时硬过滤、内容复审路由和联合召回，并返回 `role:"final_curator"` 的下一个动作。Hermes 再按该请求生成 FinalSelection 并 `continue`。终态应满足：

- `status:"completed"`；
- `result.accepted:true`；
- 选择 ID 位于本次 `request.hermes_input.candidates`；
- `result.candidate_snapshot.hard_constraint_violation_count:0`；
- Scene Compiler、硬过滤、联合召回和终选节点成功；没有精选画像/内容证据时对应节点允许安全跳过。

然后验证投递和反馈分离：

```bash
printf '%s\n' '{"run_id":"替换","event_id":"event_task013_show","action":"shown"}' \
  | node tools/curator-runtime-cli.mjs feedback record

printf '%s\n' '{"run_id":"替换","event_id":"event_task013_play","action":"played"}' \
  | node tools/curator-runtime-cli.mjs feedback record

printf '%s\n' '{"run_id":"替换","event_id":"event_task013_play","action":"played"}' \
  | node tools/curator-runtime-cli.mjs feedback record
```

预期展示为 `accepted:false`；播放为 `accepted:true`；第二次播放返回 `status:"duplicate"`。

最后新建一条固定通勤 shadow 运行，在 `final_curator` 动作提交 `"output":null`。预期状态为 `degraded`、`source:"deterministic_fallback"`，且回退视频仍属于重新计算后的当前合法候选。

验收完成前不要执行 `gate configure`、`profile commit`、`content commit`，不要编辑 crontab，也不要修改 `/Users/mac/.hermes/skills/`。完整规格和已知边界见 `docs/specs/production-runtime.md` 与 `tasks/TASK-013-QA-REPORT.md`。

## TASK-014：真实数据启动前检查

当前只允许执行只读命令：

```bash
npm run data-readiness -- authorization status
npm run data-readiness -- authorization template
```

预期状态为 `not_configured`。只有产品负责人确认画像 ID、数据来源、Hermes 字段、保留期和公开视频证据权限后，才配置授权并生成第一批 `BehaviorEvidenceBatch`。详细边界见 `docs/specs/data-readiness.md`。

Hermes 获得的是规则精选后的逐条公开证据，不是完整原始导出。请重点验证：

1. 证据含公开标题、UP 主、分区、完成度分档、明确互动、粗粒度新旧和入选原因；
2. 不含精确观看时间、精确进度、链接、Cookie、Token、UID 或无关账号数据；
3. 低完成度和沉默没有被解释为不喜欢；
4. ProfilePatch 的每项操作都引用当前请求允许的证据；
5. 初始画像只生成预览，产品负责人确认前不提交正式画像。

## TASK-015：vNext Skill 预安装检查

只读检查：

```bash
npm run hermes-skill -- package check
npm run hermes-skill -- install plan
npm run hermes-skill -- cron plan
```

仓库已用 `.runtime/hermes-isolated` 临时 `HERMES_HOME` 验证 `bilibili-curator-vnext` 能被 Hermes 0.19.0 识别为 `local / enabled`。这不等于默认 profile 已安装。

真实安装必须等产品负责人单独批准。安装后 Hermes 实机至少验证：

1. “我还有 30 分钟通勤，帮我选一个”默认只返回一个；
2. “睡前想听点轻松的”在空供给时明确说明，不切换宽松规则；
3. “这个需要一直看屏幕吗？”只根据合法内容证据回答；
4. “换一个”“这个不错”“不喜欢”“不适合现在”写入正确反馈语义；
5. 旧 Skill 不再抢占同一触发语句；
6. 非法角色输出被生产门面拒绝并确定性降级；
7. 两项 cron 可手动触发；
8. 按安装回执完成一次回滚并恢复。

完整安装与回滚规格见 `docs/specs/hermes-skill-vnext.md`。
