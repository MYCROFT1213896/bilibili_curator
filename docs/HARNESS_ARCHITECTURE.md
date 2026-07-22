# 挽具架构：定稿设计

> **本文档替代原产品方案**，基于 TASK-008 三方独立评估共识编写。
> 设计任务编号：TASK-009 | 设计者：技术负责人（Claude Code）| 日期：2026-07-22

**顶层约束（来自 TASK-008 产品共识，不可逾越）**：

1. **原则 1**：马能做的不造配件——Hermes 原生能力（对话、场景理解、记忆摘要、定时、终选）不重复建设。
2. **原则 2**：马做不到的才造配件——每个配件必须声明它做了哪件"马做不到的事"。
3. **原则 3**：配件的复杂度必须用推荐效果来换——复杂度不能自证，需要证据。

---

## §1 配件清单与接口契约

### 1.0 总览

| # | 配件名 | 核心文件 | 马做不到的事（原则 2） | 复杂度验证方式（原则 3） |
|---|--------|----------|----------------------|------------------------|
| 1 | B站采集 + 内容池 | bilibili-api-client.mjs, content-pool-builder.mjs | B站 API 批量请求、频控、归一化、7天去重合并 | 基础设施——无内容池则无推荐 |
| 2 | 规则标注 | rule-based-tagger.mjs | 批量快速标注（<1ms/条），零 LLM 成本 | LLM 降级兜底——LLM 失败时保底标签 |
| 3 | LLM 标注 | llm-enricher.mjs, llm-prompts.mjs, llm-client.mjs | 批量并发 LLM 调用 + 成本预算控制 + 7天缓存 | TASK-004/005 已验证精度优于 rule-v1 |
| 4 | 词表 | taxonomy.mjs, taxonomy-hierarchy.mjs | 全系统共享标准词汇，确保标注/画像/过滤用同一语言 | 基础设施——无词表则各模块自说自话 |
| 5 | 硬约束过滤 + 多样化召回 | multi-scene-pre-filter.mjs, scene-aware-filter.mjs, recommender.mjs(部分) | 确定性硬排除（去重/抑制/时长/可听性），LLM 无法 100% 遵守 | 三方评估一致：不可替代 |
| 6 | 反馈状态机 | recommender.mjs(反馈部分), feedback-state 文件 | 精确计数（skip 3轮倒计时、like/dislike 幂等、轮次推进） | memory 自然语言无法可靠实现精确计数 |
| 7 | 完整画像存储 | profile-store.mjs, profile-schema.mjs, feedback-applier.mjs | 四层浮点权重（70+ 维度），memory 2200字符放不下 | 影子对比期间作为基线数据源（对比结束后按证据决定去留） |

> **注意**：打分引擎的加权评分部分（recommender.mjs 中 `scoreVideoForScene` 的 5 维加权求和）**不在配件清单中**。它的去留由影子对比证据裁决（见 §2）。影子对比期间它全程作为基线运行，可回退。

---

### 1.1 配件 1：B站采集 + 内容池

**职责**：从 B站公开 API 批量采集候选视频，经过滤、去重、合并，维护一个 300–350 条的结构化内容池。

**马做不到的事**：B站 API 的批量请求（热门 100 条 + 分区 ~200 条）、频控间隔管理（热门 3s/分区 2s）、指数退避重试（3次）、BVID 去重、7天旧池合并。这些是确定性的网络 I/O 和数据管理，不适合 LLM 执行。

**复杂度验证**：基础设施级配件。没有内容池，推荐链路没有输入。复杂度集中在 API 调用的工程可靠性（频控、重试、超时），是最小必需。

#### 接口契约

```
入口函数：buildIntelligentPool(userProfiles, options)

输入：
  userProfiles  — Profile v3 数组（来自画像存储）
  options: {
    sceneCards    — data/scene-cards.json（4个场景定义）
    oldPool       — 上一次的 content-pool.json（7天内有效条目）
    llmEnrich     — 是否开启 LLM 标注（默认 true）
    dryRun        — 是否跳过 API 调用（测试用）
  }

输出：
  {
    pool: VideoItem[]          — schema 4.0，300–350 条
    funnelStats: {             — 漏斗统计（采集数 → 过滤后 → 最终入池）
      fetched, filtered, deduplicated, enriched, final
    }
    warnings: string[]         — 异常（API 失败、LLM 超预算等）
  }

持久化：
  写入 → data/content-pool.json（原子写入，先 .tmp 再 rename）
  备份 → data/.content-pool.backup.json（更新前自动）

降级路径：
  LLM 标注失败  → 回退 rule-v1 标签（needs_llm_enrichment: true 保留）
  B站 API 全部失败 → 保留旧池不更新，返回 warnings
  旧池不存在  → 只用本次采集结果（可能 <300 条）
```

**VideoItem schema 4.0 示例**（输出单条）：

```json
{
  "videoId": "BV1xx411c7xx",
  "title": "【4K】日本乡村骑行 白噪音",
  "uploader": { "mid": 12345, "name": "骑行日记" },
  "duration": 2400,
  "pubdate": "2026-07-15T10:00:00+08:00",
  "source": "category_fetch",
  "category": { "main_rid": 160, "main_name": "生活" },
  "stat": { "view": 85000, "like": 3200, "coin": 800, "favorite": 1500 },
  "quality_score": 0.72,
  "ai_tags": {
    "topics": ["白噪音", "治愈"],
    "content_types": ["沉浸体验"],
    "creator_styles": ["氛围营造"],
    "suitable_scenes": ["scene_sleep", "scene_focus"],
    "energy_level": "low",
    "information_density": "low",
    "listenability": "high",
    "visual_dependency": "low",
    "emotional_intensity": "low",
    "tag_source": "llm-v1",
    "tag_confidence": "known"
  }
}
```

---

### 1.2 配件 2：规则标注

**职责**：基于正则关键词匹配，对原始 API 视频快速打标签。作为 LLM 标注的降级兜底。

**马做不到的事**：28 条正则规则的批量匹配（每条 <1ms），零 LLM 成本。当 LLM 不可用或超预算时，这是唯一的标注来源。

**复杂度验证**：规则复杂度极低（纯正则 + 分区映射）。它不追求精确——标记 `needs_llm_enrichment: true` 表示"我只是兜底，等 LLM 来覆盖"。TASK-004 验证了 rule-v1 在 LLM 失败时能维持基本推荐能力。

#### 接口契约

```
入口函数：tagVideo(rawVideo, options)

输入：
  rawVideo — B站 API 原始视频对象（title, desc, tid, duration, stat...）
  options: { category }  — 可选，来源分区信息

输出：
  VideoItem（schema 4.0）— 含 ai_tags，其中：
    tag_source: "rule-v1"
    tag_confidence: "low_confidence"
    needs_llm_enrichment: true
    topics/content_types/creator_styles — 基于关键词匹配的初始标签

降级路径：
  无输入视频标题  → 返回空标签集 + warning
  分区映射缺失  → 仅用关键词匹配，不加分区推断
```

---

### 1.3 配件 3：LLM 标注

**职责**：批量调用 LLM 对视频进行深度标注（主题、内容类型、创作风格、场景适配性、等级属性），并管理成本和缓存。

**马做不到的事**：批量并发调用（15 条/批、4 并发）+ 预算控制（$2 上限、40 万 Token 上限、30 次调用上限）+ 7 天缓存（按 title+videoId 键）。Hermes 可以逐条标注但无法高效批量执行并控制成本。

**复杂度验证**：TASK-004/005 已验证 LLM 标签精度显著优于 rule-v1（语义映射 v2 将降级率从 98% 降至 5%）。成本控制是必需的工程复杂度（每次全池标注约 $0.5–1.5）。

#### 接口契约

```
入口函数：enrichVideos(videos, options)

输入：
  videos — VideoItem[]（含 rule-v1 标签，需要 LLM 增强）
  options: {
    batchSize: 15          — 每批条数
    concurrency: 4         — 并发批次数
    maxCalls: 30           — 最大 LLM 调用次数
    maxTokens: 400000      — Token 上限
    maxCost: 2.0           — 美元上限
    cacheTTLDays: 7        — 缓存有效期
  }

输出：
  {
    videos: VideoItem[]       — 标签已更新，tag_source: "llm-v1"
    qualityReport: {
      enriched: number        — 成功标注数
      cached: number          — 缓存命中数
      failed: number          — 失败数
      totalCost: number       — 实际花费（美元）
      totalTokens: number     — 实际消耗 Token
    }
  }

LLM 输出校验：
  - topics/content_types/creator_styles 必须在词表（taxonomy.mjs）范围内
  - 等级属性（energy_level 等）必须为 known/low_confidence/unknown
  - suitable_scenes 必须为已定义场景 ID
  - 校验失败的字段回退到 rule-v1 值

降级路径：
  LLM 全部超时  → 保留 rule-v1 标签，qualityReport.failed = 全部
  预算耗尽    → 停止标注，已标注的保留，剩余保留 rule-v1
  单条 LLM 输出不合格 → 该条回退 rule-v1，继续下一条
```

---

### 1.4 配件 4：词表

**职责**：维护全系统共享的标准化词汇表（39 topics + 26 content_types + 9 creator_styles）及层级关系（8 大类、25 条父子关系），确保标注、画像、过滤、推荐用同一套语言。

**马做不到的事**：词表是编译时常量（代码中的 frozen 对象），需要保证所有模块引用同一份定义。LLM 无法保证跨多次调用输出一致的词汇。

**复杂度验证**：基础设施级配件。词表本身是纯数据（无逻辑），复杂度为零。层级关系（taxonomy-hierarchy.mjs）在 TASK-006 中引入，继承系数 0.55 使父类匹配有衰减，已通过 189 项测试验证。

#### 接口契约

```
常量导出：
  TOPICS: string[]              — 39 个主题标签
  CONTENT_TYPES: string[]       — 26 个内容类型
  CREATOR_STYLES: string[]      — 9 个创作风格
  TAXONOMY: { version, topics, content_types, creator_styles }

层级导出（taxonomy-hierarchy.mjs）：
  TOPIC_PARENT_MAP: Record<string, string>   — 子→父映射
  HIERARCHY_INHERIT_FACTOR: 0.55             — 继承系数
  getParent(group, tag): string | null
  getChildren(group, parentTag): string[]
  hierarchyAwareTopicMatch(videoTags, weights): number

口味导出（taste-profiles.mjs）：
  TASTE_TEMPLATES: TasteTemplate[]  — 7 个预定义口味模板
  buildTasteProfiles(taggedEvents): TasteProfile[]
  tasteProfileScore(videoTags, tasteProfiles): number

校验函数：
  isTaxonomyValue(field, value): boolean
  validateTaxonomyTags(tags): { valid, invalid, warnings }

降级路径：
  词表本身无降级——它是静态常量。
  使用方的降级：遇到非词表值时，各模块按自身规则处理：
    标注层 → 丢弃非法标签
    过滤层 → 忽略无法识别的标签
    画像层 → taxonomy-mapper 做语义映射
```

---

### 1.5 配件 5：硬约束过滤 + 多样化召回

**职责**：对内容池施加确定性硬排除规则（去重、抑制、场景排除、时长、可听性、画面依赖度），并通过多通道召回保证推荐多样性。**永远保留为工具，不随架构变化迁移**（设计约束 3）。

**马做不到的事**：LLM 无法保证 100% 遵守硬约束（如"绝对不推荐已 dislike 的视频"、"skip 后抑制恰好 3 轮"）。确定性规则必须由代码执行。

**复杂度验证**：三方评估一致认定不可替代。硬约束是推荐质量的底线保障——即使 LLM 终选再智能，它也不能推荐一个 3 分钟的视频给"通勤 10-42 分钟"的场景。

#### 接口契约

**漏斗第一层（内容池构建时）**：

```
入口函数：applyMultiScenePreFilter(videos, sceneCards)

输入：
  videos     — VideoItem[]（已标注）
  sceneCards — SceneCard[]（所有场景定义）

输出：
  {
    accepted: VideoItem[]   — 至少一个场景接纳的视频
    rejected: VideoItem[]   — 所有场景都排除的视频
    stats: { total, accepted, rejected, byReason }
  }

过滤规则（每条都是硬排除，无例外）：
  - 时长不在任何场景的 [min, max] 区间
  - topics 全部在所有场景的 exclude 列表中
  - content_types 全部在所有场景的 exclude 列表中
```

**漏斗第三层（按场景独立过滤）**：

```
入口函数：applySceneAwareFilter(videos, sceneCard)

输入：
  videos    — VideoItem[]（已标注 + 已过第一层）
  sceneCard — 单个 SceneCard

输出：
  {
    accepted: VideoItem[]
    rejected: VideoItem[]
    stats: { total, accepted, rejected, byReason }
  }

过滤规则：
  - 时长不在该场景的 [min, max] 区间 → 排除
  - topics 在该场景 exclude 列表中 → 排除
  - content_types 在该场景 exclude 列表中 → 排除
  - 可听性不满足场景要求 → 排除
  - 画面依赖度超过场景容忍度 → 排除
  - 情绪强度超过场景容忍度 → 排除
  - scene_fit_score < 场景阈值 → 排除
```

**推荐时硬排除（在 recommendForScene 内）**：

```
入口函数：checkEligibility(video, feedbackState, sceneId)

输入：
  video         — VideoItem
  feedbackState — FeedbackState（反馈状态机当前状态）
  sceneId       — 当前场景 ID

输出：
  { eligible: boolean, reason: string }

硬排除规则（任一命中即不合格）：
  - delivery_status 为 skipped 且 skip_remaining > 0 → 抑制中
  - content_feedback 为 "dislike" → 用户明确拒绝
  - scene_feedback[sceneId] 为 "not_fit_scene" → 场景级排除
  - delivery_status 为 "played" → 已播放过
  - 广告检测命中 → 排除
  - UP主在 blocked 列表 → 排除
```

**多样化召回**：

```
入口函数：selectRecallCandidates(scoredVideos, options)

输入：
  scoredVideos — { video, score, breakdown }[]（已评分、已过硬排除）
  options: { topN: 20 }

输出：
  VideoItem[]（Top 20，按多通道配额选入）

通道配额：
  40% — high_rule_score（高排序分）
  20% — following_update（关注 UP 主更新）
  20% — homepage_front（首页推荐前 30）
  20% — strong_interest_low_confidence（强兴趣但低置信度标签，保护探索）
  剩余 — 按 recall score 补满

降级路径：
  合格视频 < 20 条 → 有多少返回多少
  合格视频 = 0 → 返回空列表 + warning（上层需处理）
```

---

### 1.6 配件 6：反馈状态机

**职责**：精确跟踪每个视频的反馈状态（like/dislike/skip/not_fit_scene/later/played）和全局推荐轮次，维护 skip 抑制倒计时和反馈幂等性。

**马做不到的事**：精确计数和状态转换。memory 自然语言无法可靠实现"skip 后恰好抑制 3 轮"、"like 一次加 0.05 且不重复加"、"轮次推进后 skip 倒计时减 1"这类精确逻辑。

**复杂度验证**：反馈幂等性（同一 like 不重复生效）和 skip 倒计时是推荐循环的关键约束——没有它们，用户会反复看到已拒绝的视频。状态机复杂度直接服务于推荐体验。

#### 接口契约

```
反馈写入：
  applyFeedback(feedbackState, { profileId, sceneId, video, action })
  
  action 语义：
    "like"           → content_feedback = "like"，加分 +0.05（幂等：已 like 不重复）
    "dislike"        → content_feedback = "dislike"，硬排除（幂等）
    "not_fit_scene"  → scene_feedback[sceneId] = "not_fit_scene"，场景级排除
    "skip"           → delivery_status = "skipped"，skip_remaining = 3
    "later"          → delivery_status = "saved"（收藏标记）
    "played"         → delivery_status = "played"，降权 -0.3

推荐记录：
  recordRecommendation(feedbackState, { profileId, sceneId, video })
  
  效果：
    recommendation_round += 1
    last_recommended_by_scene[sceneId] = { videoId, round, timestamp }
    所有 skip_remaining > 0 的视频：skip_remaining -= 1

播放记录：
  recordPlayback(feedbackState, { profileId, video })
  
  效果：
    delivery_status = "played"

信号提取（供画像/推荐使用）：
  deriveUserFeedbackSignals(feedbackState)
  → { liked_uploaders, disliked_uploaders, liked_topics, ... }
  
  deriveSceneFeedbackSummary(feedbackState, sceneId)
  → { not_fit_videos, scene_penalty_tags, ... }

持久化：
  文件 → data/.feedback-state.<profileId>.json
  权限 → 0600（gitignored）
  格式 → schema 3.0

降级路径：
  状态文件损坏  → 创建空状态，损失历史反馈但不阻塞推荐
  状态文件不存在 → 创建空状态（首次使用）
```

**FeedbackState 结构示例**：

```json
{
  "schema_version": "3.0",
  "profile_id": "profile_tech_analyst",
  "recommendation_round": 42,
  "last_recommended_by_scene": {
    "scene_commute": {
      "videoId": "BV1xx411c7xx",
      "round": 42,
      "timestamp": "2026-07-22T08:30:00+08:00"
    }
  },
  "videos": {
    "BV1aa222b3cc": {
      "content_feedback": "like",
      "scene_feedback": {},
      "delivery_status": "played",
      "skip_remaining": 0,
      "signals": { "liked_at": "2026-07-20T19:00:00+08:00" }
    },
    "BV1dd444e5ff": {
      "content_feedback": "dislike",
      "scene_feedback": { "scene_sleep": "not_fit_scene" },
      "delivery_status": "available",
      "skip_remaining": 0,
      "signals": { "disliked_at": "2026-07-21T22:00:00+08:00" }
    }
  }
}
```

---

### 1.7 配件 7：完整画像存储

**职责**：存储、读写、快照完整的用户画像（Profile v3 四层浮点权重 + 交叉口味 + 消费偏好 + 回避列表）。

**马做不到的事**：完整画像包含 70+ 维度的浮点权重（long_term_weights + short_term_weights + feedback_adjustments + manual_overrides 四层合成），memory 总共 ~2200 字符，不可能存下。即使压缩，精度丢失会导致评分引擎输入失真。

**复杂度验证**：影子对比期间（§2），完整画像是打分引擎基线的数据源。对比结束后，如果加权打分被废弃，完整画像的去留将依据证据决定。但在此之前，它是必须保留的基线设施。

> **设计约束 2**：画像迁移仅限摘要（约 200–400 字）进 Hermes memory；完整结构化画像留外部存储。memory 是"语义投影"，不是业务真相源。

#### 接口契约

```
读写：
  readProfiles(path): Profile[]
  writeProfiles(path, profiles): void      — 原子写入（.tmp → rename）
  upsertProfile(path, value, options): { profile, isNew, changeReport }
    — 含断崖检测：任一维度变化 > 0.5 → 中断并报警
  updateProfile(path, profileId, updater): Profile

快照：
  snapshotProfiles(profiles, options): void
    — 写入 data/user-profiles-history/<YYYY-Www>.json

变化报告：
  buildProfileChangeReport(before, after): ChangeReport
  writeProfileChangeReport(report): void
    — 写入 data/user-profiles-history/<YYYY-Www>-changes.json

删除：
  deleteProfileData(options): void
    — 删除画像 + 关联快照 + 反馈状态（隐私合规）

持久化：
  文件 → data/user-profiles.json
  权限 → 0600（gitignored）

降级路径：
  画像文件损坏  → 尝试从最近周快照恢复；均不可用则创建空画像
  断崖检测触发  → 中断写入，保留旧画像，返回 warning
```

**Profile v3 摘要结构**（完整结构见 profile-schema.mjs）：

```json
{
  "schema_version": "3.0",
  "profile_id": "profile_tech_analyst",
  "display_name": "科技分析师",
  "interest_weights": {
    "topics": { "AI": 0.92, "科技": 0.88, "历史": 0.65, "治愈": 0.40 },
    "content_types": { "深度解析": 0.85, "知识科普": 0.72 },
    "creator_styles": { "学术派": 0.78, "叙事型": 0.60 }
  },
  "long_term_weights": { "topics": { "AI": 0.90, "科技": 0.85 } },
  "short_term_weights": { "topics": { "美食": 0.30 } },
  "feedback_adjustments": { "topics": { "游戏": -0.15 } },
  "manual_overrides": {},
  "taste_profiles": [
    { "template": "严肃学习", "weight": 0.82 },
    { "template": "沉浸叙事", "weight": 0.55 }
  ],
  "consumption_preferences": {
    "preferred_duration_minutes": [10, 45],
    "preferred_energy_level": "medium"
  },
  "avoidances": {
    "topics": ["游戏实况"],
    "uploaders": []
  }
}
```

**画像摘要（进 Hermes memory 的投影）**：

```
用户画像摘要（2026-07-22）：
身份：AI短片创作者
强偏好：AI/科技(0.9) > 历史(0.7) > 人文(0.5)
内容类型：深度解析 > 知识科普 > 纪录片
通勤场景：知识口播 10-42min，排除游戏/搞笑
睡前场景：低刺激人文/治愈 18-90min
近期变化：美食兴趣上升，游戏持续排斥
口味标签：严肃学习型(0.82)、沉浸叙事型(0.55)
```

> 摘要约 200–300 字，为 Hermes 终选提供上下文。摘要丢失精度是预期的——它是冷启动辅助，不是核心依赖（遵循 PRIVACY.md）。

---

## §2 影子对比方案

### 2.1 对比协议

**目标**：裁决打分引擎的加权评分部分（`scoreVideoForScene` 中的 5 维加权求和）是否可被 Hermes 终选替代。

**方法**：每次推荐时，同一输入同时产出两个结果，只记录不切换。

```
                        同一输入
                          │
        ┌─────────────────┼─────────────────┐
        ▼                                    ▼
    Path A（基线）                        Path B（影子）
    现有完整打分引擎                      硬约束过滤 + Hermes 终选
        │                                    │
        ▼                                    ▼
  recommendForScene()                  shadowHermesSelect()
  5维加权 → Top-1                      硬排除 → 简化排序 → Top-10
        │                              → 发给 Hermes → Top-1
        ▼                                    │
  ┌──────────┐                              ▼
  │ 展示给用户 │                        ┌──────────┐
  │ (真实服务) │                        │ 只记录到  │
  └──────────┘                        │ 影子日志  │
                                      └──────────┘
```

**Path A（基线 — 现有链路）**：
1. `checkEligibility`（硬排除）
2. `scoreVideoForScene`（5 维加权：user_profile×0.34 + scene_fit×0.42 + quality×0.12 + freshness×0.06 + novelty×0.06）
3. `selectRecallCandidates`（多通道 Top-20）
4. 取 Top-1 展示给用户

**Path B（影子 — 待验证链路）**：
1. `checkEligibility`（同 Path A，硬排除）
2. `calculateSceneFitScore`（仅场景匹配，作为粗筛阈值，不做用户画像加权）
3. 简化排序：`sceneFitScore × 0.6 + qualityScore × 0.3 + freshnessScore × 0.1`
4. 取 Top-10 候选
5. 构造 Hermes 终选提示词（见下方模板）
6. Hermes 从 Top-10 中选 Top-1 + 输出推荐理由

**Hermes 终选提示词模板**：

```
你是一个个人 B 站内容推荐助手。请根据用户画像和当前场景，从以下 10 个候选视频中选出最适合的 1 个。

【用户画像摘要】
{profile_summary}   ← 约 200-300 字，来自配件 7 的摘要投影

【当前场景】
场景：{scene_name}（{scene_description}）
注意力：{attention_level} | 时长偏好：{duration_range} | 可听性要求：{listenability}

【候选视频】（共 {n} 条）
1. 《{title}》| UP主：{uploader} | 时长：{duration}min | 主题：{topics} | 类型：{content_types} | 质量分：{quality_score}
2. ...
...

请输出：
- 选择的视频编号
- 一句话推荐理由（30字以内）
- 简要说明为什么排除了其他候选
```

**Hermes 输出校验**：
- 选择的编号必须在 1–10 范围内
- 理由必须为自然语言（非空、非纯标点）
- 输出不合格 → 该次影子结果标记为 `hermes_invalid`，不纳入统计

### 2.2 指标定义

| 指标 | 定义 | 采集方式 | 用途 |
|------|------|----------|------|
| **Path A 接受率** | 用户未要求"换一个"的推荐占比 | 用户行为：accepted / (accepted + switched) | 基线质量 |
| **Path B 一致率** | Path B 的 Top-1 与 Path A 的 Top-1 是同一视频的占比 | 日志比对 | 衡量加权打分是否有区分度 |
| **Path B 命中率** | 当 Path A 被接受时，Path B 的 Top-1 也在用户可能接受的范围内（Path A Top-5）的占比 | 日志比对 | 衡量 Hermes 选择质量 |
| **差异化优势率** | 当 Path A 被拒绝时，Path B 的 Top-1 与 Path A 不同的占比 | 日志比对 | 衡量 Hermes 是否在 Path A 失败处有更好选择 |
| **"换一个"频率** | 每次推荐后用户要求更换的频率 | 用户行为计数 | 总体不满意度 |
| **重复推荐率** | 近 10 次推荐中出现相同视频的比例 | 日志回看 | 推荐多样性 |
| **理由可信度** | Path B 的推荐理由被人工评分为"合理"的比例（1-5 分） | 人工回看评分 | Hermes 决策透明度 |
| **响应时间** | Path A 和 Path B 各自的推荐耗时 | 计时日志 | 性能可行性 |

### 2.3 日志格式

每次推荐记录一条影子日志，存入 `data/shadow-comparison/` 目录。

**文件命名**：`shadow-{YYYY-MM-DD}-{HH:mm:ss}-{sceneId}.json`

**单条日志结构**：

```json
{
  "schema_version": "1.0",
  "timestamp": "2026-07-25T08:32:15+08:00",
  "scene_id": "scene_commute",
  "profile_id": "profile_tech_analyst",
  "recommendation_round": 43,

  "input_snapshot": {
    "pool_size": 320,
    "eligible_count": 185,
    "profile_summary": "AI短片创作者，强偏好AI/科技/历史..."
  },

  "path_a": {
    "top1_video_id": "BV1xx411c7aa",
    "top1_title": "【深度】GPT-5 架构解析",
    "top1_score": 0.847,
    "top1_breakdown": {
      "user_profile": 0.312,
      "scene_fit": 0.368,
      "quality": 0.098,
      "freshness": 0.042,
      "novelty": 0.027
    },
    "top5_video_ids": ["BV1xx411c7aa", "BV1yy222d3bb", "..."],
    "latency_ms": 45
  },

  "path_b": {
    "candidates_count": 10,
    "candidates": [
      {
        "rank": 1,
        "video_id": "BV1zz333e4cc",
        "title": "AI 安全的十个关键问题",
        "simple_score": 0.72,
        "topics": ["AI", "科技"],
        "duration_min": 22
      }
    ],
    "hermes_pick": {
      "rank": 3,
      "video_id": "BV1ww444f5dd",
      "title": "从 Transformer 到 Mamba：架构演进史",
      "reason": "结合用户AI偏好和通勤时长，深度解析类最匹配"
    },
    "hermes_valid": true,
    "latency_ms": 3200
  },

  "comparison": {
    "same_top1": false,
    "path_b_pick_in_path_a_top5": true,
    "path_a_score_of_path_b_pick": 0.791
  },

  "user_outcome": null
}
```

**用户反馈补录**：推荐展示后，用户的行为（accepted / switched / liked / disliked）异步写回 `user_outcome` 字段：

```json
"user_outcome": {
  "action": "accepted",
  "feedback": "like",
  "switched_count": 0,
  "recorded_at": "2026-07-25T09:15:00+08:00"
}
```

**日志隐私边界**：
- ✅ 存储：公开视频元信息（videoId, title, topics, duration）
- ✅ 存储：匿名化场景/画像标识（scene_commute, profile_tech_analyst）
- ✅ 存储：评分数值和推荐理由
- ❌ 不存储：用户真实身份信息
- ❌ 不存储：B站账号/Cookie/UID
- 文件权限：0600（gitignored）

### 2.4 样本量与周期

| 参数 | 建议值 | 说明 |
|------|--------|------|
| 样本量 | **20–30 次真实推荐** | 每次推荐产出一条影子日志 |
| 周期 | **约 2–4 周** | 按每天 1–2 次推荐估算 |
| 场景覆盖 | 每个场景至少 5 次 | 4 个场景 × 5 次 = 20 次最低 |
| 人工评审 | 对比结束后一次性回看 | 产品负责人评估理由可信度（1-5 分） |

> ⚠️ 具体样本量与周期需产品负责人最终确认。

### 2.5 退出标准

**裁决矩阵**：

| 条件组合 | 裁决 | 后续动作 |
|----------|------|----------|
| Path B 一致率 ≥ 70% **且** Path A 接受率 ≤ 60% | **废弃加权打分** | 加权打分复杂度没有换来更好结果，Hermes 终选足够 |
| Path B 一致率 ≥ 70% **且** Path A 接受率 > 60% | **废弃加权打分** | 两者选择高度一致，加权打分是冗余复杂度 |
| Path B 一致率 < 50% **且** Path A 接受率 > 70% **且** 理由可信度 < 3.0 | **保留加权打分** | 加权打分明显优于 Hermes 终选 |
| 其他情况 | **延长影子对比** | 再跑 10–15 次，补充数据后重新裁决 |

**额外硬性否决条件**（任一满足即保留打分引擎）：
- Hermes 终选超时率 > 20%（单次 > 30 秒）
- Hermes 输出不合格率 > 15%（无法解析选择编号或理由）
- Path B 响应时间中位数 > 15 秒（用户体验不可接受）

**补充说明**：
- "废弃加权打分"不等于删除代码——先将其降级为可选路径，保留 3 个月后无人使用再物理删除。
- "保留加权打分"意味着打分引擎升级为正式配件（加入 §1 配件清单），后续按配件标准维护。

### 2.6 降级兜底

影子对比期间的异常处理：

| 异常场景 | 处理 |
|----------|------|
| Hermes 终选超时（>30s） | Path B 该次标记 `hermes_timeout`，不纳入统计；用户照常看到 Path A 结果 |
| Hermes 输出不合格 | Path B 该次标记 `hermes_invalid`，不纳入统计 |
| Path A 评分引擎异常 | 降级为简化打分（只用 scene_fit + quality），日志标记 `path_a_degraded` |
| 内容池为空或过小 | 跳过该次影子对比，日志标记 `pool_insufficient` |
| 影子日志写入失败 | 不阻塞推荐流程，Path A 正常执行；日志丢失计入 `data/shadow-comparison/errors.log` |

**核心原则**：影子对比的任何异常都不能影响用户的正常推荐体验。Path A 是生产路径，Path B 是观测路径。

---

## §3 模块处置计划

### 3.0 总览

```
                    模块处置路线图
                    
  ┌─────────────┐   ┌──────────────┐   ┌──────────────┐
  │ 阶段 0       │   │ 阶段 1        │   │ 阶段 2        │
  │ 影子对比运行  │──→│ 按证据决策    │──→│ 执行拆除      │
  │ 2-4 周       │   │ 1-2 天        │   │ 分批进行      │
  └──────┬──────┘   └──────┬───────┘   └──────┬───────┘
         │                  │                   │
    可提前拆除：          裁决：             执行：
    • visualizer       • 打分引擎去留      • 拆除确认项
    • scheduler        • 画像拆分启动      • 画像迁移
    • weekly-refresh     时机              • 反馈拆分
```

### 3.1 拆除项

以下 3 个模块与 Hermes 原生能力完全重叠（TASK-008 三方一致），**可在影子对比开始前安全拆除**。

#### 3.1.1 profile-visualizer.mjs

| 属性 | 说明 |
|------|------|
| **文件** | `src/user-memory/profile-visualizer.mjs` |
| **功能** | CLI 文本渲染画像（四层权重表 + 层级树 + 口味柱状图） |
| **为什么可拆除** | 用户直接问 Hermes"我的画像是什么样"即可获得自然语言描述，CLI 面板无人使用 |
| **前置条件** | ① 画像摘要投影（§1.7）已可生成 ② 确认无其他模块 import 此文件 |
| **拆除步骤** | 1. 搜索全项目 `import.*profile-visualizer` 确认无引用<br>2. 删除 `src/user-memory/profile-visualizer.mjs`<br>3. 删除 `tools/` 下引用此模块的 CLI 入口<br>4. 删除相关测试文件<br>5. 从 `package.json` scripts 移除 `show-profile` / `profile` 命令 |
| **回退方案** | git revert 即可恢复；且画像数据完整保留，只是展示方式变了 |

#### 3.1.2 scheduler.mjs

| 属性 | 说明 |
|------|------|
| **文件** | `src/data-collection/scheduler.mjs` + `scripts/schedule-daily-update.sh` |
| **功能** | 生成 crontab 条目（每天 15:00 北京时间更新内容池） |
| **为什么可拆除** | Hermes 原生支持 cronjob 定时任务，不需要自建调度 |
| **前置条件** | ① Hermes 侧配置好等效的定时任务 ② 验证 `scripts/update-content-pool.mjs` 可独立运行（不依赖 scheduler.mjs 的 cron 常量） |
| **拆除步骤** | 1. 确认 `update-content-pool.mjs` 不 import scheduler<br>2. 删除 `src/data-collection/scheduler.mjs`<br>3. 删除 `scripts/schedule-daily-update.sh`<br>4. 删除相关测试 |
| **回退方案** | git revert；或手动 `crontab -e` 添加等效条目 |

#### 3.1.3 weekly-profile-refresh.mjs

| 属性 | 说明 |
|------|------|
| **文件** | `scripts/weekly-profile-refresh.mjs` + `scripts/schedule-weekly-profile-refresh.sh` + launchd plist 模板 |
| **功能** | 每周日重算画像（加载历史→LLM标签→语义映射→合成→快照） |
| **为什么可拆除** | Hermes 可通过对话或定时任务触发画像更新；重算逻辑中的 LLM 调用和语义映射由 Hermes 本身完成 |
| **前置条件** | ① Hermes 侧有等效的画像更新能力（至少能通过对话触发 `profile-builder` 重算） ② 确认画像快照机制仍可由 `profile-store.snapshotProfiles` 独立调用 |
| **拆除步骤** | 1. 删除 `scripts/weekly-profile-refresh.mjs`<br>2. 删除 `scripts/schedule-weekly-profile-refresh.sh`<br>3. 删除 launchd plist 模板<br>4. 删除相关测试<br>5. 卸载已安装的 launchd 任务（`launchctl unload`） |
| **回退方案** | git revert + `launchctl load` 恢复 |

### 3.2 拆分项

以下 2 个模块需要拆分：一部分迁移到 Hermes，一部分留在外部。

#### 3.2.1 画像拆分

**原则**：摘要进 memory / 完整数据留外部（设计约束 2）。

```
                    画像拆分方案
                    
  ┌─────────────────────────────────────────────┐
  │  完整画像（Profile v3）— 留外部存储            │
  │  data/user-profiles.json                     │
  │  四层浮点权重 + 交叉口味 + 消费偏好 + 回避列表   │
  │  ↓                                           │
  │  profile-store.mjs 继续维护                   │
  │  profile-schema.mjs 继续维护                  │
  │  feedback-applier.mjs 继续维护                │
  └────────────────────┬────────────────────────┘
                       │ 投影生成（每次画像更新时）
                       ▼
  ┌─────────────────────────────────────────────┐
  │  画像摘要（~200-400 字）— 进 Hermes memory    │
  │                                              │
  │  生成规则：                                    │
  │  1. 取 interest_weights 中 top-5 topics       │
  │  2. 取 top-3 content_types                    │
  │  3. 取 top-2 creator_styles                   │
  │  4. 附加消费偏好（时长/能量级）                  │
  │  5. 附加回避列表（如有）                        │
  │  6. 附加近期变化（短期权重 vs 长期权重差异）       │
  │  7. 附加口味标签（top-2 taste_profiles）        │
  │  总字符控制在 200-400 字以内                    │
  └─────────────────────────────────────────────┘
```

**迁移步骤**（在影子对比开始后执行）：

1. 实现 `generateProfileSummary(profile): string` 函数——纯函数，无副作用
2. 在每次 `upsertProfile` 后自动调用，将摘要写入指定位置（供 Hermes 读取）
3. 影子对比中 Path B 使用此摘要作为 Hermes 终选的输入
4. 对比结束后，根据裁决结果决定是否进一步简化画像存储

**不迁移的部分**：
- 四层权重合成逻辑（`composeInterestWeights`）——打分引擎依赖
- 断崖检测（`upsertProfile` 的 0.5 阈值）——数据完整性保护
- 周快照（`snapshotProfiles`）——画像演化追溯
- feedback-applier 的增量更新——反馈到画像的精确传导

#### 3.2.2 反馈拆分

**原则**：简单信号走对话 / 状态机留结构化存储（设计约束 5）。

```
                    反馈拆分方案
                    
  ┌─────────────────────────────────────────────┐
  │  简单信号 — 走 Hermes 对话                    │
  │                                              │
  │  用户说"不太喜欢这个" → Hermes 理解意图         │
  │  用户说"这个好！" → Hermes 理解意图             │
  │  用户说"换一个" → Hermes 理解意图               │
  │                                              │
  │  Hermes 将意图翻译为结构化 action 调用配件 6：   │
  │  "不喜欢" → applyFeedback(action: "dislike")   │
  │  "好！"   → applyFeedback(action: "like")      │
  │  "换一个" → applyFeedback(action: "skip")      │
  └────────────────────┬────────────────────────┘
                       │ 调用
                       ▼
  ┌─────────────────────────────────────────────┐
  │  状态机 — 留结构化存储（配件 6）                │
  │                                              │
  │  精确执行：                                    │
  │  - dislike → 硬排除，永不再推                   │
  │  - like → +0.05 加分，幂等防护                 │
  │  - skip → 抑制 3 轮，倒计时精确递减              │
  │  - not_fit_scene → 场景级排除                  │
  │  - played → 降权 -0.3                         │
  │  - 推荐轮次推进 + skip 倒计时批量递减            │
  └─────────────────────────────────────────────┘
```

**迁移步骤**：

1. **Phase 1（影子对比期间）**：无变化。反馈仍通过 CLI 手动触发，状态机照常工作。
2. **Phase 2（影子对比后，如果 Hermes 终选被证明可行）**：
   - Hermes 接管反馈入口——用户通过对话表达 like/dislike/skip
   - Hermes 将自然语言映射为 `{ action, videoId, sceneId }`
   - 调用反馈状态机配件（配件 6）执行精确操作
   - 状态机本身不变，只是调用入口从 CLI 变为 Hermes
3. **Phase 3（如需进一步简化）**：
   - 评估 skip 3 轮倒计时是否可简化为 Hermes 记住"跳过"并自行过滤
   - 如果简化可行，将 skip 逻辑迁移到 Hermes，状态机只保留 like/dislike/played
   - 但 Phase 3 是否执行取决于 Phase 2 运行一段时间后的效果

### 3.3 顺序约束

```
时间线：

  Week 0 ──────────────────────────────────────────────
  │
  │  ✅ 可立即拆除（不依赖影子对比证据）：
  │    • profile-visualizer.mjs
  │    • scheduler.mjs + schedule-daily-update.sh
  │    • weekly-profile-refresh.mjs + schedule-weekly-profile-refresh.sh
  │
  │  ✅ 可立即开始：
  │    • 实现 generateProfileSummary 函数
  │    • 实现影子对比日志框架
  │    • 实现 Path B 管线（硬排除 → 简化排序 → Hermes 终选）
  │
  Week 1-4 ──────────────────────────────────────────────
  │
  │  🔄 影子对比运行中（20-30 次真实推荐）
  │    • 每次推荐记录影子日志
  │    • 不切换生产路径
  │    • 打分引擎全程作为基线运行
  │
  Week 4-5 ──────────────────────────────────────────────
  │
  │  📊 影子对比裁决
  │    • 产品负责人查看指标 + 人工评审理由可信度
  │    • 按退出标准（§2.5）做裁决
  │
  │  分支 A：废弃加权打分
  │    → 打分引擎降级为可选路径
  │    → 启动反馈拆分 Phase 2（Hermes 接管反馈入口）
  │    → 3 个月后无人使用，物理删除加权打分代码
  │
  │  分支 B：保留打分引擎
  │    → 打分引擎升级为正式配件（加入配件清单）
  │    → 画像存储维持现状（不进一步简化）
  │    → 评估是否仍有简化空间（如减少评分维度）
  │
  │  分支 C：延长影子对比
  │    → 再跑 10-15 次
  │    → 回到裁决步骤
```

**硬性顺序规则**：

1. **任何删除都发生在证据之后**——除了上述 3 个可提前拆除的模块（与影子对比无关）。
2. **影子对比必须先于打分引擎的任何修改**——对比期间打分引擎代码冻结。
3. **画像拆分的 `generateProfileSummary` 是影子对比的前置依赖**——Path B 需要它提供 Hermes 输入。
4. **反馈拆分 Phase 2 依赖影子对比裁决**——只有在 Hermes 终选被证明可行后才启动。
5. **物理删除有 3 个月冷却期**——降级为可选后代码保留，观察无人使用后再删。

---

## §4 开发任务拆分建议

> 本节为技术负责人对 TASK-010（实施任务）的预估建议，需产品负责人批准后创建。

| 子任务 | 估算工作量 | 前置依赖 | 优先级 |
|--------|-----------|----------|--------|
| 实现 `generateProfileSummary` 函数 + 测试 | 0.5 天 | 无 | P0 — 影子对比的前置 |
| 实现影子对比日志框架（写入/读取/统计） | 1 天 | 无 | P0 |
| 实现 Path B 管线（简化排序 + Hermes 终选调用） | 1.5 天 | 摘要函数 | P0 |
| 在 `recommendForScene` 中集成影子对比（并行执行 A/B） | 1 天 | 日志框架 + Path B | P0 |
| 拆除 profile-visualizer + 相关测试 | 0.5 天 | 确认无引用 | P1 — 可提前 |
| 拆除 scheduler + weekly-refresh + 相关测试 | 0.5 天 | Hermes 定时任务就绪 | P1 — 可提前 |
| 影子对比统计报告工具（汇总指标） | 0.5 天 | 日志框架 | P2 — 对比结束后 |

**总估算**：约 5–6 个开发日。

---

## §5 需要产品负责人确认的事项

设计完成后，提请产品负责人通过 Hermes 确认：

1. **影子对比的样本量与周期**：建议 20–30 次真实推荐（约 2–4 周），是否接受？
2. **退出标准的裁决矩阵**（§2.5）：特别是"一致率 ≥ 70% 且接受率 ≤ 60% → 废弃"这条，是否合理？
3. **可提前拆除的 3 个模块**（§3.1）：是否同意在影子对比开始前即拆除？
4. **是否批准创建 TASK-010 实施任务**。
5. 设计中若触及隐私边界调整，逐项确认。

---

*本文档为 TASK-009 的定稿设计输出，替代原产品方案。下一步由产品负责人确认后进入 TASK-010 实施。*
