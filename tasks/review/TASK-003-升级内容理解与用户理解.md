# 任务卡：升级内容理解与用户理解

**任务编号**：TASK-003  
**任务标题**：升级内容理解（LLM标签引擎）+ 建立真实用户画像与场景  
**状态**：ACCEPTED
**当前负责人**：Hermes（准备复盘）
**创建日期**：2026-07-19  
**负责人**：待分配

---

## 开发实施报告（2026-07-20）

### QA 修复回合进展

- **修复项 1 已完成**：使用产品负责人配置的 `deepseek-v4-flash` 完成真实内容池更新。最终提交池共 350 条，其中 `llm-v1` 345 条、`rule-v1` 降级 5 条；10 次调用全部成功，估算成本 `$0.012102`。“这波躺赢了”（`BV1KKKn6HE67`）为“娱乐/搞笑 + 幽默吐槽”，不含“科技/工作流”。
- **黄金集已达标**：30 条固定输入快照不再依赖每日池是否仍包含旧 BVID；真实模型连续评测得到 84.2%、82.8%、84.1%，均严格高于 80%，最后一次 30/30 标注成功，估算成本 `$0.001924`。
- **修复项 2 已完成**：全部运行时 Scene Card 与用户画像共同形成需求；taxonomy + category mapping 负责标签到分区的反向映射，不按场景 ID 特判。新增/修改场景、专注音乐配额提升、动态 LLM 场景枚举和真实构建计划均有自动化测试。
- **修复项 3 已完成**：科技画像 + 专注工作场景的 Top 3 都是 `low`/`very_low` 信息密度和 `high`/`very_high` 可听性内容，不含高信息影视、动画或游戏；Top 1 为环境音解压视频，信息密度 `very_low`、可听性 `very_high`、画面依赖 `very_low`。
- **修复项 4 已完成**：连续更新实测缓存 239/350（68.29%），超过 60%；质量报告完整写入 `collection_summary.tagging_quality`。该次更新的新增批次随后收到服务商 HTTP 402 并按设计降级，因此未保留低质量结果，最终签入的是前一次无调用失败、345 条 `llm-v1` 的自动备份版本。
- **稳定性补修**：真实模型配置只供生产更新使用，更新脚本启动的回归测试会移除模型环境变量，避免单元测试误发真实请求或因 120 秒超时触发假回滚。
- **安全处理**：`.env` 权限已收紧为 `0600`，且仍由 Git 忽略；任务卡、日志、测试输出和提交内容均不包含 API Key。

### 实施结果

已按技术方案 v2 从任务 3.0 到 3.8 完成工程实现，并保持推荐引擎核心算法不变：

1. 新增 `taxonomy.mjs` 作为规范词表单一来源，schema 同时支持 `rule-v1` 与 `llm-v1`，拒绝词表外标签和错误状态组合。
2. 新增零依赖 LLM 客户端、Prompt 与 LLM Enricher；支持 OpenAI Responses strict JSON Schema 及兼容服务商的 Chat Completions JSON 输出、15 条/批、默认 4 并发、7 天 ID+标题缓存、指数退避、逐条降级，以及 30 次调用/40 万 Token/2 美元硬预算。
3. 内容池在最终候选集上执行 LLM 增强并输出质量、缓存、成本与抽样报告；无密钥、API 失败、越界输出或超预算时继续使用 `rule-v1`。
4. `scene_focus` 从“学习工作”改为“专注工作”：低信息、低画面依赖的背景音定位；规则标签与采集规划同步支持白噪音、环境音和氛围音乐。供给盘点发现原池环境音供给不足，因此采用技术方案 v2 的方案 A，增加音乐分区供给。
5. 新增隐私受控的真实画像生成工具。只读取关注名称/视频标题与收藏标题/UP 主/分区；必须显式 `--confirm-send`，真实输入默认不提交，avoidance 仅接受用户单独明确提供。
6. 建立 30 条固定输入快照黄金集与分字段评价器。rule-v1 基线为 49.3%；真实 llm-v1 连续三次评测均超过 80%。

### 主要新增文件

- `src/recommendation-core/taxonomy.mjs`
- `src/data-collection/llm-client.mjs`
- `src/data-collection/llm-prompts.mjs`
- `src/data-collection/llm-enricher.mjs`
- `tools/generate-user-profile.mjs`
- `tools/evaluate-video-tags.mjs`
- `data/evaluation/video-tagging-golden-set.json`
- `data/user-data/README.md` 与两份脱敏示例文件
- 对应的 taxonomy/schema、LLM、画像、评价、构建器和推荐回归测试

### 自动化验证证据

- `npm test`：98/98 通过。
- `npm run test:coverage`：行覆盖率 93.72%，分支覆盖率 74.99%，函数覆盖率 94.61%。
- LLM Mock 集成：300 条候选全部可生成合法 `llm-v1`，预算与质量报告符合契约。
- 缓存：Mock 的 70% 重复样本命中率为 70%；真实连续更新命中率为 68.29%，均超过 >60% 门槛。
- 专注场景：真实当前池 Top 3 不含高信息影视/动画/游戏，也不含 `high`/`very_high` 信息密度。
- JSON 解析、`git diff --check` 和敏感凭证模式扫描通过；仓库中未发现真实 API Key、Cookie 或 Token。

### 交由 QA / 产品负责人验证

- 当前环境没有产品负责人的真实关注/收藏文件，因此未生成、也未伪造 `profile_real_user`。需产品负责人提供已授权的最小化导出数据并显式确认发送。
- 当前签入的内容池已经过真实模型增强；技术负责人应独立复跑任务卡下方命令并抽查关键反例。若服务商仍返回 HTTP 402，需先恢复该账号可调用状态再做在线复现；离线回归不受影响。
- 通勤、睡前、专注工作至少三个场景的“是否合理”属于主观产品验收，仍由产品负责人判断。
- 本报告仅表示开发提交 `READY_FOR_REVIEW`，不代表 QA 或产品验收通过。

---

## 产品定义（由 Hermes 填写）

### 用户问题

TASK-002 完成了"真实B站数据能进来"的管道，但推荐结果仍然离谱。用户通过手动验收发现了两个关键问题：

1. **视频标签不准**：一个娱乐搞笑视频被标注为"科技/工作流"，推荐理由和实际内容完全不符
2. **用户理解缺失**：目前的用户画像是从原项目迁移的模拟数据，跟用户的真实偏好没有任何关系；Scene Card（聚焦工作场景竟推荐信息密度极高的科技内容而非白噪音/轻音乐）也是模拟数据，没有针对用户的真实使用场景重新设计

**根因**：整个推荐系统有三层，其中两层是"假的"：
- 内容理解层 → 只靠规则引擎，标签不准
- 用户理解层 → 假画像 + 假场景
- 推荐引擎 → （只有一个是真的）

### 为什么值得解决

- 如果不解决这两层，无论数据多真实，推荐结果永远是错的
- 标签不准 + 画像不准 → 推荐结果离谱 → 用户不信任整个系统

### 本次范围

**明确要做：**

**A. 内容理解升级（LLM标签引擎）**
1. 用 LLM 替换当前的 Rule-based Tagger
2. 输入：视频标题、简介、时长、分区、UP主、基础统计
3. 输出：准确的 topics、content_types、creator_styles、场景适配标签
4. 保持与现有 schema 兼容

**B. 用户理解建立（真实用户画像）**
1. 用用户已授权的B站数据（关注列表、收藏夹等）构建真实用户画像
2. 画像数据结构兼容现有 user-profiles.json 格式

**C. 场景重新设计（Scene Card）**
1. 重新审视 4 个预设场景：通勤、睡前助眠、学习工作、收音机人声杂谈
2. 根据用户真实使用场景调整场景规则
3. 特别修正"专注场景"的内容定位（应偏好白噪音/轻音乐/氛围音，而非高信息密度工作内容）

**明确不做：**
- 不做推荐引擎本身的算法改动（推荐引擎是好的，只是输入错了）
- 不做新的数据采集管道
- 不做新的数据来源（继续使用 TASK-002 的采集管道）

### 成功标准

**内容理解层面：**
- [ ] LLM 标签引擎能准确标注视频的 topics、content_types、creator_styles
- [ ] 10个随机样本中，标签准确率 > 80%（人工手动验证）
- [ ] 不再出现"娱乐搞笑视频被标为科技"的离谱错误
- [ ] 标签兼容现有 schema，`validator` 校验通过

**用户理解层面：**
- [ ] 有一个基于你真实数据的用户画像文件
- [ ] 画像数据至少包含你的真实兴趣 topics（AI/编程/VFX/影视等）和 avoidance
- [ ] Scene Card 重新设计后，专注场景不再推荐高信息密度内容

**集成验证：**
- [ ] 新画像 + 新场景 + 旧推荐引擎 → 推荐结果符合直觉
- [ ] 所有现有测试通过
- [ ] 你手动验证至少 3 个场景的推荐结果感到"合理"

### 隐私边界

**用户已授权：**
- ✅ 读取你的B站关注列表、收藏夹（用于构建真实画像）
- ❌ 不收集观看历史、Cookie、Token、密码

### 成功标准的验证方式

| 标准 | 验证方式 | 谁验证 |
|------|----------|--------|
| 标签准确率 > 80% | 随机抽取10个视频，人工判断标签是否正确 | 产品负责人 |
| 不再出现离谱标注 | 检查 QA 报告中的标注准确性测试 | 技术负责人 |
| 真实画像可用 | 检查画像文件是否包含你的实际兴趣主题 | 产品负责人 |
| 场景内容合理 | 每个场景跑一次推荐，判断内容是否符合场景 | 产品负责人 |

---

## Hermes 的初步观察（供参考，不是限制）

### TASK-002 中发现的已知问题

1. **用户画像是模拟数据**：3个画像都是从原项目迁移的，跟用户的真实偏好无关
2. **标签引擎问题已暴露**：QA 中的"这波躺赢了"是娱乐搞笑视频，被标注为"科技/工作流"推荐给了"专注场景"
3. **场景定位问题**："专注"场景需要的是背景音（白噪音/轻音乐），而不是信息密度高的知识内容
4. **标签准确度未知**：当前 Rule-based Tagger 只靠分区ID和标题关键词，未经过任何准确度测试

### 架构影响

**现有的管道不需要改动**：
```
B站API → API Client → Pool Builder → [内容理解层] → content-pool.json
                                                    ↓
用户的真实画像 + 真实场景 → [推荐引擎] → 推荐结果
```

**需要替换的只是"内容理解层"和"用户理解层"这两个模块**。

### 用户已知的偏好数据

从记忆中可以提取的用户真实偏好：
- AI/编程(Codex) ⭐⭐⭐⭐⭐
- VFX/特效(Nuke/Flame/Blender) ⭐⭐⭐⭐⭐
- 影视娱乐 ⭐⭐⭐⭐
- 科技数码 ⭐⭐⭐⭐
- 人文历史/军事 ⭐⭐⭐⭐
- 财经商业 ⭐⭐⭐⭐
- 美食探店 ⭐⭐⭐
- 音乐(爵士/古典/非洲鼓) ⭐⭐⭐
- 脱口秀/读书/小说 ⭐⭐

**技术负责人应独立验证这些偏好是否仍然准确，不要盲信。**

---

## 技术方案（由技术负责人填写）

### 问题分类

**核心问题**：代码实现 + 系统架构

当前推荐系统三层中两层使用模拟数据：
1. **内容理解层**：rule-based tagger 标签准确度低（置信度标记为 low_confidence），导致"娱乐搞笑视频被标为科技"
2. **用户理解层**：用户画像和 Scene Card 都是从原项目迁移的模拟数据，与真实用户无关

**不是研究问题**：主流 LLM（GPT-4/Claude Opus/Sonnet）已被证明有足够的语义理解能力处理视频内容标注。这是工程实现问题，不需要前沿研究。

### 对产品负责人疑问的专业判断

**方向A（搜集前沿/成熟案例和资料）：部分需要**

理由：
1. **研究型知识库：不需要**。内容标注和用户画像构建是成熟的 NLP 应用场景，主流 LLM 开箱即用。建立研究型知识库的成本高（需要评估、过滤、更新），而收益有限。
2. **小型评价数据集：建议做**。25-30 条人工标注的黄金集，成本低（2-3 小时），但：
   - 直接支撑 ">80%" 验收标准（统计学上站得住）
   - 支持 prompt 迭代时的回归测试
   - 支持备选方案2（切换开源模型时的质量基准）
3. 快速验证 > 过度准备：先用现有 LLM 实现 MVP，根据实际效果迭代

**方向B（直接引入LLM）：推荐，这是工程问题**

理由：
1. **内容理解**：给 LLM 提供标题、简介、时长、分区、UP主，让它输出结构化标签 → 标准的文本分类 + 属性提取任务
2. **用户理解**：给 LLM 提供用户关注列表、收藏夹（标题、UP主、分区），让它总结用户兴趣 → 标准的文本聚合 + 偏好推断任务
3. **已有成功案例**：
   - OpenAI Function Calling / Structured Outputs：视频标注、内容审核
   - Claude 3.5 Sonnet：用户画像生成、偏好建模
   - 本项目 schema 已定义，是约束性任务，LLM 表现稳定
4. **不需要训练**：零样本或少样本即可达到可用质量，无需标注数据集

**结论**：直接使用 LLM API，快速实现 → 验证效果 → 迭代优化。建议建立小型评价数据集（支撑验收和迭代），但不建议投入时间建立研究型知识库。

### 推荐方案

#### A. 内容理解升级：LLM 标签引擎

**架构变更**：
```
现有：B站API → rule-based-tagger → content-pool.json
改为：B站API → rule-based-tagger → LLM-enricher → content-pool.json
                     ↓                      ↓
                 粗标签(rule-v1)        精准标签(llm-v1)
```

**保留 rule-based-tagger 的原因**：
1. 作为 LLM 的输入上下文（分区信息、初步推断）
2. LLM 失败时的降级方案
3. 成本控制：先用规则过滤明显不合格内容（广告、短视频），减少 LLM 调用量

**LLM Enricher 设计**：

**输入**：
```javascript
{
  video_id: "BV1234567890",  // 用于缓存查询
  title: "标题",
  // description: "简介",  // 注意：现有 VideoItem schema 不持久化 description
  duration_seconds: 1200,
  up_name: "UP主",
  platform_category: "科技",
  rule_tags: {  // rule-based-tagger 的初步推断
    topics: ["科技", "AI"],
    content_types: ["深度分析"],
    // ...
  }
}
```

**注意**：现有 schema 不持久化 `description`，从旧池合并的视频无法获取简介。方案选择：仅基于标题 + rule_tags 进行标注（实际 LLM 仍有足够语义信息）。

**输出**（Structured Output / Function Calling）：
```javascript
{
  topics: ["AI", "编程", "工作流"],  // 最多6个
  content_types: ["教程", "深度分析"],  // 最多4个
  creator_styles: ["严谨理性", "数据驱动"],  // 最多3个
  information_density: "high",  // very_low|low|medium|high|very_high
  listenability: "medium",
  visual_dependency: "high",
  emotional_intensity: "low",
  pace: "steady",  // relaxed|steady|fast
  suitable_scenes: ["scene_focus", "scene_commute"],
  reasoning: "简短推理过程（用于调试和质量监控）"
}
```

**Prompt 设计原则**：
1. **基于规范词表**（taxonomy.mjs）：提供完整的 topics、content_types、creator_styles 词表
2. 给出 3-5 个标注示例（few-shot）
3. 明确定义每个维度的判断标准（特别是 suitable_scenes，基于任务 3.4 重定义后的场景语义）
4. 要求输出 reasoning 字段（帮助调试和质量评估）
5. 要求按字段自报置信度（不一律标记 "known"）

**模型选择**：
- 实施时选择当前代默认模型（2026-07 时点：Claude Sonnet 4 或 GPT-4o 最新版）
- 复核最新定价（输出 token 价格约为输入的 5倍）
- 优先使用 Prompt Caching（约 -50% 成本）
- 考虑 Batch API（进一步降低成本，适合批量预标注场景）
- 不推荐：过时模型或小型模型（标注质量可能不稳定）

**批处理优化**：
- 每次更新内容池约 350 条视频
- 批量调用：每批 10-20 条（控制单次请求大小，批内逐条解析与校验）
- 并发控制：3-5 个并发请求（避免触发频控）
- 缓存机制：按 video_id 回查旧池，标题未变则复用 llm-v1 标签（避免重复付费标注热门视频）
- 硬预算上限：单次更新设置 token/调用次数上限，超限即停并降级
- **成本估算修正**：350条 × ~800 tokens总计（输入+输出+reasoning）× $10/1M tokens（含输出价和 caching 优惠）≈ $1.5-2/次更新
- 性能测试门槛：单次更新 < $2

**质量保障**：
1. **词表白名单校验**：LLM 输出标签必须在 taxonomy.mjs 规范词表中，否则降级到 rule-v1
2. schema 校验：确保输出符合 ORDINAL_LEVELS 和 DURATION_BUCKETS
3. 置信度标记：LLM 按字段自报置信度（不一律标记 "known"），标记为 `source: "llm-v1"`
4. 降级机制：LLM 调用失败或输出无效时，回退到 rule-v1 标签
5. **评价数据集**：固定 25-30 条人工标注的黄金集，分字段判定规则，支持 prompt 迭代和模型切换时的质量回归

#### B. 用户理解建立：真实用户画像

**数据来源**（用户已授权）：
1. B站关注列表（UP主列表）
2. B站收藏夹（视频列表）

**采集方式**：
- **不使用** Cookie/Token（避免隐私风险）
- **方案1（推荐）**：用户手动导出关注/收藏数据，粘贴到配置文件
  - 优点：合规、简单、无需浏览器自动化
  - 缺点：需要用户手动操作
  - **隐私声明**：通过 Hermes 向产品负责人明确说明"你的关注/收藏清单会发送给大模型服务商用于生成画像，但不包含你的 UID 或密码"，并注明服务商的 API 数据留存/训练政策
- **方案2（备选）**：通过 B站 API 查询公开关注列表（如果用户设置为公开）
  - 优点：自动化
  - 缺点：需要用户 UID，且关注列表必须公开

**LLM 画像生成器设计**：

**输入**：
```javascript
{
  followed_ups: [
    {name: "某科技UP主", video_titles: ["AI教程", "编程技巧"]},
    {name: "某影视UP主", video_titles: ["电影解说", "影评"]}
  ],
  favorited_videos: [
    {title: "深度学习入门", up_name: "AI教程", category: "科技"},
    // ...
  ]
}
```

**输出**（Structured Output）：
```javascript
{
  profile_id: "profile_real_user",
  name: "用户画像",
  schema_version: "2.0",
  interest_weights: {
    topics: {"AI": 1.0, "编程": 0.95, "影视": 0.8, ...},
    content_types: {"教程": 0.9, "深度分析": 0.85, ...},
    creator_styles: {"严谨理性": 1.0, "数据驱动": 0.9, ...}
  },
  consumption_preferences: {
    duration_minutes: {min: 10, max: 60},
    information_density: "high",
    // ...
  },
  avoidance: {
    topics: [],  // 默认为空，仅用户显式确认时写入
    content_types: [],
    // ...
  },
  exploration: {
    novelty_strength: 0.25,
    unfamiliar_creator_bonus: 0.05
  },
  reasoning: "用户主要关注AI/编程领域，收藏以教程和深度分析为主..."
}
```

**关键设计变更**：
- **avoidance 默认为空**：从纯正向数据（关注/收藏）推断 avoidance 不可靠，且 avoidance 会被规划器用来将分区配额置零，影响采集面。仅在用户显式确认时写入。
- **输出完整 schema**：包含 schema_version、consumption_preferences、exploration（影响推荐评分的关键字段）。

**Prompt 设计**：
1. 提供完整的 topics/content_types/creator_styles 词表
2. 给出权重定义（1.0=核心兴趣, 0.5=一般兴趣, 0=不感兴趣）
3. 要求推断 avoidance（用户明确不感兴趣的内容）
4. 输出兼容现有 user-profiles.json schema

**更新策略**：
- 初次：基于关注/收藏生成画像
- 后续：保留人工调整，仅在用户明确要求时重新生成

#### C. 场景重新设计：Scene Card

**问题诊断**：
- 当前"学习工作"场景：`information_density: "high"` + `topics: {AI: 1, 科技: 0.95}`
- 问题：把它当成"知识摄入"场景，推荐高信息密度科技内容
- 用户期望：背景音，低干扰，氛围营造（白噪音/轻音乐/环境音）

**方案**：
1. **重命名场景**："学习工作" → "专注工作"
2. **调整场景定位**：
   - 从"学习知识"改为"工作时的背景音"
   - `information_density: "low"` （背景音不应有高信息密度）
   - `listenability: "very_high"`, `visual_dependency: "very_low"`
   - `topics`: 降低科技/AI权重，提高音乐/治愈/环境音权重
3. **供给侧配套**（必须）：
   - **前置检查**：对现有内容池进行供给盘点，检查白噪音/环境音类内容数量
   - **方案A**：如供给不足，采集侧配套（profile-based-planner 纳入场景需求，或对环境音类内容做定向补采）
   - **方案B**：与产品负责人确认缩小专注场景目标为"现有供给内的低刺激内容"（避免复现"推荐离谱"问题）
4. **新增场景（可选）**："深度学习" 场景
   - 如果用户确实需要"摄入知识"的场景，单独创建
   - `information_density: "high"`, `attention_mode: "focused"`

**实施方式**：
- 与产品负责人确认场景调整（含供给侧方案）
- 人工调整 scene-cards.json（场景定义是产品设计，不适合 LLM 生成）
- 同步修改 rule-based-tagger.mjs 的 inferScenes 逻辑（避免降级时矛盾）
- 在 taxonomy.mjs 中新增环境音类标签

### 备选方案与取舍

#### 备选1：微调 LLM vs 零样本/少样本

**微调**：
- 优点：可能提高准确率 2-5%，降低推理成本
- 缺点：需要标注 500-1000 条训练集，耗时 2-4 周，维护成本高
- 结论：**不采用**。主流 LLM 零样本已足够，性价比低

#### 备选2：开源 LLM（Llama 3/Qwen）vs 闭源 API

**开源**：
- 优点：成本低，数据留本地
- 缺点：需要 GPU 部署，标注质量不如 GPT-4/Claude
- 结论：**阶段性选择**。MVP 用闭源 API 快速验证，如果成本成为瓶颈再考虑开源。**但需要评价数据集作为质量基准**，确保切换模型时质量不降。

#### 备选3：用户画像完全人工配置 vs LLM 生成

**人工配置**：
- 优点：精确可控
- 缺点：用户门槛高，需要理解 schema
- 结论：**混合方案**。LLM 生成初始画像（含完整 schema_version、consumption_preferences、exploration）+ 用户可选人工调整

#### 备选4：实时标注 vs 批量预标注

**实时标注**（用户请求推荐时调用 LLM）：
- 优点：标签总是最新
- 缺点：延迟高（2-5秒），成本高
- 结论：**不采用**。采用批量预标注（内容池更新时标注），推荐时直接使用

### 模块边界与数据流

```
┌─────────────────────────────────────────────────────────┐
│ 数据采集层（TASK-002 已完成）                              │
│ B站API → content-pool-builder → 原始视频数据               │
└────────────────┬────────────────────────────────────────┘
                 ↓
┌─────────────────────────────────────────────────────────┐
│ 内容理解层（TASK-003 新增）                                │
│ rule-based-tagger → LLM-enricher → 精准标签               │
│   (rule-v1)          (llm-v1)         ↓                  │
│                              content-pool.json           │
└─────────────────────────────────────────────────────────┘
                 ↓
┌─────────────────────────────────────────────────────────┐
│ 用户理解层（TASK-003 新增）                                │
│ 关注/收藏数据 → LLM-profile-generator → user-profiles.json│
│ Scene Card 调整（人工） → scene-cards.json                │
└────────────────┬────────────────────────────────────────┘
                 ↓
┌─────────────────────────────────────────────────────────┐
│ 推荐引擎（保持不变）                                       │
│ recommendation-core → 推荐结果                            │
└─────────────────────────────────────────────────────────┘
```

**模块边界**：
1. **LLM Enricher**：独立模块 `src/data-collection/llm-enricher.mjs`
   - 输入：rule-v1 标签 + 原始视频元数据
   - 输出：llm-v1 标签
   - 依赖：OpenAI/Anthropic SDK
2. **Profile Generator**：独立工具 `tools/generate-user-profile.mjs`
   - 输入：用户关注/收藏数据（JSON 文件）
   - 输出：user-profiles.json
   - 依赖：OpenAI/Anthropic SDK
3. **内容池构建器**（修改 `update-content-pool.mjs`）：
   - 在 rule-based-tagger 后调用 llm-enricher
   - LLM 失败时回退到 rule-v1

### 风险与隐私影响

**风险**：
1. **LLM API 稳定性**：调用失败、超时、频控
   - 缓解：指数退避重试 + 降级到 rule-v1
2. **成本失控**：内容池更新频繁（每日）× 350条
   - 缓解：批量处理 + 缓存机制（7天内重复视频跳过标注）
3. **标签质量波动**：LLM 输出不稳定
   - 缓解：人工抽检 + 质量监控（记录 reasoning 字段）
4. **用户画像准确性**：关注/收藏数据不足
   - 缓解：提供人工调整入口

**隐私影响**：
- ✅ **视频标注不传输敏感数据**：仅传输标题、UP主、分区（公开信息）
- ✅ **不传输用户身份**：LLM 调用时不包含用户 UID/Cookie
- ⚠️ **用户画像生成传输偏好数据**：用户的关注/收藏清单（个人偏好数据）会发送给大模型服务商用于生成画像。
  - 数据范围：仅标题、UP主、分区（不含观看历史、浏览记录）
  - 用户控制：手动提供，不自动采集
  - 透明度要求：通过 Hermes 向产品负责人明确说明数据流向，并注明服务商的 API 数据留存/训练政策
- ✅ **API Key 安全**：存储在 `.env`，不提交到 Git

### 失败降级

| 故障场景 | 降级策略 | 影响 |
|---------|---------|------|
| LLM API 全部失败 | 使用 rule-v1 标签 | 标签准确率下降，但推荐继续工作 |
| 单条视频标注失败 | 保留 rule-v1，标记 `needs_llm_enrichment: true` | 该视频标签质量低，不影响其他视频 |
| LLM 输出格式错误 | schema 校验失败 → 回退 rule-v1 | 同上 |
| 用户画像生成失败 | 使用默认画像模板 | 推荐效果一般，但不阻塞功能 |
| 成本超预算 | 降低 LLM 调用频率（如仅标注热门池） | 部分内容标签质量低 |

### 开发任务拆分

#### 任务 3.0：规范词表模块（前置任务）
- **输出**：`src/recommendation-core/taxonomy.mjs`
- **工作量**：2-3 小时
- **内容**：
  - 从 category-mapping.mjs、scene-cards.json、user-profiles.json 提取并归一化所有 topics、content_types、creator_styles
  - 新增环境音类标签：`topics: ["白噪音", "环境音", "氛围音乐"]`, `content_types: ["环境音"]`
  - 提供词表验证函数供 enricher 输出白名单校验
  - 作为单一事实来源，供 enricher prompt、画像生成器 prompt、推荐引擎共用
- **测试**：确保现有所有场景、画像、分区映射中的标签都在词表中

#### 任务 3.1：Schema 校验器升级（前置任务）
- **修改**：`src/recommendation-core/schema.mjs`
- **工作量**：2 小时
- **变更**：
  1. 支持 `source: "llm-v1"`（修改 L240）
  2. llm-v1 允许 `needs_llm_enrichment: false`（修改 L247-249）
  3. 添加词表白名单校验（可选，基于 taxonomy.mjs）
- **测试修复**：
  - 修复 rule-based-tagger 测试
  - 修复 content-pool-builder 测试
  - 添加 llm-v1 标签的 schema 校验测试

#### 任务 3.2：LLM Enricher 实现
- **输入**：rule-v1 标签 + 原始视频元数据
- **输出**：llm-v1 标签（schema 4.0 兼容，词表白名单校验）
- **工作量**：3-4 小时
- **文件**：
  - 新增 `src/data-collection/llm-enricher.mjs`
  - 新增 `src/data-collection/llm-prompts.mjs`（Prompt 模板，基于 taxonomy.mjs）
  - 新增 `src/data-collection/llm-client.mjs`（直接 fetch 调用 API，保持零依赖）
- **关键设计**：
  - 缓存机制：按 video_id 回查旧池，标题未变则复用 llm-v1 标签
  - 词表白名单：输出标签必须在 taxonomy.mjs 中，否则降级到 rule-v1
  - 按字段自报置信度（不一律标记 "known"）
  - Prompt Caching 和 Batch API 优化成本
- **测试**：
  - 单元测试：schema 校验、词表白名单、降级逻辑、缓存机制
  - 集成测试：标注 25-30 条黄金集，分字段人工验证准确率

#### 任务 3.3：集成 LLM Enricher 到内容池构建器
- **修改**：`scripts/update-content-pool.mjs`（不是 src/data-collection/）
- **工作量**：2-3 小时
- **逻辑**：
  1. rule-based-tagger 生成粗标签
  2. enricher 回查旧池，命中缓存则复用（避免重复付费标注热门视频）
  3. 批量调用 llm-enricher（10-20条/批，3-5并发，批内逐条解析）
  4. 设置 token/调用次数硬预算上限，超限即停并降级
  5. 失败时保留 rule-v1 标签
  6. 写入 content-pool.json
- **成本控制**：
  - 利用 Prompt Caching（约 -50%）
  - 考虑 Batch API（进一步降低成本）
  - 硬预算：单次更新 < $2

#### 任务 3.4：Scene Card 调整（前置于 3.2）
- **修改**：`data/scene-cards.json`、`src/data-collection/rule-based-tagger.mjs`
- **工作量**：1-2 小时
- **变更**：
  1. 与产品负责人确认场景重设计（含供给侧方案）
  2. "学习工作" → "专注工作"，调整 `information_density: "low"`、降低科技/AI权重、提高白噪音/环境音权重
  3. 同步修改 `rule-based-tagger.mjs:203` 的 `inferScenes` 逻辑（避免降级时矛盾）
  4. 内容池供给盘点：检查现有池中环境音类内容数量，如不足则：
     - 方案A：采集侧配套（profile-based-planner 纳入场景需求）
     - 方案B：与产品负责人确认缩小专注场景目标为"现有供给内的低刺激内容"

#### 任务 3.5：用户画像生成工具
- **新增**：`tools/generate-user-profile.mjs`
- **输入**：`data/user-data/follows.json`, `data/user-data/favorites.json`
- **输出**：`data/user-profiles.json`（完整 schema，含 consumption_preferences、exploration）
- **工作量**：2-3 小时
- **关键设计**：
  - avoidance 默认为空，仅用户显式确认时写入（不从正向数据推断）
  - Prompt 基于 taxonomy.mjs 词表
  - 输出兼容现有 user-profiles.json schema（含 schema_version、consumption_preferences、exploration）
  - LLM 客户端支持依赖注入（测试时不触网）
- **隐私声明**：向产品负责人明确说明"关注/收藏清单会发送给大模型服务商"
- **测试**：用产品负责人的真实数据生成画像，人工验证

#### 任务 3.6：文档更新
- **工作量**：30 分钟
- **变更**：
  - 更新 `docs/ARCHITECTURE.md`："rule-v1 何时升级为 LLM 增强" → 已实施
  - 更新用户授权数据边界描述（本任务引入关注/收藏数据）
  - 更新 `docs/STATUS.md`

#### 任务 3.7：评价数据集建立
- **输出**：`data/evaluation/video-tagging-golden-set.json`
- **工作量**：1-2 小时
- **内容**：
  - 固定 25-30 条人工标注的黄金集（从真实内容池抽样）
  - 分字段判定规则（如：topics 对但 pace 错，算部分正确）
  - 支持 prompt 迭代回归、模型切换时的质量基准
- **用途**：
  - 验收标准：准确率 > 80%
  - Prompt 迭代时的回归测试
  - 备选方案2（切换开源模型）时的质量保障

#### 任务 3.8：集成测试与质量验证
- **工作量**：2-3 小时
- **测试内容**：
  1. 端到端：更新内容池 → 生成推荐 → 验证结果合理性
  2. 标签准确率：使用黄金评价集，分字段验证 > 80%
  3. 推荐效果：每个场景推荐 3 条，验证是否符合场景定位
  4. 回归测试：所有现有测试通过（含修复的 schema 校验测试）
  5. 成本监控：单次更新 < $2
  6. 缓存命中率：7天内重复视频 > 60% 复用

### 测试要求

#### 单元测试

1. **taxonomy.mjs（新增）**
   - 词表完整性：现有所有场景、画像、分区映射的标签都在词表中
   - 词表验证函数正确性

2. **llm-enricher.mjs**
   - 输入格式校验
   - 输出 schema 校验
   - 词表白名单校验（词表外标签触发降级）
   - 降级逻辑（LLM 失败时回退 rule-v1）
   - 缓存机制（video_id + 标题未变 → 复用）
   - Mock LLM API 响应（测试时不触网）

3. **generate-user-profile.mjs**
   - 输入数据校验
   - 输出 schema 完整性（schema_version、consumption_preferences、exploration）
   - 权重归一化
   - avoidance 默认为空的逻辑
   - Mock LLM API 响应

4. **schema.mjs（修改）**
   - 支持 `source: "llm-v1"`
   - 支持 `needs_llm_enrichment: false`
   - 修复现有测试（rule-based-tagger、content-pool-builder）

#### 集成测试

1. **内容池构建**
   - 更新内容池后，所有视频包含 llm-v1 或 rule-v1 标签
   - schema 4.0 校验通过
   - 降级场景：Mock LLM 失败，验证回退到 rule-v1
   - 缓存场景：7天内重复视频复用 llm-v1 标签，缓存命中率 > 60%
   - 成本监控：单次更新 < $2

2. **推荐效果**
   - 新画像 + 新场景 + 旧推荐引擎 → 推荐结果符合直觉
   - 每个场景推荐 3 条，人工验证内容类型正确
   - 专注工作场景：不再推荐高信息密度科技内容

#### 人工验证

1. **标签准确率（基于评价数据集）**
   - 使用固定 25-30 条黄金集
   - 分字段判定规则（如：topics 对但 pace 错，算部分正确）
   - 目标：整体准确率 > 80%
   - 支持 prompt 迭代回归测试

2. **场景适配性**
   - 专注工作场景：低信息密度、高音频友好内容
   - 睡前助眠场景：温和人声、低刺激
   - 通勤场景：适中信息密度、音频友好

3. **用户画像准确性**
   - 产品负责人检查生成的画像是否符合真实偏好
   - 兴趣权重是否合理
   - avoidance 默认为空（不误推断）
   - schema 完整性（consumption_preferences、exploration）

#### 回归测试

- 所有现有测试通过（推荐引擎、schema 校验、内容池构建）
- 修复 schema 校验器变更导致的测试失败
- 不破坏现有功能

#### 性能测试

1. **LLM 调用耗时**
   - 350 条视频批量标注 < 10 分钟（3-5 并发，含缓存命中）
2. **成本监控**
   - 单次更新成本 < $2
   - 记录每次调用的 token 使用量
   - 缓存命中率 > 60%（7天内重复视频）

#### 质量监控

- 每次更新后输出质量报告：
  - LLM 成功率
  - 降级到 rule-v1 的视频数量
  - 缓存命中率
  - 平均 token 消耗
  - 随机抽样 3 条视频的标注结果（包含 reasoning）
  - 词表外标签触发次数

---

## 决策历史

| 日期 | 决策者 | 决策内容 | 原因 |
|------|--------|----------|------|
| 2026-07-19 | 产品负责人 | 创建 TASK-003 | 内容理解+用户理解同步升级，解决推荐结果离谱问题 |
| 2026-07-20 | 技术负责人 | 技术方案设计完成（v1） | 采用 LLM 标签引擎 + LLM 画像生成器，直接实施不需要前期知识库准备 |
| 2026-07-20 | 技术负责人 | 技术方案修订（v2，Fable 5 审核后） | 新增规范词表模块、修改 schema 校验器、完善供给侧方案、建立评价数据集 |
| 2026-07-20 | 技术负责人 | QA 第一轮：不通过，要求修改 | 核心功能未实际运行（LLM未接入真实环境），关键问题未修复，供给侧配套未实施 |
| 2026-07-20 | 技术负责人 | QA 第二轮：通过，建议发布 | 所有核心问题已修复，黄金集准确率82.0%，专注场景推荐符合预期，代码质量优秀 |
| 2026-07-20 | 产品负责人 | 确认CHANGES_REQUESTED并追加需求 | 汇总QA修复单 + 新增Planner动态适配设计（场景变动→自动调整分区配额） |
| 2026-07-20 | 开发工程师 | 4 个修复项完成，重新提交 READY_FOR_REVIEW | 真实模型与黄金集达标；动态 Planner、专注推荐、缓存和回归隔离均有实测证据 |

---

## QA 修复单 + 产品负责人追加需求（汇总）

以下三个 QA 修复项和一个新增设计需求，必须全部完成后再提交 READY_FOR_REVIEW。

---

### 修复项 1：实际运行 LLM 标注（QA要求）

**当前问题**：content-pool.json 100% 使用 rule-v1 标签，LLM Enricher 代码写好了但没在真实环境运行过。

**修复步骤**：
1. 在配置了 `OPENAI_API_KEY` 的环境中运行 `npm run update-pool`
2. 验证"这波躺赢了"(BV1KKKn6HE67) 被正确标注为"娱乐/搞笑"，不再出现"科技/工作流"
3. 验证标签来源分布：至少部分视频使用 llm-v1
4. 运行 `node tools/evaluate-video-tags.mjs`，黄金集准确率 > 80%

**验收**：QA 执行相同的验证命令，结果必须满足上述条件。

---

### 修复项 2：实施供给侧配套（QA要求 + 产品负责人追加设计）

**当前问题**：专注场景推荐"订书钉演奏《千本樱》"，不是白噪音/环境音。根因是采集规划器只基于用户画像分配配额，没有考虑场景的内容需求。

**产品负责人追加设计约束**：
> 供给侧不能只为当前4个预设场景做呆板适配，而要建立**动态适配机制**：当 Scene Card 中的场景标签增加、减少或修改后，供给侧自动调整内容池的分区配额和采集量。这应该是一个**运行机制**，而不是每次场景变动都要手动改代码。

**修复方案**（不需要 LLM，只改规则引擎）：

```
原逻辑：用户画像 → Planner → 分区配额
新逻辑：用户画像 + 所有Scene Card的偏好(topics/content_types) → Planner → 分区配额
```

具体改动：
1. **修改 profile-based-planner.mjs**：除了读取 user-profiles.json，还要读取 scene-cards.json，提取所有场景的 `preferences.topics` 和 `preferences.content_types`，合并进总需求
2. **场景标签→分区映射**：通过 taxonomy.mjs 的标签词表反向查 category-mapping.mjs，找到每个标签对应的分区
3. **自动适配**：当任何人修改 scene-cards.json 的场景偏好时，Planner 自动感知变化，下次更新时分区配额自动调整
4. **验证**：修改专注场景后，音乐分区配额自动增加；新增场景后，对应分区自动加入采集计划

**验收**：
- 专注场景的 topics 改为白噪音/环境音后，音乐分区的配额自动增加
- 专注场景推荐 Top 1 是低信息密度、高音频友好的内容
- 不需要手动修改 Planner 代码来适配场景变化

---

### 修复项 3：验证专注场景推荐效果（QA要求）

**当前问题**：专注场景推荐结果不符合预期。

**修复步骤**：
1. 完成修复项1和修复项2后，重新运行 `npm run update-pool`
2. 验证 `node demo/cli.mjs --scene scene_focus --profile profile_tech_analyst`
3. Top 3 推荐应全部为低信息密度、高音频友好内容
4. 不应出现高信息密度的影视/动画/游戏内容

**验收**：专注场景推荐结果合理。

---

### 修复项 4（可选）：验证缓存命中率

- 运行两次 `npm run update-pool`，第二次的缓存命中率应 > 60%
- 验证 collection_summary.tagging_quality 字段正确写入

---

## QA 复现步骤（供开发工程师自测）

```bash
# 1. 配置 API Key
echo "OPENAI_API_KEY=sk-..." > .env

# 2. 运行内容池更新
npm run update-pool

# 3. 验证标签来源（llm-v1 应 > 0）
node -e "const p=JSON.parse(require('fs').readFileSync('data/content-pool.json','utf8'));const s={};p.items.forEach(v=>{const src=v.ai_tags?.tagging_metadata?.source||'?';s[src]=(s[src]||0)+1});console.log(s)"

# 4. 验证"这波躺赢了"（topics 应包含娱乐/搞笑，不含科技/工作流）
node -e "const p=JSON.parse(require('fs').readFileSync('data/content-pool.json','utf8'));const v=p.items.find(v=>v.video_id==='BV1KKKn6HE67');console.log(v.ai_tags.topics)"

# 5. 验证黄金集准确率（应 > 80%）
node tools/evaluate-video-tags.mjs

# 6. 验证专注场景（Top 1 应为低信息密度内容）
node demo/cli.mjs --scene scene_focus --profile profile_tech_analyst

# 7. 运行全部测试
npm test
```

### 产品负责人的疑问（征集技术负责人和开发工程师意见）

> 内容理解和用户理解是项目的核心功能，需要目前最先进的方案。我有两个方向上的疑问，想听听技术负责人和开发工程师的专业意见再做决定：
>
> **方向A：先搜集前沿/成熟案例和资料**
> 是否需要先建一个知识库，收集前沿的研究论文、成熟的行业案例、已有的技术方案，作为技术设计参考？
>
> **方向B：直接引入LLM大模型**
> 当前的主流 LLM（GPT-4/Claude 等）是否已经足够胜任内容理解（视频标签化）和用户理解（画像构建）这两个任务？这是工程问题还是研究问题？
>
> **请技术负责人和开发工程师在设计技术方案时，对上述问题给出你们的专业判断，帮助产品负责人决定是否需要在方案之外额外准备知识库或评价数据集。**

---

## 复盘（任务完成后填写）

### 做得好的

（待填写）

### 可以改进的

（待填写）

### 经验教训

（待填写）
