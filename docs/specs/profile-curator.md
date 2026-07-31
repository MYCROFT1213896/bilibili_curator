# Hermes 画像策展员规格

> **已被 TASK-022 取代并在 022-F 物理删除。** Profile v3 增量 Patch 实现和下文命令只作
> 历史证据。当前画像是 `minimal-profile.v1` 的版本化维护，见 [`host-agent.md`](host-agent.md)。

`src/profile-curator/` 定义增量 `ProfilePatch` 契约。Hermes 可以提出补丁，
确定性代码负责校验、合并、评价、撤销和重放。独立
`tools/profile-curator-cli.mjs` 始终只做影子预览；生产控制器通过真实 adapter
调用同一模块，并把任何正式提交交给独立写入闸门。

## 输入边界

请求由 `buildProfileCuratorRequest` 白名单构建，只包含：

- Profile v3 的最小结构化摘要、有效权重、手动覆盖和明确回避；
- 最多 12 项聚合行为、聚合反馈、用户本轮请求或确定性规则摘要；
- 合法 taxonomy、场景 ID 和创作者允许列表；
- 画像版本、提示词版本、证据引用和时间窗口。

不接收或转发完整观看历史、逐条账号行为、Cookie、Token、私信、真实 UID 或敏感属性推断。单项聚合摘要最多 1200 字，总计最多 8000 字。请求响应窗口最长 30 分钟，补丁有效期最长 7 天。

`behavior_sample_count` 只是非负汇总数量，不包含事件明细。调用方必须先在授权边界内完成聚合；本模块不会读取 `data/user-data/` 或正式反馈账本。

## 输出与证据规则

Hermes 只能输出当前契约的 `ProfilePatch`，最多 20 个受控操作：

- `adjust_interest_weight`：调整长期兴趣，`numeric_value` 必须是 `-1～1` 内的
  非零值；幅度由 Hermes 结合授权证据判断，本地只做值域和最终 `0～1` 限幅；
- `add_avoidance` / `remove_avoidance`：增删全局回避；
- `set_consumption_preference`：设置受控消费偏好；
- `set_creator_affinity`：设置允许列表内的创作者亲和度；
- `add_scene_avoidance`：增加只作用于一个合法场景的回避。

每个操作必须引用至少一项非 `profile_summary` 的实质证据。附加业务规则：

1. 负向兴趣变化必须引用聚合负反馈或用户明确请求。
2. 降低已有创作者亲和度同样必须有聚合负反馈或用户明确请求，不能从沉默推断。
3. 全局回避的增加和删除必须引用用户明确请求。
4. 场景负反馈只能写 `add_scene_avoidance`，不能转为全局回避或长期负向兴趣。
5. 消费偏好必须来自聚合行为或用户明确请求。
6. 证据引用、画像 ID/版本、提示词、场景、创作者、生成时间和有效期必须与原请求完全绑定。

## 确定性合并

合法补丁只应用到 Profile v3 的副本：

- 长期权重限幅到 `0～1`，再用现有 `composeInterestWeights` 合成有效权重；
- 手动覆盖始终具有最高优先级，Hermes 不能修改 `manual_overrides`；
- 场景回避保存到 `profile_metadata.curator_scene_avoidance`，不污染全局 `avoidance`；
- 每个字段变化记录受控路径、变更前值、变更后值、证据和补丁 ID；
- 相同补丁 ID 重复应用为 `already_applied`，不会二次累加；
- 画像在补丁后发生新变化时，旧审计记录不得覆盖新状态；
- 撤销后必须回到补丁前画像版本；原始结构化补丁可在相同基础版本上重放。

画像版本包含策展员能读取或修改的结构化字段和场景回避，但不包含补丁 ID 与审计列表，避免写审计记录制造版本循环。

## 影子模式与通用采用闸门

请求固定为：

```json
{
  "execution_mode": "shadow",
  "formal_refresh_allowed": false
}
```

`resolveProfileCuratorReview` 无论质量闸门结果如何都只返回内存预览，并固定
`writes_formal_profile:false`。该模块没有正式画像写入命令。

受控质量评价只有在以下五项同时满足时才显示 `approved_preview`：

1. 当前部署所需的真实授权证据和基线已准备；
2. 规则基线和候选方案使用同一评价集；
3. 候选分数不低于 `0.80`；
4. 候选比规则基线至少提高 `0.10`；
5. 产品负责人明确批准正式采用。

`data/evaluation/profile-curator-golden-set.json` 是合成聚合证据的工程反例集，只用于验证契约和评价工具。其规则基线 `0.3333` 与受控理想补丁 `1.0` 不能替代真实授权证据、真实画像验收或产品批准。

### 当前生产连接

TASK-014 Phase E 已负责从授权后的真实行为证据生成完整初始画像；本模块继续
负责后续增量维护，不替代 Phase E。`ProductionRuntime` 已接入
`buildProfileCuratorRequest` 和 `resolveProfileCuratorReview`，但独立 CLI 仍固定
`writes_formal_profile:false`。正式提交必须由生产控制器核对画像基础版本、
部署闸门、产品批准和私有快照；任一条件不满足都保留现有画像。

## 失败与降级

画像漂移、请求过期、未来时间、结果过期、证据不匹配、词表外字段、Hermes 超时或非法输出均返回：

- `accepted:false`
- `source:"existing_profile_fallback"`
- `fallback_action:"keep_existing_profile"`
- `writes_formal_profile:false`

失败不会产生审计副作用，也不会修改调用方传入的画像。

## 工具入口

```bash
# 构建最小请求
node tools/profile-curator-cli.mjs prepare --input-file <input.json>

# 校验并生成影子预览
node tools/profile-curator-cli.mjs resolve \
  --request-file <request.json> \
  --profile-file <profile.json> \
  --output-file <hermes-output.json>

# 评价 Hermes 补丁或确定性规则基线
node tools/profile-curator-cli.mjs evaluate \
  --golden-file data/evaluation/profile-curator-golden-set.json \
  --prediction-file <hermes-output.json>
node tools/profile-curator-cli.mjs evaluate \
  --golden-file data/evaluation/profile-curator-golden-set.json \
  --baseline

# 对影子预览执行撤销验证
node tools/profile-curator-cli.mjs revert \
  --profile-file <resolved.json> \
  --audit-file <resolved.json>
```

所有命令只读取显式文件并向 stdout 输出一行 JSON，不写正式画像、反馈状态或 Hermes 账本。
