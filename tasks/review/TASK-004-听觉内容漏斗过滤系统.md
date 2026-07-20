# 任务卡：听觉内容漏斗过滤系统

**任务编号**：TASK-004
**任务标题**：设计和实施听觉内容漏斗过滤系统
**状态**：READY_FOR_REVIEW
**当前负责人**：技术负责人（Claude Code）
**创建日期**：2026-07-20
**技术方案完成日期**：2026-07-20

---

## 产品定义（由 Hermes 填写）

### 用户问题

当前内容理解采用"全量打标签 + 推荐时排序"模式：采集到 350 条候选后，全部送入 LLM 做标签分析，然后进入推荐排序。这种模式存在三个问题：

1. **成本高**：350 条全部打标签，每次更新 LLM 调用成本约 $2-3，其中大量内容是明显不适合"听"的短内容、纯画面内容或广告。
2. **精度有限**：推荐 Top 1 的"适合纯听"判断依赖最终打分，但标题党、画面依赖内容在轻量分析阶段难以识别。
3. **场景错配风险**：专注/睡前场景对"必须看画面"的容忍度极低，但当前系统没有分层过滤机制，偶尔会把高画面依赖内容推送到纯听场景。

### 为什么值得解决

- **成本**：通过漏斗逐层过滤，可以把高成本分析集中在"值得分析"的内容上，预计降低 30% 以上 LLM 调用成本。
- **精度**：第四层"字幕/音频复审"可以识别标题党和画面依赖线索，避免"这波躺赢了"式的标签错配。
- **场景安全**：专注/睡前场景的推荐必须足够可靠，宁可漏掉也不推荐错。

### 使用场景

1. **日常内容池更新**：采集到 350 条候选后，逐层过滤，最终只有约 10-20 条进入推荐排序。
2. **场景敏感推荐**：通勤场景可以容忍"偶尔需要看画面"，但专注/睡前场景必须保证"纯听即可"。
3. **成本敏感运营**：用户可以根据预算和精度的权衡，调整漏斗各层的严格程度。

### 本次范围

**明确要做：**

**A. 第一层：场景无关通用预过滤**
- 目标：在 LLM 打标签之前，过滤掉"所有场景都不会要"的内容，降低 LLM 调用成本。
- 输入：350 条 → 输出：约 150-200 条。
- **核心原则**：过滤接口必须是**通用的**，过滤参数由调用方传入，不硬编码任何具体场景的参数。
- 通用过滤维度示例（具体阈值由调用方决定，接口只负责执行）：
  - 时长是否低于所有场景的最短要求？
  - 是否属于所有场景都排斥的分区？
  - 是否属于所有场景都排斥的内容类型？
  - 是否有明显的广告/非视频内容标记？
- **重要**：当前 `user-profiles.json` 是模拟数据，**不作为过滤依据**。

**B. 第二层：规则粗标（现有 rule-based-tagger）**
- 快速标记"明显不可听"的内容。
- 输入：约 150-200 条 → 输出：约 100-120 条（进入 LLM 分析）。

**C. 第三层：LLM 轻量分析（现有 llm-enricher，增加淘汰门槛）**
- 基于标题、简介、分区、UP 主等基础信息做内容理解。
- 输出：听觉完整度、认知负担、主题、内容类型。
- 新增"淘汰门槛"：如果某条内容在关键维度（如 `auditory_completeness`）低于阈值，直接淘汰，不再进入更高成本的分析。
- 输入：约 100-120 条 → 输出：约 30-50 条。

**D. 第四层：字幕/音频复审（按需触发）**
- 目标：识别标题党、画面依赖线索（如字幕中出现"大家看这里""如图所示"）。
- 触发条件：LLM 分析置信度不够高、场景敏感（专注/睡前）、UP 主陌生等。
- 输入：约 30-50 条中的部分 → 输出：约 15-25 条进入最终推荐排序。
- **第四层是否现在就做，还是作为后续增强？见下方"需要产品负责人决定的事项"。**

**E. 第五层：推荐排序（现有推荐引擎）**
- 用户画像 + 场景卡 + 听觉完整度 + 认知负担 → Top 1-3。

**明确不做：**
- 不做视频画面多模态理解（封面/视频画面分析）。
- 不做全量音频信号处理（只对最终候选按需分析）。
- 不改动推荐引擎核心算法（打分逻辑不变，只是输入的候选更精准）。
- 不改动用户画像和场景卡。
- 不基于当前模拟画像数据做硬编码过滤规则。

### 成功标准

- **成本指标**：相比现有"全量 350 条打标签"模式，总 LLM 调用成本降低 ≥30%。
- **淘汰率指标**：漏斗各层淘汰率可观测、可配置。
- **精度指标**：推荐 Top 1 的"适合纯听"人工验证准确率提升（基线：当前模式，由产品负责人手动验证至少 10 个样本）。
- **延迟指标**：漏斗过滤不增加推荐延迟，或增加 <1 秒。
- **稳定性指标**：LLM 失败或字幕不可用时，系统能降级，不阻塞推荐流程。

### 自动反馈

- 漏斗各层淘汰率、成本、耗时记录到质量报告。
- 第四层触发率、触发原因、复审结果记录，用于后续优化触发条件。
- 产品负责人手动验证的结果（适合/不适合）回写，用于调整淘汰门槛。

### 隐私边界

- 第一层至第三层：只使用公开数据（标题、分区、UP 主、时长、简介）。
- 第四层字幕获取：需确认 B 站字幕 API 的数据获取边界，不超出用户授权范围。

### 需要产品负责人决定的事项

1. **第四层是否现在就做，还是作为后续增强？**
   - 如果现在就做：需要确认字幕获取方案（B 站字幕 API 可靠性、无字幕时的降级方案）。
   - 如果作为后续增强：前三层是否足以达到成功标准？
   - **建议**：前三层先跑起来，第四层作为后续增强。前三层如果能把精度提升到可接受范围，第四层的边际收益有限。

2. **成本 vs 精度权衡**：
   - 第三层淘汰门槛越严格，精度越高，但可能漏掉一些"其实可以听"的内容。
   - 你愿意接受"宁可漏掉，也不推荐错"到什么程度？
   - **建议**：对专注/睡前场景严格（宁可漏掉），对通勤场景宽松一些。

3. **通用接口的验证方式**：
   - 技术负责人会用当前 `scene-cards.json` 的数据作为测试用例验证接口。
   - 你是否接受"先用场景卡验证，后续你的真实画像接入时不需要改代码"？

---

## 技术方案（由技术负责人填写）

### 问题分类

系统架构 / 内容理解层优化

### 核心设计原则（产品负责人已确认）

1. **过滤接口必须是通用的**：过滤逻辑不硬编码任何具体场景参数。场景配置（时长范围、可听性要求、排除主题等）作为接口输入传入。
2. **场景卡仅用于测试验证**：当前 `scene-cards.json` 中的 4 个场景数据仅作为测试用例，验证过滤接口的正确性。技术负责人应设计测试用例覆盖不同场景配置（短时长场景、长时长场景、高可听性要求场景等），证明接口是通用的。
3. **模拟画像不作为设计依据**：当前 `user-profiles.json` 是模拟数据，不用于第一层过滤逻辑。过滤应基于"场景无关的通用约束"（如排除广告、排除纯画面内容等），而非特定用户的偏好。
4. **测试与实现分离**：测试数据（场景卡）和实现逻辑分离。新增场景时只需修改配置，不需要改代码。

### 推荐方案

**架构评估结论**：

现有架构已经有漏斗雏形，但存在三个核心问题：
1. **缺少第一层预过滤**：350 条全部进入 rule-based-tagger，然后全量送入 LLM。
2. **LLM 层是"全量增强"而非"淘汰漏斗"**：llm-enricher 不会主动淘汰内容，只是打标签。
3. **推荐引擎才是实际的"过滤器"**：checkEligibility 在推荐时才过滤，但此时已经付了 LLM 成本。

**核心设计思路：将过滤前移，让昂贵的 LLM 只分析"值得分析"的内容。**

---

#### 第一层：多场景聚合预过滤器

**设计原则**：
- 过滤器接口是**参数化**的，不硬编码任何场景。
- 调用方传入"场景配置数组"，过滤器计算"所有场景的交集约束"，淘汰"没有任何场景会要"的内容。

**接口设计**：

```javascript
/**
 * 多场景聚合预过滤器
 * @param {Array} videos - 待过滤视频列表（已经过 filterRawVideo 的基础过滤）
 * @param {Array} sceneConfigs - 场景配置数组，每个场景包含 preferences 和 hard_constraints
 * @returns {Object} { accepted: Array, rejected: Array, stats: Object }
 */
function applyMultiScenePreFilter(videos, sceneConfigs)
```

**过滤逻辑**：

1. **绝对通用过滤**（不依赖场景配置）：
   - 已被 `filterRawVideo` 覆盖（时长 < 30 秒、广告、无效 BVID）。
   - 无需新增。

2. **场景聚合过滤**：
   - **时长聚合**：计算所有场景的 `duration_minutes` 范围的并集，淘汰"所有场景都嫌太短或太长"的内容。
     - 例如：场景 A 要 10-42 分钟，场景 B 要 18-90 分钟，并集是 10-90 分钟。时长 < 10 分钟或 > 90 分钟的内容淘汰。
   - **排除主题/内容类型聚合**：如果某个主题/内容类型被**所有场景**排除，则淘汰包含该主题的内容。
     - 例如：如果所有场景都排除"游戏实况"，则粗标签包含"游戏实况"的内容淘汰。
     - **注意**：这里依赖 rule-based-tagger 的粗标签，不是 LLM 标签。

**为什么不做"最严格场景的过滤"？**
- 如果用"最严格场景"（如专注场景要求 listenability >= very_high），会误杀其他场景的候选。
- 多场景推荐的核心是"每个场景有自己的候选池"，第一层只淘汰"所有场景都不会要"的内容。

**实现位置**：
- 新增模块：`src/data-collection/multi-scene-pre-filter.mjs`
- 调用时机：在 `content-pool-builder.mjs` 的 `tagAndValidate` 之后、`enrichVideos` 之前。

---

#### 第二层：规则粗标（现有 rule-based-tagger）

**现状评估**：
- `rule-based-tagger.mjs` 已经做了粗标签（topics、content_types、listenability、visual_dependency 等）。
- 标签质量足够用于第三层的淘汰判断。

**调整**：
- 无需修改核心逻辑。
- 可选：增强"明显不可听"的识别（如标题包含"必须看画面""纯画面"等关键词，直接标记 `listenability: "very_low"`）。

---

#### 第三层：LLM 轻量分析 + 场景化淘汰门槛

**核心变更**：
1. **LLM-enricher 本身不做淘汰**，只负责打标签。
2. **新增模块 `scene-aware-filter.mjs`**，在 LLM 打标签后，基于每个场景的约束淘汰不合格内容。

**为什么不在 LLM-enricher 内部淘汰？**
- LLM-enricher 是"内容理解"模块，不应该知道"场景约束"。
- 淘汰逻辑应该独立，方便测试和调整。

**淘汰门槛设计**：

```javascript
/**
 * 场景化淘汰过滤器
 * @param {Array} videos - LLM 打标签后的视频列表
 * @param {Array} sceneConfigs - 场景配置数组
 * @returns {Object} { 
 *   byScene: Map<sceneId, Array>, // 每个场景的合格候选
 *   rejectedByScene: Map<sceneId, Array>, // 每个场景的淘汰项
 *   stats: Object 
 * }
 */
function applySceneAwareFilter(videos, sceneConfigs)
```

**每个场景的淘汰规则**：

1. **硬约束**（一票否决）：
   - `listenability < minimum_listenability`（使用 ORDINAL_LEVELS 的顺序索引比较）
   - `visual_dependency > maximum_visual_dependency`
   - `emotional_intensity > maximum_emotional_intensity`
   - `topics` 或 `content_types` 命中 `hard_constraints.excluded_*`

2. **软约束**（综合得分低于阈值）：
   - 计算该视频在该场景的 `sceneFitScore`（复用 recommender.mjs 的逻辑）。
   - **如果 `sceneFitScore < 0.4`，淘汰**（说明即使进入推荐排序也不会被选中）。
   - **产品负责人已确认：采用更严格的 0.4 阈值，确保候选质量。**

**置信度处理**：
- 如果某字段的 `field_confidence` 是 `unknown`，不用该字段做淘汰判断（保守策略）。
- 如果是 `low_confidence`，放宽阈值（如 `minimum_listenability` 从 `very_high` 降级到 `high`）。

**最小候选数保护**：
- **每个场景的最小候选数设定为 6 条**（产品负责人已确认）。
- 如果某场景过滤后候选数 < 6 条，记录 warning 但不阻塞流程。
- 理由：TASK-006 的字幕/音频复审层会进一步筛选，最终推荐 2 条给用户选择，6 条候选足够支持后续过滤。

**实现位置**：
- 新增模块：`src/data-collection/scene-aware-filter.mjs`
- 调用时机：在 `enrichVideos` 返回后。

---

#### 数据流重构

**现有流程**（content-pool-builder.mjs）：
```
采集 → filterRawVideo → tagVideo → deduplicateVideos → selectCapacity → enrichVideos → 返回池
```

**新流程**：
```
采集 → filterRawVideo → tagVideo → deduplicateVideos 
     → applyMultiScenePreFilter（第一层，淘汰"所有场景都不要"的内容）
     → selectCapacity 
     → enrichVideos（第三层 LLM 打标签）
     → applySceneAwareFilter（第三层淘汰门槛，按场景分组）
     → 构建多场景候选池
```

**关键变更**：
1. `buildIntelligentPool` 的返回值从"单一内容池"变为"多场景候选池"：
   ```javascript
   {
     pool: { /* 原有的 pool metadata */ },
     candidatesByScene: Map<sceneId, Array<VideoItem>>,
     funnelStats: { /* 各层淘汰率统计 */ },
     warnings: []
   }
   ```

2. 推荐引擎调用时，直接从 `candidatesByScene.get(sceneId)` 获取该场景的候选，不需要再过滤全量池。

---

### 备选方案与取舍

#### 方案 A：在 LLM-enricher 内部做淘汰（不推荐）

**思路**：
- LLM 打标签后，立即判断是否符合场景约束，不符合的直接丢弃，不写入返回结果。

**优点**：
- 代码改动最小，只改 llm-enricher.mjs。

**缺点**：
1. **违背单一职责原则**：llm-enricher 应该只负责"理解内容"，不应该知道"场景约束"。
2. **无法观测淘汰原因**：如果在 enricher 内部丢弃，外部无法知道"为什么这条内容被淘汰"。
3. **多场景支持困难**：一条内容可能"专注场景不要，但通勤场景要"，在 enricher 内部无法做这种细粒度控制。

#### 方案 B：推荐引擎内部做淘汰（现状，不推荐）

**思路**：
- LLM 打完标签后全部进入推荐引擎，由 `checkEligibility` 和 `sceneFitScore` 过滤。

**优点**：
- 无需修改内容池构建流程。

**缺点**：
1. **成本浪费**：已经为"不可能被推荐"的内容付了 LLM 费用。
2. **推荐延迟高**：每次推荐都要遍历全量池（350 条），即使大部分内容不符合场景约束。

#### 方案 C：独立的场景化过滤器（推荐，已采纳）

**思路**：
- LLM 打标签后，由独立的 `scene-aware-filter.mjs` 按场景分组过滤。

**优点**：
1. **职责清晰**：llm-enricher 只负责理解，scene-aware-filter 只负责过滤。
2. **可测试**：可以单独测试"给定场景配置和 LLM 标签，淘汰逻辑是否正确"。
3. **多场景支持完善**：每个场景有自己的候选池，互不干扰。
4. **可观测**：淘汰统计、淘汰原因都可以记录到 funnelStats。

**缺点**：
- 需要修改 content-pool-builder.mjs 的返回结构（从单一池变为多场景池）。

### 模块边界与数据流

**完整数据流**：

```
B站 API (350条)
  ↓
filterRawVideo (基础过滤：时长<30s、广告、无效BVID) 
  ↓ ~320条
rule-based-tagger (粗标签)
  ↓
deduplicateVideos + 7天旧内容合并
  ↓ ~300-350条
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
第一层：applyMultiScenePreFilter
  输入：sceneConfigs[]（场景配置数组）
  过滤：时长并集外、所有场景都排除的主题/类型
  ↓ ~200-250条（预计淘汰30%）
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
selectCapacity (容量控制，保留热门+质量高的)
  ↓ ~150-200条
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
第三层：enrichVideos (LLM打标签，批量并发)
  成本优化：原本350条 → 现在150-200条
  ↓ ~150-200条（全部有LLM标签或降级到rule-v1）
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
第三层：applySceneAwareFilter (场景化淘汰)
  输入：sceneConfigs[]
  为每个场景独立过滤：
    - 硬约束：listenability、visual_dependency、排除主题
    - 软约束：sceneFitScore < 0.35
  输出：candidatesByScene (Map<sceneId, VideoItem[]>)
  ↓ 
  每个场景约 20-40条合格候选
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
推荐引擎：recommendForScene
  输入：candidatesByScene.get(sceneId)
  过滤：用户已dislike、已播放等个性化状态
  排序：userProfile + sceneFit + quality + freshness
  输出：Top 1-3
```

**模块职责**：

| 模块 | 输入 | 输出 | 职责 |
|------|------|------|------|
| `multi-scene-pre-filter.mjs` | videos[], sceneConfigs[] | { accepted[], rejected[], stats } | 淘汰"所有场景都不要"的内容 |
| `rule-based-tagger.mjs` | rawVideo | VideoItem (with ai_tags) | 基于规则的粗标签 |
| `llm-enricher.mjs` | videos[], sceneCards[] | { videos[], qualityReport } | LLM 精准打标签（不做淘汰） |
| `scene-aware-filter.mjs` | videos[], sceneConfigs[] | { candidatesByScene, rejectedByScene, stats } | 为每个场景独立过滤 |
| `content-pool-builder.mjs` | userProfiles[], sceneCards[] | { pool, candidatesByScene, funnelStats, warnings } | 协调整个构建流程 |
| `recommender.mjs` | candidatesByScene.get(sceneId), userProfile | { top, candidates, diagnostics } | 个性化推荐排序 |

**数据结构变更**：

1. **buildIntelligentPool 返回值**：
   ```javascript
   {
     pool: {
       schema_version: "4.0",
       pool_id: "bilibili_daily_2026-07-20",
       // ... 原有字段
       collection_summary: {
         // ... 原有字段
         funnel_stats: {
           layer1_input: 320,
           layer1_output: 220,
           layer1_rejection_rate: 0.31,
           layer3_input: 180,
           layer3_output_by_scene: {
             scene_commute: 38,
             scene_sleep: 25,
             scene_focus: 18,
             scene_radio_talk: 32
           },
           cost_reduction: 0.43  // 相比全量打标签节省的成本比例
         }
       }
     },
     candidatesByScene: Map {
       "scene_commute" => [ /* 38条视频 */ ],
       "scene_sleep" => [ /* 25条视频 */ ],
       // ...
     },
     warnings: [],
     plans: [],
     mergedPlan: {}
   }
   ```

2. **scene-aware-filter 的淘汰记录**：
   ```javascript
   {
     sceneId: "scene_commute",
     rejectedReasons: {
       listenability_too_low: 12,
       visual_dependency_too_high: 8,
       excluded_topics: 5,
       scene_fit_score_low: 3
     }
   }
   ```

---

### 风险与隐私影响

**技术风险**：

1. **第一层过滤误杀风险**（中风险）：
   - **场景**：某条内容"标题不包含任何关键词，粗标签不准确"，被第一层错误淘汰。
   - **缓解**：第一层只用"宽松的聚合约束"（所有场景的并集），而非"严格的单场景约束"。
   - **降级**：如果第一层过滤后剩余内容 < 100 条（产品负责人已确认阈值），跳过第一层，直接进入 LLM。

2. **LLM 成本节省不达标**（中风险）：
   - **场景**：第一层过滤效果有限，淘汰率 < 20%，成本节省 < 25%。
   - **缓解**：在测试阶段用真实 350 条候选验证淘汰率，如果不达标则调整第一层规则。
   - **降级**：成本节省不达标不影响功能正确性，仍可发布，后续优化。
   - **产品负责人已确认：成本节省 ≥ 25% 可接受。**

3. **场景化过滤导致候选池过小**（高风险）：
   - **场景**：某个场景（如"专注"）的约束太严格，过滤后只剩 3 条候选，不够推荐。
   - **缓解**：第三层过滤后检查每个场景的候选数量，如果 < 6 条（产品负责人已确认阈值），记录 warning 但不阻塞。
   - **降级**：推荐引擎在候选不足时，降级使用"其他场景的低分候选"或"旧内容池"。
   - **TASK-006 衔接**：6 条候选经过字幕/音频复审后，预计剩余 3-4 条，最终推荐 2 条给用户选择。

4. **多场景数据结构兼容性**（低风险）：
   - **场景**：现有推荐引擎期望输入是"单一内容池"，改为"按场景分组"后可能不兼容。
   - **缓解**：保持 `pool.items` 仍然是"全量候选"（所有场景的并集），`candidatesByScene` 是额外字段。
   - **降级**：推荐引擎可以继续使用 `pool.items`（退化为旧逻辑）。

**隐私影响**：

- **无新增隐私风险**：过滤逻辑只使用公开字段（标题、时长、分区、粗标签），不涉及用户隐私数据。
- **场景配置不包含用户隐私**：sceneCards 是预设场景，不包含用户观看历史或个人偏好。

---

### 失败降级

**按层级降级**：

| 失败场景 | 降级策略 | 影响 |
|---------|---------|------|
| 第一层过滤失败（代码异常） | 跳过第一层，直接进入 LLM | 成本节省失效，功能正常 |
| 第一层过滤后候选 < 100 条 | 自动跳过第一层，使用全量候选 | 避免过度过滤 |
| LLM 全部失败 | 降级到 rule-v1（现有逻辑） | 精度降低，但功能正常 |
| 第三层场景化过滤失败 | 使用全量候选（不分场景） | 退化为旧逻辑，推荐延迟略高 |
| 某场景候选 < 10 条 | 记录 warning，推荐引擎自行处理 | 该场景推荐质量降低 |

**全局降级开关**：

在 `update-content-pool.mjs` 增加环境变量：
```bash
ENABLE_FUNNEL_FILTER=true         # 默认启用漏斗过滤
FUNNEL_LAYER1_MIN_OUTPUT=100      # 第一层最小输出数量（产品负责人已确认）
FUNNEL_LAYER3_SCENE_FIT_THRESHOLD=0.4  # 第三层软约束阈值（产品负责人已确认）
FUNNEL_MIN_CANDIDATES_PER_SCENE=6     # 每个场景最小候选数（产品负责人已确认）
```

如果生产环境出现问题，可以通过 `ENABLE_FUNNEL_FILTER=false` 快速回退到旧逻辑。

---

### 开发任务拆分

**任务优先级**：P0 必须完成，P1 建议完成，P2 可选。

#### 子任务 1：第一层多场景预过滤器（P0）

**负责模块**：`src/data-collection/multi-scene-pre-filter.mjs`

**开发内容**：
1. 实现 `applyMultiScenePreFilter(videos, sceneConfigs)` 函数。
2. 时长聚合逻辑：计算所有场景的 `duration_minutes` 并集，过滤超出范围的视频。
3. 排除主题聚合：如果某主题被所有场景排除，则过滤包含该主题的视频（基于 rule-v1 粗标签）。
4. 返回 `{ accepted, rejected, stats }`，stats 包含淘汰原因统计。

**测试要求**：
- 单元测试：2 个场景配置（短时长+长时长），验证并集计算正确。
- 单元测试：所有场景都排除"游戏实况"，验证包含该类型的视频被过滤。
- 边界测试：空场景配置、单场景配置、场景配置无 hard_constraints。

**验收标准**：
- 用 scene-cards.json 的 4 个场景测试，淘汰率在 25%-35% 之间。
- 不误杀"任何场景都可能要"的内容。

---

#### 子任务 2：第三层场景化淘汰过滤器（P0）

**负责模块**：`src/data-collection/scene-aware-filter.mjs`

**开发内容**：
1. 实现 `applySceneAwareFilter(videos, sceneConfigs)` 函数。
2. 为每个场景独立判断：
   - 硬约束：listenability、visual_dependency、emotional_intensity、排除主题/类型。
   - 软约束：计算 sceneFitScore（复用 recommender.mjs 逻辑），**< 0.4 淘汰（产品负责人已确认）**。
3. 处理 `field_confidence`：unknown 字段不参与淘汰，low_confidence 字段放宽阈值。
4. 返回 `{ candidatesByScene: Map, rejectedByScene: Map, stats }`。
5. **最小候选数保护**：每个场景候选 < 6 条时记录 warning（产品负责人已确认）。

**测试要求**：
- 单元测试：专注场景（minimum_listenability = very_high），验证 listenability = high 的视频被淘汰。
- 单元测试：通勤场景排除"游戏实况"，验证 content_types 包含该类型的视频被淘汰。
- 单元测试：某字段 field_confidence = unknown，验证该字段不参与淘汰。
- 单元测试：sceneFitScore = 0.38 的视频被淘汰（< 0.4 阈值）。
- 集成测试：150 条 LLM 标签 + 4 个场景配置，验证每个场景候选数量合理（6-50 条）。

**验收标准**：
- 每个场景的候选数量 ≥ 6 条（如果不足，记录 warning）。
- 淘汰的视频确实不符合场景约束（人工抽查 10 条）。
- sceneFitScore < 0.4 的视频全部被淘汰。

---

#### 子任务 3：重构 content-pool-builder.mjs（P0）

**负责模块**：`src/data-collection/content-pool-builder.mjs`

**开发内容**：
1. 在 `tagAndValidate` 后、`enrichVideos` 前，调用 `applyMultiScenePreFilter`。
2. 在 `enrichVideos` 后，调用 `applySceneAwareFilter`。
3. 修改返回值，增加 `candidatesByScene` 和 `funnelStats`。
4. `pool.items` 保留为"所有场景的并集"（兼容旧推荐引擎）。
5. 增加降级逻辑：第一层输出 < 100 条时跳过第一层。

**测试要求**：
- 集成测试：完整运行 `buildIntelligentPool`，验证返回结构正确。
- 成本测试：对比启用/禁用漏斗过滤的 LLM 调用次数和 token 消耗。
- 回归测试：验证 `pool.items` 的 schema 4.0 校验仍然通过。

**验收标准**：
- LLM token 消耗降低 ≥ 25%（产品负责人已确认，相比全量 350 条）。
- `candidatesByScene` 每个场景有合理数量的候选（≥ 6 条）。
- 旧推荐引擎仍可使用 `pool.items`（不报错）。

---

#### 子任务 4：更新推荐引擎入口（P1）

**负责模块**：`src/recommendation-core/recommender.mjs`（可选修改）

**开发内容**：
1. `recommendForScene` 函数增加可选参数 `candidatesByScene`。
2. 如果传入 `candidatesByScene`，则直接使用 `candidatesByScene.get(sceneId)` 而不是 `contentPool.items`。
3. 如果未传入，退化为旧逻辑（使用 `contentPool.items`）。

**测试要求**：
- 单元测试：传入 `candidatesByScene`，验证推荐结果来自该场景的候选池。
- 单元测试：不传入 `candidatesByScene`，验证退化逻辑正常。

**验收标准**：
- 推荐延迟降低（因为只需遍历 20-40 条而非 350 条）。
- 推荐结果符合场景约束（人工验证 Top 1）。

---

#### 子任务 5：增强可观测性（P1）

**负责模块**：`src/data-collection/content-pool-builder.mjs` 的质量报告

**开发内容**：
1. `pool.collection_summary.funnel_stats` 记录各层淘汰率、成本节省。
2. `applySceneAwareFilter` 的 `rejectedByScene` 记录每个场景的淘汰原因统计。
3. 在 `update-content-pool.mjs` 输出时，打印漏斗统计摘要。

**测试要求**：
- 验证 `funnel_stats` 字段存在且数值合理。
- 手动检查输出日志，确认淘汰原因统计清晰。

**验收标准**：
- 产品负责人可以从质量报告中看到"每个场景淘汰了多少内容、主要原因是什么"。

---

#### 子任务 6：文档和测试工具（P2）

**开发内容**：
1. 在 `docs/ARCHITECTURE.md` 更新数据流图。
2. 新增测试脚本 `scripts/test-funnel-filter.mjs`，可以手动输入场景配置，输出淘汰统计。

**验收标准**：
- 技术团队可以快速理解漏斗架构。
- 可以手动测试"如果新增一个场景，淘汰率是多少"。

### 测试要求

**必须覆盖的测试场景**：

#### 1. 通用接口测试（子任务 1）

**测试目标**：验证第一层过滤器是通用的，不硬编码任何场景。

**测试用例**：
- **TC1.1 短时长场景聚合**：
  - 输入：2 个场景（A: 5-20 分钟，B: 8-30 分钟），50 条视频（时长分布：2 分钟 5 条、10 分钟 20 条、35 分钟 10 条）。
  - 期望：并集是 5-30 分钟，淘汰 2 分钟和 35 分钟的视频。
  
- **TC1.2 排除主题聚合**：
  - 输入：3 个场景（都排除"游戏实况"），50 条视频（10 条包含"游戏实况"粗标签）。
  - 期望：10 条被淘汰，剩余 40 条。

- **TC1.3 部分场景排除主题**：
  - 输入：3 个场景（只有场景 A 排除"游戏实况"），50 条视频。
  - 期望：0 条被第一层淘汰（因为并非"所有场景都排除"）。

- **TC1.4 新增场景不需改代码**：
  - 场景 C 的配置（长时长：60-180 分钟，排除"搞笑"），直接传入过滤器。
  - 验证：不修改过滤器代码，功能正确。

**验收标准**：
- 所有测试用例通过。
- 代码中无任何场景 ID 的硬编码（如 `if (sceneId === "scene_focus")`）。

---

#### 2. 成本测试（子任务 3）

**测试目标**：验证漏斗过滤降低了 ≥30% 的 LLM 调用成本。

**测试步骤**：
1. 准备真实的 350 条候选视频（从生产环境的 bilibili-api 采集）。
2. **基线测试**：禁用漏斗过滤（`ENABLE_FUNNEL_FILTER=false`），运行 `buildIntelligentPool`，记录：
   - LLM 调用次数
   - 总 input tokens
   - 总 output tokens
   - 预估成本（USD）
3. **优化测试**：启用漏斗过滤（`ENABLE_FUNNEL_FILTER=true`），运行 `buildIntelligentPool`，记录相同指标。
4. **计算成本节省率**：
   ```
   cost_reduction = (baseline_cost - optimized_cost) / baseline_cost
   ```

**验收标准**：
- `cost_reduction >= 0.25`（产品负责人已确认：成本节省 ≥ 25%）。
- 如果 < 25%，分析淘汰率不足的原因（第一层规则太宽松？场景配置太宽松？）。

**注意**：
- 使用 `dry-run` 模式，避免覆盖生产内容池。
- 使用真实的 scene-cards.json（4 个场景）。

---

#### 3. 精度测试（子任务 2 + 3）

**测试目标**：验证推荐 Top 1 满足场景约束。

**测试步骤**：
1. 用真实 350 条候选 + 4 个场景配置，运行完整流程。
2. 对每个场景，调用 `recommendForScene`，获取 Top 1。
3. **人工验证**：产品负责人检查 Top 1 是否符合场景预期：
   - 场景：通勤 → Top 1 应该是"资讯解读"或"知识讲解"，时长 10-42 分钟，可以纯听。
   - 场景：睡前 → Top 1 应该是"故事叙述"或"人声杂谈"，节奏慢，低刺激。
   - 场景：专注 → Top 1 应该是"环境音"或"白噪音"，无信息密度。
   - 场景：收音机 → Top 1 应该是"播客"或"访谈"，人声为主。
4. **自动验证**（硬约束检查）：
   - Top 1 的 `listenability >= scene.preferences.minimum_listenability`
   - Top 1 的 `visual_dependency <= scene.preferences.maximum_visual_dependency`
   - Top 1 的 `topics` 和 `content_types` 不在 `scene.hard_constraints.excluded_*` 中

**验收标准**：
- 4 个场景的 Top 1 全部通过硬约束检查。
- 人工验证：至少 3/4 的 Top 1 符合场景预期（1 个可以有争议，但不能明显错误）。

**如果精度不达标**：
- 检查第三层淘汰门槛是否太宽松（sceneFitScore < 0.35 可能需要调整到 0.4）。
- 检查 LLM 标签质量（是否有大量 low_confidence 字段）。

---

#### 4. 降级测试（子任务 3）

**测试目标**：验证失败时系统能降级，不阻塞推荐。

**测试用例**：
- **TC4.1 LLM 全部失败**：
  - 模拟：`OPENAI_API_KEY` 未设置。
  - 期望：`enrichVideos` 返回 rule-v1 标签，`applySceneAwareFilter` 仍能工作（基于 rule-v1 标签过滤）。
  - 验收：推荐流程正常，Top 1 存在（即使精度降低）。

- **TC4.2 第一层过滤后候选不足**：
  - 模拟：只有 50 条候选视频，第一层过滤后剩余 80 条（< 100）。
  - 期望：自动跳过第一层，使用全量 50 条进入 LLM。
  - 验收：`funnelStats.layer1_bypassed = true`，LLM 正常处理 50 条。

- **TC4.3 某场景候选过少**：
  - 模拟：专注场景的约束太严格，过滤后只剩 3 条候选。
  - 期望：记录 warning（`candidatesByScene.get("scene_focus").length < 6`，产品负责人已确认阈值），推荐引擎仍能返回结果。
  - 验收：推荐不报错，diagnostics 中显示 `eligibleCount = 3`。

- **TC4.4 场景化过滤失败（代码异常）**：
  - 模拟：`applySceneAwareFilter` 抛出异常。
  - 期望：捕获异常，降级为"不分场景"（使用 `pool.items` 全量候选）。
  - 验收：推荐流程正常，warning 中包含降级信息。

**验收标准**：
- 所有降级场景都不阻塞推荐流程。
- 降级后的推荐结果可能精度降低，但不报错、不返回空。

---

#### 5. 回归测试（子任务 3）

**测试目标**：验证新架构不破坏现有功能。

**测试步骤**：
1. 运行现有的集成测试套件（如果有）。
2. 验证 `pool.items` 仍然符合 schema 4.0。
3. 验证旧推荐引擎（不传入 `candidatesByScene`）仍能正常工作。

**验收标准**：
- 所有现有测试用例通过。
- `validateVideoItem(pool.items[i])` 返回空数组（无错误）。

---

#### 6. 性能测试（P1，可选）

**测试目标**：验证推荐延迟不增加（或略微降低）。

**测试步骤**：
1. 基线：禁用漏斗过滤，测量 `recommendForScene` 的耗时（遍历 350 条）。
2. 优化：启用漏斗过滤，测量 `recommendForScene` 的耗时（遍历 20-40 条）。
3. 对比延迟差异。

**验收标准**：
- 推荐延迟不增加（因为候选池变小，遍历更快）。
- 如果略有增加（< 50ms），可接受（因为过滤逻辑本身有开销）。

---

### 测试数据准备

**真实候选池**：
- 从生产环境采集 350 条真实 B 站视频（热门 + 分区）。
- 保存为 `test/fixtures/real-350-candidates.json`。
- 避免使用 mock 数据，因为 mock 数据无法反映真实的标题、分区分布。

**场景配置**：
- 使用 `data/scene-cards.json` 的 4 个场景。
- 额外准备 2 个"极端场景"用于边界测试：
  - 超严格场景：minimum_listenability = very_high, maximum_visual_dependency = very_low, 排除 10+ 个主题。
  - 超宽松场景：无 hard_constraints，duration_minutes = {min: 1, max: 300}。

---

### 技术方案批准

- [x] 技术方案已完成
- [x] 已获产品负责人批准（2026-07-20）
- [x] 已进入 APPROVED 状态并交由开发工程师实施

**产品负责人确认的关键参数**：
- 第三层软约束阈值：`sceneFitScore < 0.4` 淘汰
- 第一层最小输出：100 条
- 成本节省目标：≥ 25%
- 每个场景最小候选数：6 条
- TASK-006 衔接：6 条候选 → 字幕/音频复审 → 推荐 2 条给用户

---

## 开发变更清单（由开发工程师填写）

### 新增文件

- `src/data-collection/multi-scene-pre-filter.mjs` - 通用的多场景聚合预过滤器，支持时长区间并集及全场景共同排除项。
- `src/data-collection/scene-aware-filter.mjs` - 场景化硬约束与 `sceneFitScore < 0.4` 淘汰过滤器，含置信度和最小候选数处理。
- `tests/multi-scene-pre-filter.test.mjs` - 第一层通用接口、边界与聚合规则单元测试。
- `tests/scene-aware-filter.test.mjs` - 第三层硬/软约束、置信度、候选告警及 150 条集成样本测试。

### 修改文件

- `src/data-collection/content-pool-builder.mjs` - 接入第一层与第三层过滤，返回多场景候选池、漏斗统计和降级警告；`pool.items` 保存各场景候选并集。
- `src/recommendation-core/recommender.mjs` - 导出统一场景匹配分计算，并支持通过 `options.candidatesByScene` 直接使用场景候选池；未传入时保持旧逻辑。
- `scripts/update-content-pool.mjs` - 接入四个漏斗环境变量并把漏斗统计写入安全更新日志。
- `tests/pool-builder.test.mjs` - 增加成本节省、多场景返回结构与第一层最小输出保护测试。
- `tests/recommender.test.mjs` - 增加场景候选池入口和旧入口回归测试。
- `tests/update-script.test.mjs` - 增加环境变量默认值、覆盖值及新内容池契约测试。
- `docs/STATUS.md` - 将 TASK-004 更新为待 QA 状态。

### 核心变更说明

- 第一层只淘汰“所有场景都无法接纳”的内容，不包含任何场景 ID 或模拟用户画像硬编码；过滤后少于 100 条时自动绕过。
- 第三层按场景独立执行可听性、画面依赖、情绪强度、排除主题/类型和场景匹配分过滤；未知字段不做硬淘汰，低置信度等级阈值放宽一级。
- 已固定批准参数：场景匹配阈值 `0.4`、第一层最小输出 `100`、每场景最小候选 `6`；候选不足只告警、不阻塞。
- 第一层或第三层异常时自动回退到全量候选；无场景配置或 `ENABLE_FUNNEL_FILTER=false` 时保持旧流程。
- `funnel_stats` 记录各层输入/输出、淘汰率、原因、各场景候选数和预计成本节省率。

### 测试覆盖

- 完整测试：`npm test`，109/109 通过；新增 150 条 LLM 标签 + 4 场景集成用例验证每个场景候选数为 6-50 条。
- 覆盖率：`npm run test:coverage`，全项目行覆盖率 94.15%；新增第一层模块 100%，第三层模块 97.08%，内容池构建器 94.21%，推荐引擎 96.39%。
- 成本测试：受控 300 条候选从 300 条 LLM 输入降到 132 条，预计节省 56%，达到 ≥25% 目标。
- 回归测试：无场景配置、漏斗关闭、缺少 LLM 密钥、候选不足保护及旧推荐入口均保持可用。

### 已知问题 / QA 待验证

- 为避免产生真实模型费用，开发阶段未执行在线 B站采集 + 付费 LLM 的 350 条成本实测；当前 56% 是可重复的离线受控集成结果，需 QA 用 `--dry-run` 独立验证真实分布。
- 推荐 Top 1 的人工语义准确率属于产品验收项，开发阶段只完成自动硬约束验证，待 QA 和产品负责人抽查。
- 通用假数据若缺少某类场景内容（例如没有环境音）会出现该场景 0 条候选；系统会按方案记录低于 6 条的告警，不会伪造或跨场景补入不合格内容。

---

## QA 报告（由技术负责人填写）

### 结论

（通过 / 有条件通过 / 不通过）

### 发布建议

（是否可以发布？有哪些前置条件或后续改进建议？）

### QA 完成确认

- [ ] 独立验证已完成
- [ ] QA 报告已填写
- [ ] 任务卡状态已更新（ACCEPTED / CHANGES_REQUESTED）

---

## 决策历史

| 日期 | 决策者 | 决策内容 | 原因 |
|------|--------|----------|------|
| 2026-07-20 | 产品负责人 | 将内容理解从"全量打标签"优化为"漏斗过滤" | 降低成本、提升精度、匹配"听"场景 |
| 2026-07-20 | 产品负责人 | 专注场景不局限于白噪音，定义为"低认知负担的音频内容" | 解决当前候选池供给缺口 |
| 2026-07-20 | 产品负责人 | 过滤接口设计为通用，场景卡仅用于测试验证 | 保证系统可扩展，未来新增场景不需改代码 |
| 2026-07-20 | 产品负责人 | 模拟画像不作为过滤依据 | 避免基于假数据做错误设计 |
| 2026-07-20 | 产品负责人 | 第四层字幕/音频复审放到 TASK-006 | 降低技术风险，先验证前三层 ROI |
| 2026-07-20 | 产品负责人 | 推荐是多场景精选集，而非单场景推荐 | 支持快速场景切换，每个场景独立候选池 |
| 2026-07-20 | 产品负责人 | 第三层淘汰门槛场景化 | 避免误杀"某场景不要但其他场景要"的内容 |
| 2026-07-20 | 技术负责人 | 采用独立的场景化过滤器（方案 C） | 职责清晰、可测试、多场景支持完善 |
| 2026-07-20 | 技术负责人 | 第一层用"所有场景的聚合约束"而非"单场景约束" | 避免过度过滤，只淘汰"所有场景都不要"的内容 |
| 2026-07-20 | 技术负责人 | content-pool-builder 返回结构增加 candidatesByScene | 支持多场景独立候选池，同时保持向后兼容 |
| 2026-07-20 | 产品负责人 | 第三层软约束阈值设为 0.4（而非 0.35） | 更严格的过滤，确保候选质量 |
| 2026-07-20 | 产品负责人 | 第一层最小输出 100 条 | 避免过度过滤导致候选不足 |
| 2026-07-20 | 产品负责人 | 成本节省目标调整为 ≥ 25%（而非 30%） | 平衡成本与精度，避免过度优化 |
| 2026-07-20 | 产品负责人 | 每个场景最小候选数设为 6 条（而非 10 条） | TASK-006 字幕复审后推荐 2 条，6 条候选足够 |

---

## 复盘（任务完成后填写）

### 做得好的

（待填写）

### 可以改进的

（待填写）

### 经验教训

（待填写）
