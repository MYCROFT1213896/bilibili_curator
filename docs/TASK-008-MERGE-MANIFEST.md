# TASK-008 分支合并清单

> 生成日期：2026-07-22  
> 目标分支：`new_idea_0721`  
> 合入分支：`main`  
> 共同祖先：`e7eb1656a753aa2402db71d644f9b4bd060f5308`

## 1. 判读原则

`git diff new_idea_0721..main --stat` 只表示两个分支当前端点的文件状态差异，不能单独用来判断某个文件是被 `new_idea_0721` 删除，还是在分叉后由 `main` 新增。

本次处置依据以下三类证据：

1. `git diff <merge-base>..main`：主分支分叉后的新增和修改；
2. `git diff <merge-base>..new_idea_0721`：实验分支分叉后的新增和修改；
3. `git merge-tree <merge-base> main new_idea_0721`：三方合并预演及真实冲突。

双点差异概览为 52 个文件、`+5404/-2971`。其中 `src/user-memory/`、taxonomy hierarchy、taste profiles、weekly refresh 及其测试在共同祖先中不存在，是 `main` 分叉后新增内容，不是实验分支主动删除。

## 2. 逐类文件处置

### A. `main` 分叉后新增：全部带入

| 文件或目录 | 处置 | 验证方式 |
|---|---|---|
| `src/user-memory/`（profile builder/store、feedback applier、taste profiles 等） | 恢复为 `main` 当前版本 | 相关单元测试通过 |
| `src/taxonomy/taxonomy-hierarchy.mjs` | 带入 | taxonomy hierarchy 测试通过 |
| `scripts/weekly-profile-refresh.mjs` | 带入 | weekly refresh 测试通过 |
| `scripts/generate-taxonomy-embeddings.mjs` | 带入 | taxonomy embedding 测试通过 |
| TASK-005/006 新增测试与夹具 | 带入 | 全量测试达到 189/189 |
| `docs/specs/USER_PROFILE_SCHEMA.md` 等 TASK-005/006 文档 | 带入 | 文件存在且链接有效 |
| `tools/profile-visualizer.mjs` 及相关依赖 | 带入 | 不在 TASK-008 中删除 |

### B. `new_idea_0721` 独有：保留或替换

| 文件或目录 | 处置 | 说明 |
|---|---|---|
| `docs/HARNESS_ARCHITECTURE.md` | 保留并按复审方案更新 | TASK-008 架构事实入口 |
| `docs/TASK-008-CODEX-ARCHITECTURE-REVIEW.md` | 保留 | 历史审核意见，不作为运行时规格 |
| `tasks/approved/TASK-008-挽具架构落地实施.md` | 保留并转入实施状态 | 采用技术复审修订版 |
| TASK-008/009/010 历史任务卡 | 保留历史记录，旧卡标为被 TASK-008 合并/替代 | 不形成并行活动任务 |
| `src/shadow-comparison/path-b-pipeline.mjs` | 原型废弃并重写 | 固定新鲜度、重复硬约束和模拟 Hermes 不得进入正式实验 |
| `src/shadow-comparison/shadow-logger.mjs` | 原型废弃并重写 | 正式实现改用不可变请求快照和 append-only 事件 |
| `data/shadow-comparison/sample.json` | 只保留为历史样例或删除 | 不能计入正式实验数据 |

### C. 双方修改：手工合并

| 文件 | 冲突/差异 | 处置策略 |
|---|---|---|
| `src/recommendation-core/recommender.mjs` | 双方均修改 | 先采用 `main` 的完整 Path A 和 TASK-006 能力，再以共享纯函数和独立门面实现正式 Path B；原型代码不得覆盖 Path A |
| `docs/STATUS.md` | 双方均修改 | 保留 TASK-005/006 已完成事实，同时补充 TASK-008 实施状态；移除“立即废弃打分引擎”等过时说法 |
| `tasks/completed/TASK-005-用户画像构建与维护.md` | 双方均新增且内容不同 | 采用 `main` 已验收完成版本，保留 TASK-008 所需历史事实但不回退状态 |
| `.gitignore`、`package.json`、`package-lock.json`、`README.md`、`docs/ARCHITECTURE.md`、`docs/PRIVACY.md` | 以 `main` 为主体，按 TASK-008 增量补充 | 不删除 TASK-005/006 依赖与说明 |

## 3. 合并后硬性验证

合并提交形成前必须满足：

- `src/user-memory/`、taxonomy hierarchy、taste profiles、weekly refresh 文件完整；
- TASK-005/006 的测试、数据结构和依赖完整；
- `npm test` 达到 189/189；
- Path A 的资格规则、权重和排序行为未被原型 Path B 覆盖；
- 当前有效 TASK-008 文档仍位于任务工作台，旧设计卡不再是活动任务；
- 正式实验数据目录不包含原型样例或测试适配器输出。

189 项门槛通过后，才允许进行 Path A 行为特征快照与后续 TASK-008 编码。

## 4. 实际合并结果

- 合并提交：`c7036a5`（`Merge main into new_idea_0721 for TASK-008 baseline`）
- 三方冲突：`docs/STATUS.md`、`src/recommendation-core/recommender.mjs` 的并行增量，以及 TASK-005 任务卡的 rename/add 差异；均按本清单处理。
- 完整性检查：user-memory、taxonomy hierarchy、taste profiles、weekly refresh 及测试文件全部存在。
- 回归门槛：2026-07-22 执行 `npm test`，结果 189/189 通过。
- 后续冻结：`tests/task-008-path-a-freeze.test.mjs` 固定 12 组 Top-5/分数/eligible 数量，并覆盖七类资格拒绝和正常通过样本。
