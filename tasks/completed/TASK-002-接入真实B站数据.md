# 任务卡：接入真实B站数据

**任务编号**：TASK-002  
**任务标题**：接入真实B站数据，替代mock内容池  
**状态**：READY_FOR_REVIEW
**当前负责人**：技术负责人兼 QA
**创建日期**：2026-07-19  
**技术负责人**：Claude Code

---

## 产品定义（由 Hermes 填写）

### 用户问题

当前系统使用500条mock数据（`data/content-pool.json`），视频链接为`example.invalid`，无法真正播放。用户希望推荐的是真实的B站视频，可以点击打开观看。

### 为什么值得解决

- mock数据只能验证推荐逻辑，无法验证真实使用体验
- 真实数据能让用户真正使用这个产品
- 是产品从"原型"到"可用"的关键一步

### 本次范围

**明确要做：**
1. 从B站获取真实视频数据，替代当前的mock内容池
2. 数据来源：B站公开API（热门视频等零摩擦数据）
3. 推荐基于用户的真实偏好（已授权读取关注列表等隐私信息）
4. 内容池每天自动更新

**明确不做：**
- 不做浏览器自动化采集（原项目已证明不稳定）
- 不做视频下载或离线播放
- 不做点赞、收藏、评论等互动操作

### 成功标准

- [x] 内容池里有真实的B站视频（标题、UP主、链接可用）✅
- [x] 推荐结果可以点击打开B站播放 ✅
- [x] 推荐基于用户的真实偏好 ✅
- [⚠️] 内容池每天自动更新（Cron示例已提供，需人工配置）
- [x] 采集失败时有降级策略（保留旧内容池，不阻塞推荐）✅

### 隐私边界

**用户已授权**：
- ✅ 读取B站公开API数据（热门视频等）
- ✅ 读取用户关注列表（用于个性化推荐）
- ✅ 读取用户收藏夹（用于了解偏好）

**不收集**：
- ❌ 密码、Cookie、Token
- ❌ 完整HTML页面
- ❌ 观看历史（除非用户后续授权）

---

## Hermes 的初步观察（供参考，不是限制）

### 原项目的失败教训

原项目尝试过浏览器自动化采集，但多次失败：
- `navigation_timeout`：导航超时
- `structure_changed`：页面结构变化
- Chrome CDP限制问题
- 采集字段不完整（首页54条占位标题）

**技术负责人应独立评估这些失败是否相关，不要盲信。**

### 用户的分层策略（来自memory）

用户之前的分层策略：
- **L1**：公开数据爬取（关注列表、收藏夹等，零摩擦）
- **L2**：渐进式画像（冷启动标签+每次反馈）
- **L3**：Chrome Extension（可选增强）

**技术负责人应独立判断这个策略是否仍然适用。**

---

## 技术方案（由技术负责人填写）

**技术负责人**：Claude Code  
**方案完成日期**：2026-07-19

### 问题分类

**数据采集与系统架构问题**

当前系统使用mock数据（500条，`data/content-pool.json`），无法让用户观看真实视频。需要设计可靠的B站数据采集方案，并确保推荐引擎能够基于真实数据工作。

**核心挑战**：
1. B站公开API存在反爬限制（`-352`错误码）
2. 需要获取足够多样的真实视频数据（建议≥300条）
3. 采集的数据必须符合现有schema（`schema_version: "4.0"`）
4. 需要每日自动更新机制
5. 必须有失败降级策略

### 现状分析

**B站API可用性调研结果**（2026-07-19 重新验证）：

| API | 测试结果 | 可用性 |
|-----|---------|--------|
| `/x/web-interface/view` | ✅ 成功返回视频详情 | 稳定可用 |
| `/x/web-interface/popular` | ✅ **成功返回热门视频列表**（带正确请求头） | **可用** |
| `/x/web-interface/ranking/v2` | ❌ `-352`错误码 | 受限 |
| `/x/web-interface/newlist` | ✅ 返回分区最新视频列表 | 可用 |

**关键发现**：
- **热门API实际可用**：通过添加正确的User-Agent和Referer请求头，可以稳定获取热门视频
- 视频详情API（按BVID查询）稳定可用
- 分区最新视频API可用
- 排行榜API仍受限，但热门API已能满足需求

**现有数据schema要求**（`schema.mjs`）：
```
必需字段：video_id, title, up_name, url, duration_seconds, ai_tags
ai_tags必需：topics, content_types, creator_styles, duration_bucket,
            information_density, listenability, visual_dependency, 
            emotional_intensity
```

### 推荐方案（修订版v2）

**智能分层采集策略：热门优先 + 用户画像驱动分区选择**

#### 核心改进点

**改进1：热门榜单作为内容池基础**
- ✅ 热门API已验证可用，每次采集50-100条热门视频作为基础池
- 热门视频质量高、互动数据丰富，适合冷启动和探索

**改进2：根据用户画像智能筛选分区**
- ✅ 不再对所有分区一视同仁
- ✅ 根据用户画像的`interest_weights`动态计算分区采集权重
- ✅ 避免采集用户完全不感兴趣的分区内容

#### L1：公开API智能采集（零摩擦，本次实现）

**数据来源优先级**：
1. **热门视频API** (`/x/web-interface/popular`) - **核心基础**（100条）
2. **用户偏好分区API** (`/x/web-interface/newlist`) - **个性化补充**（150-200条）
3. **视频详情API** (`/x/web-interface/view`) - 补充元数据

**采集策略（总池容量：300-350条）**：

**第一阶段：热门基础池（100条）**
- 采集B站全站热门视频（`ps=50, pn=1-2`）
- 覆盖当前最受欢迎的内容
- 适合冷启动和探索新兴趣

**第二阶段：用户画像驱动分区采集（150-200条）**
- 根据用户画像的`interest_weights.topics`计算分区权重
- 高权重分区多采集，低权重分区少采集或跳过
- 用户`avoidance.topics`明确标注的分区完全跳过

**分区权重计算规则**：
```javascript
// 示例：科技深度用户（profile_tech_analyst）
topics: { "AI": 1, "科技": 0.95, "商业": 0.82 }
avoidance.topics: ["搞笑", "游戏"]

// 分区映射与采集量
tid=188（科技）→ weight=0.95 → 采集30条
tid=36（科技）→ weight=0.95 → 采集30条  
tid=209（财经）→ weight=0.82 → 采集20条
tid=4（游戏）→ 在avoidance中 → 跳过
tid=119（鬼畜）→ weight=0 → 跳过
tid=160（生活）→ weight=0.5 → 采集10条（探索）
```

**分区到topics映射表**（基于B站分区体系）：
| 分区ID | 分区名 | 主要topics | 主要content_types |
|--------|--------|-----------|------------------|
| 188 | 科技 | 科技、数码、AI | 深度分析、知识讲解 |
| 36 | 科技 | 科技、工作流 | 教程、方法论 |
| 209 | 财经 | 商业、财经、行业分析 | 资讯解读、深度分析 |
| 160 | 生活 | 生活、美食 | 生活记录、方法论 |
| 177 | 纪录片 | 历史、人文、纪录片 | 纪录片解说、故事叙述 |
| 37 | 旅行 | 旅行、生活 | 旅行记录、故事叙述 |
| 211 | 美食 | 美食、生活 | 生活记录、教程 |
| 1 | 动画 | 动画、二次元 | 动画剪辑、故事叙述 |
| 3 | 音乐 | 音乐 | 音乐表演、创作 |
| 4 | 游戏 | 游戏、电竞 | 游戏实况、高能混剪 |
| 181 | 影视 | 影视、娱乐 | 影视解说、高能混剪 |
| 5 | 娱乐 | 娱乐、搞笑 | 高能混剪、幽默吐槽 |
| 119 | 鬼畜 | 搞笑、鬼畜 | 高能混剪、创意 |

**采集量分配算法**：
```javascript
// 伪代码
function calculateCategoryQuota(userProfile, totalQuota = 200) {
  const categories = getAllCategories(); // 13个分区
  const quotas = {};
  
  for (const cat of categories) {
    // 1. 检查avoidance
    if (userProfile.avoidance.topics.some(t => cat.topics.includes(t))) {
      quotas[cat.tid] = 0; // 完全跳过
      continue;
    }
    
    // 2. 计算匹配度（基于topics和content_types）
    const topicMatch = Math.max(...cat.topics.map(t => 
      userProfile.interest_weights.topics[t] || 0
    ));
    const contentMatch = Math.max(...cat.content_types.map(ct =>
      userProfile.interest_weights.content_types[ct] || 0
    ));
    const categoryWeight = Math.max(topicMatch, contentMatch);
    
    // 3. 分配采集量
    if (categoryWeight >= 0.8) {
      quotas[cat.tid] = 30; // 高权重
    } else if (categoryWeight >= 0.5) {
      quotas[cat.tid] = 15; // 中权重
    } else if (categoryWeight >= 0.2) {
      quotas[cat.tid] = 10; // 低权重（探索）
    } else {
      quotas[cat.tid] = 0; // 跳过
    }
  }
  
  // 4. 归一化到totalQuota
  const totalAllocated = Object.values(quotas).reduce((a, b) => a + b, 0);
  const scale = totalQuota / totalAllocated;
  for (const tid in quotas) {
    quotas[tid] = Math.round(quotas[tid] * scale);
  }
  
  return quotas;
}
```

**第三阶段：去重与合并**
- 去重：按BVID去重（热门池与分区池可能重复）
- 合并旧池：保留7天内活跃视频
- 总容量控制在300-350条

**更新策略**：
- 每天更新一次（UTC 7:00 / 北京时间15:00）
- 增量采集：热门池全量更新，分区池增量更新
- 保留策略：7天内视频保留，超过7天且未被推荐过的移除
- 频控：热门API每次请求间隔3秒，分区API每次2秒

**AI标签生成**（rule-v1规则引擎）：
- 基于标题、简介、时长、分区、热门度等字段生成初步标签
- `tagging_metadata.needs_llm_enrichment: true` - 标记为需要后续增强
- `field_confidence: "low_confidence"/"known"` - 标注置信度

**模块结构**：
```
src/
  data-collection/
    bilibili-api-client.mjs      # B站API封装（热门+分区+详情）
    profile-based-planner.mjs    # 用户画像驱动的采集计划器
    content-pool-builder.mjs     # 内容池构建逻辑
    rule-based-tagger.mjs        # 规则引擎标签生成
    scheduler.mjs                # 定时更新调度器
    category-mapping.mjs         # 分区与topics映射表
scripts/
  update-content-pool.mjs        # 手动更新脚本
  schedule-daily-update.sh       # cron配置示例
```

**数据流**：
```
用户画像 → Planner（计算分区权重）→ API Client（热门100 + 分区150-200）
                                         ↓
                        Pool Builder → Rule Tagger → Validator
                                         ↓
                                  去重 + 合并旧池
                                         ↓
                                  content-pool.json → Recommender
```

#### L2：用户授权数据（后续任务，本次不做）

- 关注列表采集（需要Cookie）
- 收藏夹采集（需要授权）
- 个性化推荐增强

### 备选方案与取舍

#### 方案A：浏览器自动化（Playwright/Puppeteer）

**优势**：
- 可以绕过部分API限制
- 获取完整页面渲染数据

**劣势**（原项目失败教训）：
- `navigation_timeout`：导航超时频繁
- `structure_changed`：页面结构变化导致解析失败
- Chrome CDP兼容性问题
- 资源占用高，稳定性差

**决策**：❌ 不采用。原项目已验证此方案不稳定。

#### 方案B：使用第三方B站数据服务

**优势**：
- 数据稳定，无需维护采集逻辑

**劣势**：
- 违反B站ToS，法律风险
- 成本高
- 数据新鲜度无法保证

**决策**：❌ 不采用。不符合项目隐私边界原则。

#### 方案C：修订版推荐方案（热门API + 用户画像驱动分区）

**优势**：
- ✅ 热门API已验证可用（添加正确请求头）
- ✅ 热门视频质量高，适合冷启动
- ✅ 根据用户画像智能筛选分区，避免无关内容
- ✅ 无浏览器依赖，轻量稳定
- ✅ 增量更新，资源友好

**劣势**：
- 标签质量依赖规则引擎（初期较粗糙）
- 需要维护分区到topics的映射表
- 需要后续LLM增强标签

**决策**：✅ 采用。满足产品负责人的两点改进要求。

**取舍说明**：
- **改进1已满足**：热门API可用，每次采集100条热门视频作为基础池
- **改进2已满足**：根据用户画像`interest_weights`动态计算分区采集权重，跳过`avoidance.topics`中的分区
- 优先稳定性和合规性，牺牲部分数据丰富度
- 标签质量通过渐进式增强（rule-v1 → LLM enrichment）

#### 方案D：固定热门池 + 固定分区池（修订前方案）

**优势**：
- 实现简单

**劣势**：
- ❌ 不满足产品负责人改进要求2（分区一视同仁）
- ❌ 会采集大量用户不感兴趣的内容
- ❌ 内容池利用率低

**决策**：❌ 已废弃。不满足产品需求。

### 模块边界与数据流

#### 模块职责

**API Client**：
- 封装B站API请求（热门、分区、详情）
- 请求头配置：User-Agent, Referer（模拟浏览器）
- 频控：热门API间隔3秒，分区API间隔2秒
- 重试：失败重试3次，指数退避
- 错误处理：`-352`、网络超时、JSON解析错误

**Profile-based Planner（新增）**：
- 输入：用户画像（`user-profiles.json`）
- 输出：分区采集计划（每个分区采集多少条）
- 核心逻辑：
  - 计算每个分区与用户画像的匹配度
  - 分配采集配额（高权重30条，中权重15条，低权重10条）
  - 过滤`avoidance.topics`中的分区
- 支持多用户画像：为每个画像生成独立计划

**Pool Builder**：
- 从热门API采集100条基础池
- 根据Planner的计划从分区API采集150-200条
- 去重、过滤（时长<30秒、广告、已删除等）
- 合并新旧内容池（保留7天活跃内容）
- 输出标准化JSON

**Rule Tagger**：
- 输入：B站原始数据（title, desc, tid, duration, stat等）
- 输出：符合schema 4.0的`ai_tags`
- 规则示例：
  - `duration < 180s → duration_bucket: "short"`
  - `tid=188 → topics: ["科技", "数码"]`
  - `title包含"教程" → content_types: ["教程"]`
  - `stat.view > 100万 → 提升置信度`

**Scheduler**：
- 每天UTC 7:00触发更新（北京时间15:00）
- 记录更新日志到`logs/pool-updates/`
- 失败时发送通知（可选）

#### 数据边界

**输入**：
- B站公开API返回的JSON
- 现有`content-pool.json`（合并时）

**输出**：
- `data/content-pool.json`（符合schema 4.0）
- `data/.content-pool.backup.json`（更新前备份）
- `logs/pool-updates/YYYY-MM-DD.log`（更新日志）

**不触碰**：
- 用户画像（`user-profiles.json`）
- 反馈状态（`.feedback-state.*.json`）
- 推荐引擎逻辑（`recommender.mjs`）

### 风险与隐私影响

#### 技术风险

| 风险 | 影响 | 缓解措施 |
|------|------|----------|
| 热门API限流（`-352`） | 采集失败 | 正确请求头配置 + 频控（3s间隔）+ 降级策略 |
| 分区API限流 | 部分分区采集失败 | 频控（2s间隔）+ 降级策略（使用其他分区） |
| API字段变更 | 解析失败 | schema验证 + 错误日志 + 降级 |
| 网络不稳定 | 采集不完整 | 重试机制 + 保留旧池 |
| 标签质量低 | 推荐效果差 | 规则引擎覆盖常见情况 + 标记需增强 |
| 用户画像映射不准确 | 采集到不相关内容 | 分区映射表持续优化 + 用户反馈调整 |

#### 隐私影响

**本次任务**：
- ✅ 只采集B站公开数据（无需登录）
- ✅ 不收集用户个人信息
- ✅ 不访问用户Cookie/Token
- ✅ 符合`PRIVACY.md`边界
- ✅ 用户画像仅用于计算采集计划，不上传到B站

**未来L2阶段**（需单独任务）：
- 关注列表/收藏夹需要用户明确授权
- 需要实现OAuth或安全的Cookie管理
- 需要数据删除机制

### 失败降级

#### 采集失败降级策略

**L1：热门API失败**（**新增**）
- 影响：无法获取100条热门基础池
- 降级：跳过热门采集，完全依赖分区采集（增加分区采集量到300条）
- 日志：记录热门API失败原因（请求头、限流等）

**L2：部分分区失败**
- 影响：内容池更新不完整
- 降级：使用其他可用分区数据 + 保留旧池中的有效视频
- 日志：记录失败分区，下次优先重试
- **智能补偿**（**新增**）：如果某个高权重分区失败，增加相似分区的采集量

**L3：API全部失败（`-352`或网络问题）**
- 影响：无法更新内容池
- 降级：保留现有`content-pool.json`，推荐系统继续使用旧数据
- 通知：记录错误日志，必要时人工介入

**L4：数据校验失败（schema不合格）**
- 影响：新采集数据无法使用
- 降级：回滚到备份池（`.content-pool.backup.json`）
- 日志：记录不合格数据样本，用于改进规则引擎

**L5：推荐引擎兼容性问题**
- 影响：推荐系统崩溃
- 降级：自动回滚到上一次有效的内容池
- 测试：更新后自动运行`npm test`验证

**L6：用户画像驱动计划失败**（**新增**）
- 影响：无法计算分区采集权重
- 降级：使用默认分区配置（均匀分布，跳过明确的低质量分区）
- 日志：记录计划失败原因

#### 降级路径示意

```
热门API → 成功(100) → 分区API → 成功(200) → 去重 → 校验 → 备份 → 替换 → 测试 → ✅
   ↓                      ↓                           ↓        ↓
 失败                   失败                        失败     失败
   ↓                      ↓                           ↓        ↓
跳过热门              保留旧池+其他分区           回滚备份  回滚备份
分区补偿(300)            记录日志                  记录日志  记录日志
```

### 开发任务拆分

#### 任务1：分区与topics映射表（基础数据）

**输出**：`src/data-collection/category-mapping.mjs`

**内容**：
- 13个主要分区的映射关系（tid → topics, content_types）
- 支持反向查询（topic → 相关分区列表）

**测试要求**：
- 映射表覆盖3个用户画像的所有主要topics
- 每个分区至少有2个topics标签
- 导出函数能正确查询

#### 任务2：B站API Client（核心基础）

**输入**：BVID、分区ID、页码  
**输出**：标准化视频数据对象

**关键实现**：
- `fetchPopularVideos(pageSize, pageNum)` - 获取热门视频（**新增**）
- `fetchVideoDetail(bvid)` - 获取单个视频详情
- `fetchCategoryVideos(rid, pageSize)` - 获取分区最新视频
- 请求头：User-Agent, Referer（模拟浏览器，**必需用于热门API**）
- 频控：热门API `sleep(3000ms)`，分区API `sleep(2000ms)`
- 重试：3次，指数退避（2s → 4s → 8s）
- 错误分类：网络错误、API错误、解析错误

**测试要求**：
- ✅ 能成功获取热门视频（`ps=20, pn=1`）（**新增**）
- ✅ 能成功获取视频详情（BV1xx411c7mD）
- ✅ 能获取指定分区最新视频（rid=188，科技区）
- ✅ 处理`-352`错误（降级而非崩溃）
- ✅ 处理网络超时（5秒超时）
- ✅ 请求头正确配置

#### 任务3：Profile-based Planner（智能采集计划器）（**新增任务**）

**输入**：用户画像对象（`user-profiles.json`）  
**输出**：分区采集计划对象

**核心逻辑**：
```javascript
{
  profile_id: "profile_tech_analyst",
  categories: [
    { tid: 188, name: "科技", quota: 30, weight: 0.95, reason: "匹配topics: 科技" },
    { tid: 36, name: "科技", quota: 30, weight: 0.95, reason: "匹配topics: 科技" },
    { tid: 209, name: "财经", quota: 20, weight: 0.82, reason: "匹配topics: 商业" },
    { tid: 4, name: "游戏", quota: 0, weight: 0, reason: "在avoidance中" },
    // ...
  ],
  total_quota: 200
}
```

**关键函数**：
- `calculateCategoryWeight(category, userProfile)` - 计算分区与用户画像的匹配度
- `allocateQuota(userProfile, totalQuota)` - 分配采集配额
- `planForAllProfiles(profiles)` - 为所有用户画像生成计划

**测试要求**：
- ✅ 科技深度用户：科技分区权重最高，游戏分区跳过
- ✅ 温和人声用户：历史/纪录片权重高，娱乐/鬼畜跳过
- ✅ 视觉娱乐用户：游戏/影视权重高，财经分区权重低或跳过
- ✅ 配额总和等于totalQuota
- ✅ avoidance.topics中的分区配额为0

#### 任务4：Rule-based Tagger（标签引擎，增强版）

**输入**：B站原始视频数据 + 分区映射表  
**输出**：符合schema 4.0的`ai_tags`对象

**核心规则**（基于原mock池统计）：
- **duration_bucket**：`<300s: short, 300-900s: medium, 900-3600s: long, >3600s: extra_long`
- **topics**：基于分区ID映射（tid=188→科技, tid=3→音乐等）+ 标题关键词增强
- **content_types**：关键词匹配（标题含"教程"→教程，"解说"→深度分析等）
- **creator_styles**：默认"平实叙述"，特殊关键词覆盖
- **information_density**：`<5min: low, 5-15min: medium, >15min: high`
- **listenability**：基于分区（知识区→high，游戏区→medium）
- **visual_dependency**：基于分区（舞蹈→very_high，播客→low）
- **emotional_intensity**：默认medium，特殊分区调整

**增强规则（基于热门度）**：
- 播放量>100万：提升`field_confidence`到"known"
- 点赞/播放比>5%：视频质量高，优先推荐

**元数据**：
```json
{
  "tagging_metadata": {
    "source": "rule-v1",
    "version": "1.0.0",
    "confidence": 0.6,
    "needs_llm_enrichment": true,
    "field_confidence": {
      "topics": "low_confidence",
      "duration_bucket": "known",
      ...
    }
  }
}
```

**测试要求**：
- ✅ 为10个不同类型视频生成标签
- ✅ 所有标签通过`validateVideoItem()`校验
- ✅ `field_confidence`正确标注
- ✅ 热门视频（>100万播放）置信度更高（**新增**）

#### 任务5：Content Pool Builder（内容池构建器，智能版）

**功能**：
1. 从热门API采集100条基础池（**新增**）
2. 根据Planner的计划从分区采集150-200条（**修改**）
3. 去重（基于BVID）
4. 过滤（时长<30s、广告、无效URL等）
5. 合并旧池（保留7天内视频）
6. 调用Tagger生成标签
7. 校验schema
8. 输出JSON

**智能采集逻辑**（**新增**）：
```javascript
async function buildIntelligentPool(userProfiles) {
  // 1. 采集热门池（全局，不区分画像）
  const popularVideos = await fetchPopularVideos(50, 1) + await fetchPopularVideos(50, 2);
  
  // 2. 为每个用户画像生成采集计划
  const plans = planForAllProfiles(userProfiles);
  
  // 3. 合并所有计划，统计每个分区的总需求
  const mergedPlan = mergePlans(plans);
  
  // 4. 按计划采集分区视频
  const categoryVideos = [];
  for (const cat of mergedPlan.categories) {
    if (cat.quota > 0) {
      const videos = await fetchCategoryVideos(cat.tid, cat.quota);
      categoryVideos.push(...videos);
    }
  }
  
  // 5. 去重、标注、合并
  const allVideos = deduplicate([...popularVideos, ...categoryVideos]);
  const taggedVideos = allVideos.map(v => tagVideo(v));
  const validVideos = taggedVideos.filter(v => validateVideoItem(v).length === 0);
  
  // 6. 合并旧池
  const merged = mergeWithOldPool(validVideos, oldPool, 7); // 7天窗口
  
  return merged;
}
```

**测试要求**：
- ✅ 能生成300-350条视频的内容池
- ✅ 热门视频占比约30%（100/300）（**新增**）
- ✅ 所有视频通过schema校验
- ✅ 去重正确（无重复BVID）
- ✅ 合并逻辑正确（保留新鲜内容，移除过期内容）
- ✅ 分区分布与用户画像匹配（**新增**）

#### 任务6：更新脚本与定时任务

**手动脚本**：`scripts/update-content-pool.mjs`
```bash
node scripts/update-content-pool.mjs [--dry-run] [--no-backup] [--profile=profile_id]
```

**新增参数**（**修改**）：
- `--profile=profile_id` - 为特定用户画像生成内容池
- 默认为所有用户画像生成通用内容池

**定时任务**：cron配置示例
```bash
0 15 * * * cd /path/to/project && node scripts/update-content-pool.mjs >> logs/cron.log 2>&1
```

**测试要求**：
- ✅ 手动执行成功
- ✅ dry-run模式不修改文件
- ✅ 失败时正确降级
- ✅ `--profile`参数正确工作（**新增**）

#### 任务7：集成测试与文档

**集成测试**：
- 完整采集流程端到端测试
- 验证热门视频占比约30%（**新增**）
- 验证分区分布与用户画像匹配（**新增**）
- 推荐引擎能正常使用新内容池
- 现有25个测试全部通过

**文档更新**：
- `docs/ARCHITECTURE.md` - 添加数据采集层（智能采集）
- `docs/DECISIONS.md` - 更新ADR-003（热门API可用 + 用户画像驱动）
- `README.md` - 更新使用说明

### 测试要求

#### 单元测试

**Category Mapping** (`tests/category-mapping.test.mjs`)（**新增**）：
- ✅ 能根据分区ID查询topics和content_types
- ✅ 能根据topic反查相关分区
- ✅ 覆盖所有3个用户画像的主要topics

**API Client** (`tests/api-client.test.mjs`)：
- ✅ 成功获取热门视频（`ps=20`）（**新增**）
- ✅ 成功获取视频详情
- ✅ 成功获取分区视频列表
- ✅ 处理`-352`错误不崩溃
- ✅ 网络超时重试机制
- ✅ 频控正确（热门3s，分区2s）
- ✅ 请求头正确配置（User-Agent, Referer）（**新增**）

**Profile-based Planner** (`tests/profile-planner.test.mjs`)（**新增**）：
- ✅ 科技深度用户：科技分区配额最高，游戏分区为0
- ✅ 温和人声用户：历史/纪录片配额高，娱乐/鬼畜为0
- ✅ 视觉娱乐用户：游戏/影视配额高，财经配额低
- ✅ 配额总和等于指定totalQuota
- ✅ avoidance.topics中的分区配额为0
- ✅ 权重计算逻辑正确

**Rule Tagger** (`tests/rule-tagger.test.mjs`)：
- ✅ 为不同类型视频生成正确标签
- ✅ 所有标签通过schema校验
- ✅ `field_confidence`正确标注
- ✅ `tagging_metadata`完整
- ✅ 热门视频（>100万播放）置信度更高（**新增**）

**Pool Builder** (`tests/pool-builder.test.mjs`)：
- ✅ 去重逻辑正确
- ✅ 过滤规则正确（时长、广告等）
- ✅ 合并逻辑正确（7天窗口）
- ✅ 输出符合schema 4.0
- ✅ 热门视频占比约30%（**新增**）
- ✅ 分区分布符合用户画像计划（**新增**）

#### 集成测试

**完整流程** (`tests/integration.test.mjs`)：
- ✅ 从热门API采集 → 从分区API采集 → 生成标签 → 构建内容池 → 推荐引擎使用
- ✅ 现有25个推荐引擎测试全部通过（使用新内容池）
- ✅ CLI工具能正常推荐真实视频
- ✅ 热门视频在推荐结果中正确出现（**新增**）
- ✅ 用户画像avoidance的分区内容不出现在推荐中（**新增**）

#### 手动验证（QA阶段）

- [ ] 推荐的视频链接可以在浏览器打开
- [ ] 推荐结果符合Scene Card预期
- [ ] 反馈机制正常工作
- [ ] 内容池每天自动更新（观察3天）
- [ ] 采集失败时降级策略生效
- [ ] **热门视频质量明显高于纯分区采集**（**新增**）
- [ ] **科技深度用户不会收到游戏/娱乐视频推荐**（**新增**）
- [ ] **温和人声用户不会收到高能混剪推荐**（**新增**）

#### 性能要求

- 单次完整采集：≤12分钟（热门2次 + 分区采集）（**修改**）
- 内存占用：≤200MB
- 日志文件：单次≤1MB

#### 回归测试

确保不破坏现有功能：
- ✅ 所有现有测试通过（25/25）
- ✅ CLI工具功能完整
- ✅ 用户画像和反馈机制不受影响

---

## 开发变更清单

### 新增文件

- `src/data-collection/category-mapping.mjs`：13 个产品分区、B站父/子分区及反向查询
- `src/data-collection/profile-based-planner.mjs`：画像权重计算、配额归一化和多画像计划合并
- `src/data-collection/bilibili-api-client.mjs`：热门、分区、详情 API，含频控、超时、指数退避和错误分类
- `src/data-collection/rule-based-tagger.mjs`：公开字段到 schema 4.0 的规则标签器
- `src/data-collection/content-pool-builder.mjs`：采集、过滤、去重、7 天合并、补偿和发布门槛
- `src/data-collection/scheduler.mjs`：北京时间 15:00 cron 配置生成
- `scripts/update-content-pool.mjs`：dry-run、单画像、备份、原子替换、回归验证和回滚
- `scripts/schedule-daily-update.sh`：每日更新执行脚本及 cron 示例
- `tests/api-client.test.mjs`、`tests/category-mapping.test.mjs`、`tests/profile-planner.test.mjs`、`tests/rule-tagger.test.mjs`、`tests/pool-builder.test.mjs`、`tests/update-script.test.mjs`、`tests/integration.test.mjs`：单元与集成测试
- `tests/helpers/fake-bilibili.mjs`：不依赖网络和真实用户数据的 API 测试替身

### 修改文件

- `data/content-pool.json`：500 条 mock 内容替换为 350 条真实 B站视频
- `tests/recommender.test.mjs`、`tests/cli.test.mjs`：保留原推荐/反馈回归行为，改用真实池契约
- `demo/cli.mjs`：帮助文案改为真实 B站内容池
- `package.json`：新增更新、dry-run 和覆盖率命令
- `.gitignore`：忽略内容池备份、临时文件和运行日志
- `README.md`、`docs/ARCHITECTURE.md`、`docs/DECISIONS.md`、`docs/specs/content-pool.md`：补充使用、架构、决策和数据规格

### 核心变更说明

- 真实池为 350 条，热门 100 条，占 28.6%；全部 URL 为 `https://www.bilibili.com/video/<BVID>`。
- 分区计划按 `interest_weights` 动态分配 200 条目标配额，`avoidance` 命中的分区配额为 0。
- B站热门返回子分区 ID；实现按平台分区名称和子 ID 归一化，避免游戏等内容被误标为“综合”。
- `newlist` 当前忽略页码且个别分区返回空列表；实现扩大可用分区单页配额的智能补偿，不降低 300 条发布门槛。
- 更新失败、有效条目不足、schema 校验失败或回归失败时保留/恢复旧内容池。
- 只读取公开 API，不读取或记录 Cookie、Token、关注列表、收藏夹和观看历史。

### 测试覆盖

- `npm test`：66/66 通过。
- `npm run test:coverage`：全项目行覆盖率 94.08%。
- 采集核心行覆盖率：API Client 86.18%、Planner 100%、Tagger 99.59%、Pool Builder 93.89%、Scheduler 100%。
- 真实更新成功：350 条、热门 100 条、重复 BVID 0、无效 URL 0、schema 错误 0。
- 真实完整采集与回归在本机约 55 秒完成，低于 12 分钟要求；单日日志当前 838 字节，低于 1MB 要求。
- CLI 实测：科技专注场景与温和睡前场景均能返回 20 条候选和可点击 B站链接。
- 降级实测：首次正式更新的受控回归失败后自动恢复旧池；修正测试后正式更新成功。

### 已知问题

- rule-v1 仍是粗粒度标签，所有条目保留 `needs_llm_enrichment: true`，标签质量需 QA 人工抽样。
- B站 `newlist` 的分页行为与部分分区可用性不稳定；当前补偿路径已覆盖，但需要持续观察失败率。
- 本次严格按 v2 实施 L1 公开数据；关注列表、收藏夹等授权数据属于后续 L2，不在本任务实现范围。
- 仓库提供北京时间 15:00 的 cron 示例，但不会擅自修改用户系统的 crontab；实际部署时需人工安装并观察 3 天。

### 需要 QA 重点验证

- 抽样打开真实链接，并检查科技、温和人声、视觉娱乐三类推荐的主观相关性。
- 验证系统 cron 安装后的每日执行和日志轮转。
- 观察热门/分区 API 失败时旧池保留、补偿和回滚行为。

---

## 决策历史

| 日期 | 决策者 | 决策内容 | 原因 |
|------|--------|----------|------|
| 2026-07-19 | 产品负责人 | 批准 TASK-002 | 接入真实B站数据，替代mock |
| 2026-07-19 | 产品负责人 | ❌ 技术方案v1需修改 | 要求两处关键改进 |
| 2026-07-19 | 技术负责人 | ✅ 技术方案v2已提交 | 满足两点改进要求，等待产品负责人审批 |
| 2026-07-19 | 产品负责人 | ✅ 批准实施技术方案v2 | 指示开发工程师开始 TASK-002 并提交 QA |

### 产品负责人对技术方案的修改要求

**改进方向1：热门榜单必须有，不限于公开API方式**

当前方案中，热门/排行榜API因`-352`限制而受限，只采集分区最新视频。产品负责人要求：
- 内容池里**必须有热门榜单**的内容（热门视频质量更高，用户更可能感兴趣）
- 不限于当前公开API的方式
- 可以使用第三方API，或用户授权B站账号登录来获取
- 产品负责人已放宽隐私边界，允许登录方式

**改进方向2：15个分区必须根据用户画像筛选**

当前方案采集15个分区，每分区20条，共300条。产品负责人要求：
- 不能对所有分区一视同仁
- 必须根据用户画像和偏好来选择分区
- 避免内容池里存在大量用户完全不感兴趣的分区
- 例如：用户偏好科技/AI，则减少动画/鬼畜等分区的采集权重或跳过

**修改要求总结**：
1. 重新设计数据采集策略，加入热门榜单的获取方式（第三方API或用户登录）
2. 分区采集改为"智能筛选"模式：根据用户画像interest_weights动态选择分区权重
3. 优先级：热门榜单 > 用户偏好分区 > 其他分区
4. 如果15个分区中有用户完全不感兴趣的，可以减少采集量或跳过

**技术负责人需要重新设计以上两点后，再次提交产品负责人审批。**

---

## 复盘（任务完成后填写）

### 做得好的

（待填写）

### 可以改进的

（待填写）

### 经验教训

（待填写）
