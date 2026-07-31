# TASK-022-F 冻结代码分批删除证据

日期：2026-07-31  
分支：`codex/task-022-host-architecture`  
起点提交：`c7ccfcd feat: complete TASK-022-E maintenance and skill`

## 删除前置

- 022-E 活动导入图：34 个模块、80 条边、0 个冻结依赖；精确白名单见
  [`TASK-022E-ACTIVE-IMPORTS.md`](TASK-022E-ACTIVE-IMPORTS.md)。
- 删除前工作树干净，所有删除均在 Git 分支上可精确恢复。
- `src/recommendation-core/taxonomy.mjs` 与 `tests/taxonomy-schema.test.mjs` 是明确保留项；
  不使用 `taxonomy*` 通配删除。
- 任一批宿主加载或专项测试失败即停止后续批次，先从 Git 精确恢复该批文件并修复依赖。

## 第一批：旧 CLI、旧 API 与六节点 ProductionRuntime

删除前精确文件清单：

```text
config/production-runtime-version.json
src/api/index.mjs
src/api/recommendation-service.mjs
src/api/request-store.mjs
src/api/server.mjs
src/production-runtime/adapters.mjs
src/production-runtime/deployment-gate.mjs
src/production-runtime/doctor.mjs
src/production-runtime/index.mjs
src/production-runtime/runtime.mjs
src/production-runtime/state-store.mjs
src/production-runtime/versioning.mjs
tests/task-013-production-runtime.test.mjs
tests/task-018-recommendation-api.test.mjs
tools/curator-api.mjs
tools/curator-runtime-cli.mjs
```

同时从 `package.json` 删除只指向上述入口的 `recommend`、`serve`、`runtime` 与
`test:task013` 脚本。仓库不存在单独命名的 runtime/API smoke 文件；对应旧专项测试已列入清单。

执行结果：活动导入图仍为 34 个模块、80 条边、0 个冻结依赖；022-A～E 合并专项
48/48 通过；正式宿主 doctor 仍为 `ready_022e`。第一批通过，未触发恢复。

## 第二批：旧语义画像、软打分与六通道召回

删除前精确文件清单：

```text
config/data-authorization.template.json
data/evaluation/profile-curator-golden-set.json
scripts/update-content-pool.mjs
src/data-collection/content-pool-builder.mjs
src/data-collection/multi-scene-pre-filter.mjs
src/data-collection/profile-based-planner.mjs
src/data-collection/scene-aware-filter.mjs
src/data-collection/strict-scene-supply.mjs
src/data-readiness/authorization.mjs
src/data-readiness/behavior-evidence.mjs
src/data-readiness/evidence-filter.mjs
src/data-readiness/evidence-store.mjs
src/data-readiness/index.mjs
src/data-readiness/profile-adjudication.mjs
src/data-readiness/profile-initializer.mjs
src/data-readiness/profile-preview.mjs
src/data-readiness/profile-settings.mjs
src/harness/event-service.mjs
src/harness/profile-summary.mjs
src/harness/request-ledger.mjs
src/harness/state-store.mjs
src/joint-curation/index.mjs
src/joint-curation/joint-curation.mjs
src/joint-curation/metrics.mjs
src/profile-curator/evaluation.mjs
src/profile-curator/index.mjs
src/profile-curator/profile-curator.mjs
src/recommendation-core/recommender.mjs
src/recommendation-core/taxonomy-hierarchy.mjs
src/user-memory/feedback-applier.mjs
src/user-memory/profile-schema.mjs
src/user-memory/profile-store.mjs
src/user-memory/taste-profiles.mjs
tests/feedback-applier.test.mjs
tests/fixtures/task-012-stage5-profile-curator-input.json
tests/integration.test.mjs
tests/multi-scene-pre-filter.test.mjs
tests/pool-builder.test.mjs
tests/profile-planner.test.mjs
tests/profile-store.test.mjs
tests/recommender.test.mjs
tests/scene-aware-filter.test.mjs
tests/strict-scene-supply.test.mjs
tests/task-008-path-a-freeze.test.mjs
tests/task-012-stage5-profile-curator.test.mjs
tests/task-012-stage6-joint-curation.test.mjs
tests/task-014-data-readiness.test.mjs
tests/task-014-phase-e-filter.test.mjs
tests/task-014-profile-initializer.test.mjs
tests/task-014-profile-settings.test.mjs
tests/taste-profiles.test.mjs
tests/taxonomy-hierarchy.test.mjs
tests/update-script.test.mjs
tests/user-memory-schema.test.mjs
tools/data-readiness-cli.mjs
tools/joint-curation-cli.mjs
tools/joint-curation-smoke.mjs
tools/profile-adjudication-cli.mjs
tools/profile-curator-cli.mjs
tools/profile-curator-smoke.mjs
tools/profile-preview-cli.mjs
tools/profile-settings-server.mjs
tools/strict-supply-diagnostics.mjs
tools/support/joint-curation-controlled-fixture.mjs
```

同时删除 `package.json` 中只指向上述入口的旧脚本。保留的场景编译和内容复审测试/smoke
改为直接导入 `eligibility.mjs`；022-A 边界测试改为断言冻结文件已物理删除。

执行结果：保留的场景编译、内容复审与 taxonomy/宿主专项 34/34 通过；删除后的全量测试
136/136 通过；活动导入图仍为 34 个模块、80 条边、0 个冻结依赖。第二批通过，未触发恢复。

## 第三批：Phase C-2 与 TASK-019-B 残留

删除前精确文件清单：空。

原因不是遗漏删除，而是当前分支基于干净主线，TASK-019-B / Phase C-2 可执行实验层从未整体迁入。
对废弃实验提交 `55244ba` 的新增可执行文件与当前 `git ls-files` 取交集，只得到以下五个批准保留项：

```text
src/profile-minimal/factual-summary.mjs
src/profile-minimal/index.mjs
src/profile-minimal/profile-schema.mjs
src/profile-minimal/prompt.mjs
src/profile-minimal/render.mjs
```

其中四个正式文件已在 022-A 按 SHA-256 manifest 迁移，`index.mjs` 是当前分支重建的白名单出口。
已知实验目录 `curator-agent`、`decision-provider`、`deterministic-services`、`profile-agent`、
`profile-analysis`、`profile-compat`、`profile-versioning`，以及五个 Phase C-2 minimal-profile 文件、
对应工具/测试/UI/config 均不存在。历史任务卡和诊断文档继续作为决策证据保留，不冒充可执行残留。

执行结果：新增零残留专项确认上述路径全部不存在，且 `src/profile-minimal/` 精确只含五个批准文件。

## 最终验证

- `npm run test:task022f`：3/3，通过物理删除、所有保留 MJS 相对 import 可解析、实验层零残留；
- `npm run check:host-imports -- --details`：34 个模块、80 条边、0 个冻结依赖；
- `npm test`：139/139；
- Stage 2 Hermes 契约、Stage 3 场景编译、Stage 4 内容复审 smoke 全部通过；
- `node tools/hermes-skill-manager.mjs --help` 正常加载且只公开受控安装/cron 管理动作；
- 022-E 已通过的 Skill Creator 校验仍有效，022-F 未修改 Skill 文件；本轮复跑受系统 Python 缺少
  `PyYAML` 限制，未为此安装系统依赖；
- `curator-host-cli doctor run`：`ready_022e`；
- `taxonomy.mjs` 与 `tests/taxonomy-schema.test.mjs` 均存在；所有删除均可从起点提交 `c7ccfcd`
  按精确路径恢复。
