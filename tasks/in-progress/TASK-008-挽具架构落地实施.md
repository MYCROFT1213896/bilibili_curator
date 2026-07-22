# 任务卡：挽具架构落地实施 — 配件接口 + 影子对比 + 画像拆分 + 模块拆除

**任务编号**：TASK-008
**任务标题**：挽具架构落地实施（合并原 TASK-008/009/010）
**状态**：IN_PROGRESS
**当前负责人**：ChatGPT（开发工程师）
**创建日期**：2026-07-22
**合并日期**：2026-07-22
**上游依据**：三方独立评估完成 + 产品负责人拍板决议（马车配件三原则 + 废弃打分引擎加权部分）

---

## ⚠️ 角色分工（产品负责人指定，不可混淆）

| 角色 | Agent | 职责范围 | 不做什么 |
|------|-------|----------|----------|
| **技术负责人** | Claude Code | 技术方案审核、代码审查、QA 验收 | ❌ 不写实现代码、不跑影子测试 |
| **开发工程师** | ChatGPT | 所有代码实现、单元测试、影子对比搭建与执行、实施报告 | ❌ 不自行宣布验收通过 |
| **QA Agent** | Kimi-K3 | 独立测试验证、成功标准检查 | ❌ 不修改代码 |
| **产品经理** | Hermes | 进度追踪、需求澄清、大白话翻译 | ❌ 不参与技术方案和代码实现 |

---

## 合并说明

本任务卡合并原 TASK-008（挽具架构可行性评估）、TASK-009（配件接口设计与影子对比方案）、TASK-010（画像拆分 + 打分引擎废弃 + 模块拆除）。

**合并原因**：
- TASK-008 的评估工作已完成，三方评估结论和产品负责人拍板决议已沉淀到本卡的产品定义中
- TASK-009 的设计工作已完成，设计物已写入 `docs/HARNESS_ARCHITECTURE.md`
- TASK-010 的技术方案已批准，是实际实施的执行卡
- 三者本质是一条决策链（评估 → 设计 → 实施），合并后避免跨卡追踪，交技术负责人统一执行

**已完成的阶段性成果（不重复执行）**：
- ✅ 三方独立评估（Claude / ChatGPT / Kimi-K3）— 见 `docs/HARNESS_ARCHITECTURE.md` 附录
- ✅ 配件清单与接口契约设计 — 见 `docs/HARNESS_ARCHITECTURE.md` § 1
- ✅ 影子对比方案设计 — 见 `docs/HARNESS_ARCHITECTURE.md` § 2
- ✅ 模块处置计划设计 — 见 `docs/HARNESS_ARCHITECTURE.md` § 3
- ✅ TASK-009 已完成的验证结论：反馈状态机不可替、画像摘要可替、打分引擎需影子对比

---

## 产品定义

### 上游已拍板决议（不可推翻）

以下决议由产品负责人在 2026-07-22 拍板，本任务卡只执行，不重新讨论：

1. **马车配件三原则**：
   - 马能做的不造配件（对话、场景理解、记忆摘要、定时、终选）
   - 马做不到的才造配件（B站采集、批量标注、精确状态机、完整画像存储）
   - 配件的复杂度必须用推荐效果来换

2. **产品方向：打分引擎加权部分由 Hermes 终选替代**（基于验证结论："假阳性"风险）

   > ⚠️ **实施澄清**（技术负责人 2026-07-22 复审）：此决议确定产品方向，不是立即删除。结合决议 6（影子对比先行），正确实施顺序为：完整保留旧引擎 → 新增 Path B → 影子对比收集证据 → 证据确认后执行废弃。影子对比期间旧引擎作为基线和降级路径，禁止修改或删除。

3. **保留的配件清单**（7 个）：
   - B站采集 + 内容池
   - 规则标注（rule-based-tagger）
   - LLM 批量标注（llm-enricher）
   - 词表（taxonomy）
   - 硬约束过滤 + 多样化召回（从 recommender.mjs 中拆出保留）
   - 反馈状态机（不可替代，保留结构化存储）
   - 完整画像存储（外部 JSON）

4. **待裁决模块**（全部推迟到影子对比后）：
   - profile-visualizer（存在，推迟到影子对比后拆）
   - scheduler + schedule-daily-update.sh（存在，推迟到影子对比后拆）
   - weekly-profile-refresh（由 `main` 分叉后实现并已纳入基线，本次实验前不得删除）

5. **画像拆分方案**：
   - 完整画像：留外部存储（data/user-profiles.json）
   - 画像摘要：200-400 字，进 Hermes memory，供终选使用
   - memory 是"语义投影"，不是业务真相源

6. **影子对比是执行的前置条件**：先影子验证，证据驱动删除

### 用户问题

当前推荐系统在 Hermes 之外重复建设了一套平行系统。已拍板方向：把 Hermes 做不到的保留为轻量配件，Hermes 做得到的交回 Hermes。现在需要技术负责人执行落地。

### 为什么值得解决

- 7 个配件中有 3 个模块确认与 Hermes 原生能力重叠，拆除可降低维护成本
- 打分引擎的 5 维加权打分从未被真实推荐效果验证，通过影子对比获取证据
- 画像摘要可替代完整画像用于终选（已验证相关系数 ≥ 0.912）

### 使用场景

每次用户请求推荐时：
1. 工具接口 `prepare_recommendation` 内部完成：读画像 → 硬约束过滤 → 简化排序 → 输出 Top-10 候选 + Path A 基线 Top-1
2. Hermes 在自己的会话中读取候选 + memory 画像摘要 → 终选 1 个 → 附推荐理由
3. Hermes 将选择结果回写 `record_selection` 接口
4. 影子对比期：工具自动记录 Path A 基线和 Path B 结果到日志，供后续裁决

### 本次范围

**两个阶段依序推进**：

#### 阶段 A：确定性工具开发（开发工程师负责）

开发工程师在仓库内完成所有确定性工具，不需要真实 Hermes 可调用：

1. **画像摘要纯函数**：实现 `generateProfileSummary(profile): string`，完整画像 → 200-400 字摘要
2. **门面接口 `prepare_recommendation`**：封装内部 7 个模块（读画像、读反馈状态、硬约束过滤、简化排序、多样化召回、生成基线 Top-1），对外输出结构化 JSON
3. **记录接口 `record_selection`**：记录 Hermes 选择（含 request_id、video_id、推荐理由），验证所选视频属于本次候选集
4. **反馈接口 `record_feedback`**：记录用户行为（接受/换一个/like/dislike），内部调用反馈状态机
5. **影子日志**：`prepare_recommendation` 自动记录 Path A 基线到影子日志目录
6. **自动测试**：schema 校验、边界条件、超时降级、非法输入、端到端链路

> ⚠️ 此阶段可使用测试适配器验证接口闭环，但测试数据不得计入真实影子样本。

#### 阶段 B：真实 Hermes 集成与观察（需产品负责人参与）

工具就绪后，在真实 Hermes 环境中集成：

1. Hermes Skill 调用 `prepare_recommendation` 获取候选
2. Hermes 使用当前对话上下文 + memory 画像摘要 + 候选信息做终选（终选发生在 Hermes 会话层，不在 Node.js 内部）
3. Hermes 将选择回写 `record_selection`
4. 用户反馈通过 Hermes 对话触发 `record_feedback`
5. Hermes 超时 / 输出不合格 / 选择候选外 ID → 降级展示 Path A 基线 Top-1
6. 收集 20-30 次真实推荐数据（约 2-4 周），用户结果来自产品负责人实际使用

#### 关键约束

- ⛔ **打分引擎全程保留**：Path A（旧 5 维加权打分）在整个影子对比期间作为基线和降级路径，禁止修改、删除、重构。"废弃打分引擎"是待验证假设，不是实施前提
- ⛔ **本次不拆模块**：profile-visualizer、scheduler 推迟到影子对比裁决后
- ⛔ **终选在 Hermes 会话层**：`callHermesForSelection()` 当前是桩代码，但正确方案不是在 Node.js 内接 LLM，而是由真实 Hermes 通过 Skill 调用工具接口。开发工程师不需要在阶段 A 实现 Hermes 终选

### 明确不做

- ❌ 不在阶段 A 删除旧打分引擎（影子对比的基线和降级路径）
- ❌ 不在 Node.js 内部用 `llm-client.mjs` 模拟 Hermes 终选（那不是 Hermes）
- ❌ 不做画像数据迁移（只新增摘要生成，不动现有数据）
- ❌ 不删除硬约束过滤（保留为工具）
- ❌ 不删除多样化召回（保留为工具）
- ❌ 不重新讨论已拍板的产品方向决议
- ❌ 产品经理不做影子对比实施验证（技术负责人审核方案，开发工程师执行）
- ⛔ 本次不拆除重叠模块（产品负责人决定：等影子对比验证通过后再拆）

### 成功标准

**阶段 A 完成标准**（开发工程师交付、技术负责人审核）：

1. `generateProfileSummary` 可生成 200-400 字摘要，与完整画像 Top-5 主题排序一致性 > 0.8
2. `prepare_recommendation` 输出结构化 JSON：含 request_id、scene、profile_summary、Top-10 candidates、Path A baseline、warnings
3. `record_selection` 可记录选择，拒绝候选集之外的 video_id
4. `record_feedback` 可记录用户行为，反馈状态机幂等性保持
5. Path A 旧链路完整可运行，所有现有测试继续通过
6. 影子日志自动记录 Path A 基线到 `data/shadow-comparison/`
7. 自动测试覆盖：schema 校验、边界条件、超时降级、非法输入

**阶段 B 完成标准**（需产品负责人实际使用）：

1. Hermes Skill 可调用 `prepare_recommendation` 并完成终选
2. 影子对比跑完 20-30 次真实推荐（用户结果来自实际使用，非脚本模拟）
3. 影子对比结论明确，技术负责人提交数据+建议，供产品负责人裁决
4. Hermes 降级（超时/不合格/候选外ID）回退 Path A Top-1 至少验证 1 次

> ⚠️ **影子对比局限性**：隐藏记录 Path B 无法直接计算 Path B 的真实用户接受率。可测量的指标包括：两路径是否选中同一视频、Path B 选择是否落在 Path A Top-5 内、输出合法性、延迟和成本。若需比较真实推荐质量，建议产品负责人考虑交替展示或盲测方案（需另行批准）。

### 自动反馈

- 画像摘要由工具纯函数生成，随 `prepare_recommendation` 返回给 Hermes
- Hermes 自行决定是否同步到 memory（memory 写入失败不阻塞推荐）
- 用户行为（接受/换一个/like/dislike）通过 `record_feedback` 记录到反馈状态机

### 隐私边界

- 影子日志只存公开视频元信息（videoId, title, topics, duration）
- 不存用户真实身份信息
- 不存 B站账号/Cookie/UID
- 文件权限 0600，gitignored
- memory 摘要遵循 `docs/PRIVACY.md`：外部 Agent 的记忆摘要只能作为冷启动辅助，不能成为核心依赖

### 需要产品负责人决定的事项

> 以下事项 2026-07-22 已确认：
> - [x] 批准进入实施
> - [x] 角色分工：Claude Code 方案审核，ChatGPT 代码实现 + 影子测试
> - [x] 模块拆除推迟到影子对比验证通过后

剩余待裁决（影子对比完成后）：

1. 影子对比跑完后的最终裁决（由技术负责人提交数据 + 建议，产品负责人拍板）
2. 若影子对比结论与"废弃加权打分"的预设方向矛盾，是否回退
3. 2 个重叠模块是否批准拆除
4. 是否采用交替展示或盲测方案以获取 Path B 真实接受率（见成功标准中的影子对比局限性说明）

---

## 技术方案

> 技术方案基于 `docs/HARNESS_ARCHITECTURE.md`（定稿设计）+ 开发工程师审阅反馈（`docs/TASK-008-CODEX-ARCHITECTURE-REVIEW.md`）+ 技术负责人复审，重新设计。

### 架构核心变更：门面接口模式

7 个内部模块继续作为代码库内部实现。但对 Hermes Skill 只暴露 3-4 个业务门面接口，Skill 不需要了解内部模块的调用顺序、数据 schema 和降级关系。

```
  7 个内部模块（工具内部实现）          3-4 个业务接口（Skill 公共接口）
  ┌──────────────────────────┐      ┌─────────────────────────────┐
  │ B站采集 + 内容池           │      │                             │
  │ 规则标注                  │      │  prepare_recommendation     │
  │ LLM 批量标注              │ ──→  │  record_selection           │
  │ 词表                     │      │  record_feedback            │
  │ 硬约束过滤 + 多样化召回     │      │  refresh_pool (定时)        │
  │ 反馈状态机                │      │                             │
  │ 完整画像存储              │      └─────────────────────────────┘
  └──────────────────────────┘                  │
                                                ▼
                                          Hermes Skill
                                        （薄编排层）
```

### 推荐链路（影子对比期）

```
                      prepare_recommendation 内部
                              │
          ┌───────────────────┼───────────────────┐
          ▼                                        ▼
      Path A（基线）                           Path B（候选）
      旧5维加权打分                            硬约束 → 简化排序
      全程保留不动                             → Top-10 候选
          │                                        │
          ▼                                        ▼
    baseline.top1                            candidates[10]
    baseline.score                           + profile_summary
    baseline.breakdown                       + request_id
          │                                        │
          └────────────── 一起返回 ─────────────────┘
                              │
                              ▼
                    Hermes 在会话层终选
                    （不在 Node.js 内部）
                              │
                              ▼
                     record_selection
                     record_feedback
                              │
                              ▼
                       shadow 日志记录
```

### 门面接口契约

#### `prepare_recommendation(sceneId, options?)`

```
输出：
  {
    request_id: "rec_20260722_xxx",       // 唯一请求标识
    scene: { id, name, description },     // 当前场景
    profile_summary: "200-400字摘要...",   // 由 generateProfileSummary 生成
    candidates: [                          // Path B: Top-10 候选
      {
        rank: 1,
        video_id: "BV...",
        title: "...",
        uploader: "...",
        duration_min: 22,
        topics: ["AI", "科技"],
        content_types: ["深度分析"],
        quality_score: 0.72,
        simple_score: 0.68               // sceneFit×0.6 + quality×0.3 + freshness×0.1
      },
      ...
    ],
    baseline: {                           // Path A: 旧引擎 Top-1
      video_id: "BV...",
      score: 0.847,
      breakdown: { user_profile, scene_fit, quality, freshness, novelty }
    },
    warnings: []                          // 异常信息
  }

内部调用链（Skill 不可见）：
  读画像 → 读反馈状态 → 硬约束过滤 → 多样化召回
  → Path A: scoreVideoForScene → Top-1 基线
  → Path B: simplifiedSort → Top-10 候选
  → 生成画像摘要 → 组装输出

降级路径：
  画像文件损坏 → 使用 DEFAULT_USER_PROFILE
  内容池为空  → 返回 warnings + 空候选
  Path A 异常 → baseline 标记 degraded，Path B 正常返回
```

#### `record_selection(selection)`

```
输入：
  {
    request_id: "rec_20260722_xxx",       // 必须匹配 prepare 返回的 ID
    video_id: "BV...",                    // 必须属于本次 candidates
    reason: "结合通勤场景和AI偏好..."      // Hermes 的终选理由
  }

校验：
  - request_id 必须存在且未过期
  - video_id 必须在本次 candidates 列表中（否则拒绝记录并返回 baseline）
  - reason 必须非空

输出：
  { recorded: true, shadow_log_path: "..." }

降级路径：
  video_id 不在候选集 → 拒绝，返回 baseline.video_id 作为降级推荐
```

#### `record_feedback(feedback)`

```
输入：
  {
    request_id: "rec_20260722_xxx",
    action: "like" | "dislike" | "skip" | "not_fit_scene" | "played" | "accepted"
  }

内部调用：
  反馈状态机 applyFeedback / recordRecommendation / recordPlayback
  （幂等、skip 3轮倒计时、like/dislike 加减分）

输出：
  { recorded: true }
```

### 开发任务拆分

#### 阶段 A：确定性工具开发

| # | 内容 | 估算 | 前置依赖 | 执行者 |
|---|------|------|----------|--------|
| A1 | 实现 `generateProfileSummary` 纯函数 + 测试 | 0.5 天 | 无 | ChatGPT |
| A2 | 实现 `prepare_recommendation` 门面接口 + 测试 | 1.5 天 | A1 | ChatGPT |
| A3 | 实现 `record_selection` 接口 + 候选集校验 + 测试 | 0.5 天 | A2 | ChatGPT |
| A4 | 实现/整理 `record_feedback` 接口 + 测试 | 0.5 天 | 无 | ChatGPT |
| A5 | 影子日志自动记录（集成到 prepare_recommendation） | 0.5 天 | A2 | ChatGPT |
| A6 | 端到端测试 + 测试适配器（模拟 Hermes 调用闭环） | 1 天 | A1-A5 | ChatGPT |

**阶段 A 估算**：约 4.5 个开发日

#### 阶段 B：真实 Hermes 集成与观察

| # | 内容 | 估算 | 前置依赖 | 执行者 |
|---|------|------|----------|--------|
| B1 | Hermes Skill 配置（调用 prepare → 终选 → record） | 1 天 | 阶段 A 全部 | 产品负责人 + Hermes |
| B2 | 降级验证（Hermes 超时/不合格/候选外ID → Path A） | 0.5 天 | B1 | ChatGPT |
| B3 | 影子对比执行（20-30 次真实推荐） | 2-4 周 | B1 | 产品负责人实际使用 |
| B4 | 影子对比统计报告 | 0.5 天 | B3 | ChatGPT |

#### 阶段 C：裁决与执行（待阶段 B 完成后）

| # | 内容 | 估算 | 前置依赖 | 执行者 |
|---|------|------|----------|--------|
| C1 | 技术负责人检查数据 + 提交建议 | 0.5 天 | B4 | Claude Code |
| C2 | QA 独立验证 | 0.5 天 | C1 | Kimi-K3 |
| C3 | 产品负责人最终裁决 | — | C2 | 产品负责人 |
| _C4_ | _⛔ 根据裁决执行：废弃/保留打分引擎_ | _1 天_ | _C3_ | _ChatGPT_ |
| _C5_ | _⛔ 拆除 profile-visualizer（如批准）_ | _0.5 天_ | _C3_ | _ChatGPT_ |
| _C6_ | _⛔ 拆除 scheduler（如批准）_ | _0.5 天_ | _C3_ | _ChatGPT_ |

> ⚠️ C4-C6 只在裁决后执行，本次开发不涉及。

### 测试要求

**阶段 A 测试（自动化，开发工程师负责）**：

- 画像摘要：输入 3 个测试画像，输出 200-400 字，Top-5 主题排序一致性 > 0.8
- `prepare_recommendation`：
  - 输出 JSON 结构完整（request_id、candidates、baseline 均存在）
  - candidates 数量 ≤ 10，每条含必需字段
  - baseline 来自旧 5 维打分引擎（验证打分引擎仍正常运行）
  - 内容池为空时返回 warnings + 空候选（不崩溃）
- `record_selection`：
  - 候选内 video_id → 记录成功
  - 候选外 video_id → 拒绝，返回 baseline
  - request_id 不匹配 → 拒绝
  - reason 为空 → 拒绝
- `record_feedback`：
  - 反馈幂等性：10× like = 1× like
  - skip 3 轮倒计时正确递减
  - dislike → 后续 prepare 不再出现该视频
- 现有测试全部通过（Path A 不受影响）
- 影子日志格式正确、可读取、可统计

**阶段 B 测试（Hermes 集成后）**：

- Hermes 终选结果属于本次 Top-10 候选
- 终选结构完整（video_id + 理由）
- 超时 / 输出不合格 / 候选外 ID → 回退 Path A Top-1
- 构造反例验证：改变场景或临时要求时，终选应出现合理变化
- 测试适配器数据与真实 Hermes 日志必须明确区分，桩数据不进正式样本

### 失败降级

| 场景 | 降级方案 |
|------|----------|
| Hermes 终选超时（>30s） | 展示 Path A baseline Top-1 |
| Hermes 输出不合格（无法解析） | 展示 Path A baseline Top-1 |
| Hermes 选择候选外 video_id | 拒绝记录，展示 Path A baseline Top-1 |
| 画像摘要生成失败 | 使用完整画像的 Top-5 主题临时生成 |
| 画像文件损坏 | 使用 DEFAULT_USER_PROFILE |
| 内容池为空 | 返回 warnings，无推荐 |
| Path A 打分引擎异常 | baseline 标记 degraded，Path B 候选正常返回 |
| 影子日志写入失败 | 不阻塞推荐流程，错误计入 errors.log |

### 技术方案批准

- [x] 原技术方案已完成（TASK-009 设计 + TASK-010 方案）
- [x] 已获产品负责人批准
- [x] 开发工程师审阅反馈已采纳（2026-07-22，见变更历史）
- [x] 技术负责人复审通过，技术方案已重写（2026-07-22）

---

## 决策历史

| 日期 | 决策者 | 决策内容 | 原因 |
|------|--------|----------|------|
| 2026-07-22 | 三方评估（Claude/ChatGPT/Kimi-K3） | 挽具架构方向值得推进，但边界需保守 | 独立评估完成 |
| 2026-07-22 | 产品负责人 | 确立马车配件三原则 | 减少重复建设，利用 Hermes 原生能力 |
| 2026-07-22 | 产品负责人 | 批准 7 个配件保留 | 这些是 Hermes 做不到的 |
| 2026-07-22 | 产品负责人 | 批准 3 个模块拆除 | 确认与 Hermes 重叠 |
| 2026-07-22 | 产品负责人 | 决策：废弃打分引擎加权部分，采用 Hermes 终选 | 验证结论支持，Hermes 终选足够好 |
| 2026-07-22 | 产品负责人 | 画像拆分：摘要进 memory，完整数据留外部 | memory 容量限制，语义投影非真相源 |
| 2026-07-22 | 产品负责人 | 影子对比先行，先证据后删除 | 任何删除发生在证据之后 |
| 2026-07-22 | 产品经理（Hermes） | 合并 TASK-008/009/010 为单一实施任务卡 | 三者已是一条决策链，合并避免跨卡追踪 |
| 2026-07-22 | 产品负责人 | 纠正产品经理越界行为：影子对比实施验证交技术负责人 | 产品经理职责是理清思路，不替技术负责人干活 |
| 2026-07-22 | 产品负责人 | 指定角色分工：Claude Code 只管方案审核，ChatGPT 负责所有代码实现和影子测试 | 技术负责人不写实现代码 |
| 2026-07-22 | 产品负责人 | 模块拆除推迟到影子对比验证通过后；本次只做画像拆分 + 打分引擎废弃 + 影子对比 | 先验证，后拆模块 |
| 2026-07-22 | 开发工程师（ChatGPT） | 提交架构审阅反馈：3 条核心建议 | 见 `docs/TASK-008-CODEX-ARCHITECTURE-REVIEW.md` |
| 2026-07-22 | 技术负责人（Claude Code） | 复审采纳开发工程师建议，重写技术方案 | 原方案存在 3 处自相矛盾（见下方变更说明） |

---

## 复盘

（待实施完成后填写）

---

## 最终执行规格（2026-07-22 技术复审修订版）

本节是编码使用的最终规格；与前文旧表述冲突时，以本节为准。

1. 使用共同祖先 `e7eb165` 做三方差异分析；逐文件策略见 `docs/TASK-008-MERGE-MANIFEST.md`。`user-memory` 等文件是 `main` 分叉后新增，不解释为实验分支删除。
2. `main` 以 merge 方式合入，不 rebase。合并后 189/189 是编码硬门槛；TASK-005/006、taxonomy hierarchy、taste profiles、weekly refresh 及测试必须完整。
3. 以 Path A 现有 `checkEligibility` 和 `scoreVideoForScene().eligible` 行为为唯一资格真相源。提取 `evaluateEligibility` 后，A/B 从同一个 eligible snapshot 分叉；Path B 原型的额外主题、类型和时长硬过滤废弃。
4. Path B 正式分数为 `scene_fit × 0.60 + quality × 0.30 + freshness × 0.10`，三个子分均复用 Path A 已测试实现，同一次 prepare 共用 reference time。
5. Path B Top-10 独立产生，不注入 Path A Top-1。prepare 单独返回 Path A Top-1/Top-5，并记录 baseline 是否自然进入 B Top-10 及自然排名。
6. 单一 CLI 命令为 `prepare`、`record-selection`、`record-delivery`、`record-feedback`；内容池刷新继续使用 `update-pool`。stdout 只输出 JSON，诊断写 stderr，记录命令从 JSON stdin 读取。
7. prepare 必须返回 200～400 字画像摘要、共享 eligible count/hash、版本信息、warnings 和降级状态。
8. 请求快照用 `requests/<request_id>.json` 以 `wx`、0600 一次创建；事件用 `events/<request_id>.jsonl` 追加。event_id 幂等，冲突终态拒绝；选择有效期 30 分钟，反馈允许 7 天补录。
9. `record-selection` 不修改生产状态；`record-delivery` 只记录 shown 并调用 `recordRecommendation`；accepted 仅由 opened、played 或明确确认派生。blind_choice 不等于 accepted，隐藏候选不得更新推荐次数或画像。
10. 阶段 B1 为 5 次真实 Hermes 隐藏技术影子，不进入质量裁决；阶段 B2 至少 20 次真实推荐、每场景至少 5 次、至少 10 次有效分歧。20 轮分歧率低于 30% 时自动暂停并提交中期报告。
11. 实验裁决、3 个月保留期和可靠性门槛完全按产品负责人批准的《TASK-008 修复与完整验证计划（技术复审修订版）》执行。仓库不直接调用 LLM，也不修改外部 Hermes Skill。

---

## 变更说明（2026-07-22 技术负责人复审）

本次技术方案重写基于开发工程师审阅反馈（`docs/TASK-008-CODEX-ARCHITECTURE-REVIEW.md`），修正了原方案中的 3 处自相矛盾：

### 变更 1：打分引擎从"立即删除"改为"全程保留"

**原方案问题**：子任务 2 说"移除 5 维加权逻辑"，影子对比又说"同时产出旧规则 Top-1"。删了旧逻辑就没有基线，也没有真实回退路径。

**修正**：产品决议"废弃打分引擎"确定方向，但实施顺序改为：保留旧引擎 → 新增 Path B → 影子对比 → 证据确认后才执行删除。影子对比期间旧引擎冻结，不修改不删除。

### 变更 2：Hermes 终选从"Node.js 内部 LLM 调用"改为"真实 Hermes 会话层"

**原方案问题**：原技术负责人审核建议"复用 llm-client.mjs 接入真实 LLM"，但在 Node.js 里调 OpenAI ≠ Hermes 终选。Hermes 终选包含对话上下文、memory 摘要、用户临时要求——这些 Node.js 内部调用拿不到。

**修正**：分两阶段。阶段 A 开发工程师只做确定性工具（输出结构化候选），不实现 Hermes 终选。阶段 B 由真实 Hermes 在自己的会话中调用工具接口做终选。`callHermesForSelection()` 桩代码不再需要"接入真实 LLM"——它会被门面接口替代。

### 变更 3：7 个内部模块封装为 3-4 个业务门面接口

**原方案问题**：如果 Hermes Skill 需要了解 7 个内部模块的调用顺序和 schema，复杂度只是从 Node.js 转移进了 Skill Prompt。

**修正**：新增 `prepare_recommendation`、`record_selection`、`record_feedback` 三个门面接口，内部封装所有模块调用。Skill 只需知道业务操作，不需要知道内部实现。
