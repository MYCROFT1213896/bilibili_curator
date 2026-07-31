# TASK-022-E 活动导入图与保留白名单

生成日期：2026-07-31。

## 结论

`tools/curator-host-cli.mjs` 与独立硬资格入口 `src/recommendation-core/eligibility.mjs` 的传递
导入图共有 34 个活动模块、80 条相对导入边、0 个冻结依赖违规。TASK-022-F 只能删除不在下列
活动白名单中的目标；如果后续图发生变化，必须重新生成并先通过断言。

完整机器可读关系图由以下命令确定性生成：

```bash
npm run check:host-imports -- --details
```

普通 CI 闸门仍使用：

```bash
npm run check:host-imports
```

## 图入口

- `tools/curator-host-cli.mjs`
- `src/recommendation-core/eligibility.mjs`

Skill 不是 JavaScript 模块，因此不进入静态 import 边；其活动工具边由 `manifest.json` 和包检查器
单独约束为唯一的 `node tools/curator-host-cli.mjs`。包检查会拒绝旧 CLI、直接状态访问和凭据提取。

## 活动保留白名单

```text
src/data-collection/bilibili-api-client.mjs
src/data-collection/category-mapping.mjs
src/data-collection/rule-based-tagger.mjs
src/data-collection/video-availability.mjs
src/hermes-contracts/fallbacks.mjs
src/hermes-contracts/index.mjs
src/hermes-contracts/schemas.mjs
src/hermes-contracts/validators.mjs
src/host/behavior-store.mjs
src/host/content-store.mjs
src/host/doctor.mjs
src/host/errors.mjs
src/host/feedback-ledger.mjs
src/host/index.mjs
src/host/maintenance-store.mjs
src/host/profile-store.mjs
src/host/public-content-collector.mjs
src/host/queue-store.mjs
src/host/recommend-store.mjs
src/host/scene-store.mjs
src/host/settings-store.mjs
src/host/state-store.mjs
src/profile-minimal/factual-summary.mjs
src/profile-minimal/index.mjs
src/profile-minimal/profile-schema.mjs
src/profile-minimal/prompt.mjs
src/profile-minimal/render.mjs
src/recommendation-core/eligibility.mjs
src/recommendation-core/schema.mjs
src/recommendation-core/taxonomy.mjs
src/scene-compiler/index.mjs
src/scene-compiler/scene-compiler.mjs
src/user-memory/watch-history-parser.mjs
tools/curator-host-cli.mjs
```

## 冻结阻断清单

以下文件或目录一旦重新进入传递图，命令必须以 `HOST_FROZEN_IMPORT_DETECTED` 失败：

```text
src/recommendation-core/recommender.mjs
src/recommendation-core/taxonomy-hierarchy.mjs
src/user-memory/taste-profiles.mjs
src/user-memory/profile-schema.mjs
src/production-runtime/
src/joint-curation/
src/profile-curator/
src/profile-agent/
src/profile-compat/
src/profile-versioning/
```

其中 `src/recommendation-core/taxonomy.mjs` 是基础枚举与硬契约校验依赖，明确保留；不能用
`taxonomy*` 通配删除。本文不授权删除任何文件，实际分批删除仍只属于 TASK-022-F。
