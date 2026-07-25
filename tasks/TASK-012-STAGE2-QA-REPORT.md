# TASK-012 阶段 2 QA 报告

日期：2026-07-24

范围：Hermes 五类节点契约、运行时校验、隐私闸门、确定性降级和实机冒烟入口。

## 结论

阶段 2 代码与自动化 QA 通过，没有未处理的 P0/P1 缺陷。五类契约均有严格 JSON Schema、跨字段语义校验和确定性降级；非法、缺字段、词表外、画像越限、候选集外、快照不一致、伪造 runtime 和提示词版本漂移都会在产生业务副作用前被拒绝。

本结论不代表真实 Hermes 已经接入四个角色，也不代表阶段 3 的自然语言场景编译已经实现。2026-07-24 产品负责人已确认 Hermes 阶段 2 实机验收通过。

## 第二轮复审发现与修复

### 1. 外部输出可能冒充内部降级器

初版 Schema 同时允许 `runtime: hermes` 和 `runtime: deterministic`，但接收接口没有绑定调用来源。恶意或错误输出可以声称自己是确定性降级，从而让空内容补丁或空画像补丁通过。

修复：所有 `resolve*` 外部接收接口强制 `expectedRuntime: hermes`，并支持调用方绑定 `expectedPromptVersion`。内部降级结果单独使用普通校验验证，Hermes 无法获得内部降级特权。

### 2. Schema 只做了浅冻结

初版顶层对象不可修改，但嵌套枚举和属性仍可被同进程代码改写，可能造成运行时校验边界漂移。

修复：所有公开契约 Schema 递归冻结；专项测试验证嵌套属性不可变。

### 3. 降级器过度信任调用方证据引用

初版降级器会直接复制调用方传入的 `evidenceRefs`。虽然调用方属于可信代码，但损坏引用可能让降级结果本身再次失效，或把不应持久化的字段带进结果。

修复：证据引用必须满足白名单字段、引用 ID、来源类型、版本、时间和隐私检查；否则改用内部 `deterministic_rule` 引用。校验错误只保留路径和错误码，并限制长度。

## 关键反例

- 缺少共同元数据或契约字段；
- 顶层和嵌套额外字段；
- 内容、画像和场景中的词表外值；
- 画像单次兴趣调整超过 `0.09`；
- 全局/场景作用域混用；
- SceneSpec 时长倒置、软硬偏好冲突、排名权重不等于 1；
- FinalSelection 没有权威候选上下文、候选集外、重复选择、超过三个或快照哈希不一致；
- 外部输出伪造 `runtime: deterministic`；
- 调用结果使用过期提示词版本；
- 密钥、Cookie、完整观看历史和敏感属性推断字段；
- 损坏 RecommendationState 携带非法派生状态。

## 自动化证据

```text
node tools/hermes-contract-smoke.mjs
npm run test:task012-stage2
npm test
npm run test:coverage
```

结果：

- 冒烟七项检查全部为 `true`。
- 阶段 2 专项 `11/11` 通过。
- 全量 `223/223` 通过，13 个 suite、0 失败。
- 总行覆盖率 `94.50%`；契约 Schema `100%`、降级器 `93.69%`、运行时校验器 `84.46%`、专项测试文件 `100%`。

专项测试和冒烟不读取真实画像、观看历史、密钥或正式账本，不写入 `data/`。

## 未验证事项

- 真实 Hermes 会话是否能正确理解五类契约和稳定错误码。
- Hermes Skill 或未来模型接口是否接受当前严格 JSON Schema。
- 阶段 3～6 的实际提示词版本、延迟、成本和质量收益。
- RecommendationState 的持久化权限和 LangGraph 暂停恢复；阶段 7 才接入。

## Hermes 实机步骤

在 `/Users/mac/Documents/bilibili-curator-agent-next`、分支 `codex/hermes-deep-architecture` 执行：

```bash
node tools/hermes-contract-smoke.mjs
npm run test:task012-stage2
```

冒烟 JSON 的 `passed` 和七项 `checks` 必须全部为 `true`，专项测试必须全部通过。确认命令没有要求真实密钥或个人数据，也没有修改 `data/`、正式反馈状态或正式 Hermes 账本。完整解释见 `docs/HERMES_SKILL_INTEGRATION.md`。
