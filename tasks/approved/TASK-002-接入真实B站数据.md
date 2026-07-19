# 任务卡：接入真实B站数据

**任务编号**：TASK-002  
**任务标题**：接入真实B站数据，替代mock内容池  
**状态**：APPROVED（技术方案已完成）  
**当前负责人**：产品负责人（等待审批技术方案）  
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

- [ ] 内容池里有真实的B站视频（标题、UP主、链接可用）
- [ ] 推荐结果可以点击打开B站播放
- [ ] 推荐基于用户的真实偏好
- [ ] 内容池每天自动更新
- [ ] 采集失败时有降级策略（保留旧内容池，不阻塞推荐）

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

**B站API可用性调研结果**（2026-07-19）：

| API | 测试结果 | 可用性 |
|-----|---------|--------|
| `/x/web-interface/view` | ✅ 成功返回视频详情 | 可用 |
| `/x/web-interface/popular` | ❌ `-352`错误码 | 受限 |
| `/x/web-interface/ranking/v2` | ❌ `-352`错误码 | 受限 |
| `/x/web-interface/newlist` | ✅ 返回最新视频列表 | 可用 |

**关键发现**：
- 视频详情API（按BVID查询）稳定可用
- 热门/排行榜API有反爬限制
- 最新视频列表API可用，但数据质量待验证
- `-352`错误可能需要请求头、频控、Cookie等处理

**现有数据schema要求**（`schema.mjs`）：
```
必需字段：video_id, title, up_name, url, duration_seconds, ai_tags
ai_tags必需：topics, content_types, creator_styles, duration_bucket,
            information_density, listenability, visual_dependency, 
            emotional_intensity
```

### 推荐方案

**分层数据采集策略（L1 → L2 渐进式）**

#### L1：公开API采集（零摩擦，本次实现）

**数据来源**：
1. **分区最新视频API** (`/x/web-interface/newlist`) - 主要来源
2. **视频详情API** (`/x/web-interface/view`) - 补充元数据
3. **多分区采样** - 覆盖不同内容类型

**采集策略**：
- 每次从10-15个热门分区各采集20-30条最新视频
- 总池容量：300-450条真实视频（与mock池相当）
- 每天更新：增量采集新视频，保留7天内活跃视频，移除过期内容
- 频控：每分区请求间隔2-3秒，避免触发限流

**AI标签生成**（rule-v1规则引擎）：
- 基于标题、简介、时长、分区等字段生成初步标签
- `tagging_metadata.needs_llm_enrichment: true` - 标记为需要后续增强
- `field_confidence: "low_confidence"/"known"` - 标注置信度

**模块结构**：
```
src/
  data-collection/
    bilibili-api-client.mjs      # B站API封装（带重试、频控）
    content-pool-builder.mjs     # 内容池构建逻辑
    rule-based-tagger.mjs        # 规则引擎标签生成
    scheduler.mjs                # 定时更新调度器
scripts/
  update-content-pool.mjs        # 手动更新脚本
  schedule-daily-update.sh       # cron配置示例
```

**数据流**：
```
B站API → API Client → Pool Builder → Rule Tagger → Validator → content-pool.json
                                                                ↓
                                                         Recommender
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

#### 方案C：推荐方案（API + 规则标签）

**优势**：
- ✅ 使用B站公开API，合规
- ✅ 调研验证可行（视频详情、最新列表API可用）
- ✅ 无浏览器依赖，轻量稳定
- ✅ 增量更新，资源友好

**劣势**：
- 标签质量依赖规则引擎（初期较粗糙）
- 无法获取热门榜单（`-352`限制）
- 需要后续LLM增强标签

**决策**：✅ 采用。风险可控，符合MVP原则。

**取舍说明**：
- 优先稳定性和合规性，牺牲部分数据丰富度
- 标签质量通过渐进式增强（rule-v1 → LLM enrichment）
- 热门度指标降级为统计数据（views/likes），而非实时榜单

### 模块边界与数据流

#### 模块职责

**API Client**：
- 封装B站API请求（带User-Agent、Referer等请求头）
- 频控：请求间隔2-3秒
- 重试：失败重试3次，指数退避
- 错误处理：`-352`、网络超时、JSON解析错误

**Pool Builder**：
- 从多分区采集视频列表
- 去重、过滤（时长<30秒、广告、已删除等）
- 合并新旧内容池（保留7天活跃内容）
- 输出标准化JSON

**Rule Tagger**：
- 输入：B站原始数据（title, desc, tid, duration等）
- 输出：符合schema 4.0的`ai_tags`
- 规则示例：
  - `duration < 180s → duration_bucket: "short"`
  - `tid=188 → topics: ["科技", "数码"]`
  - `title包含"教程" → content_types: ["教程"]`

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
| B站API限流（`-352`） | 采集失败 | 频控（2-3s间隔）+ 降级策略 |
| API字段变更 | 解析失败 | schema验证 + 错误日志 + 降级 |
| 网络不稳定 | 采集不完整 | 重试机制 + 保留旧池 |
| 标签质量低 | 推荐效果差 | 规则引擎覆盖常见情况 + 标记需增强 |

#### 隐私影响

**本次任务**：
- ✅ 只采集B站公开数据（无需登录）
- ✅ 不收集用户个人信息
- ✅ 不访问用户Cookie/Token
- ✅ 符合`PRIVACY.md`边界

**未来L2阶段**（需单独任务）：
- 关注列表/收藏夹需要用户明确授权
- 需要实现OAuth或安全的Cookie管理
- 需要数据删除机制

### 失败降级

#### 采集失败降级策略

**L1：部分分区失败**
- 影响：内容池更新不完整
- 降级：使用其他可用分区数据 + 保留旧池中的有效视频
- 日志：记录失败分区，下次优先重试

**L2：API全部失败（`-352`或网络问题）**
- 影响：无法更新内容池
- 降级：保留现有`content-pool.json`，推荐系统继续使用旧数据
- 通知：记录错误日志，必要时人工介入

**L3：数据校验失败（schema不合格）**
- 影响：新采集数据无法使用
- 降级：回滚到备份池（`.content-pool.backup.json`）
- 日志：记录不合格数据样本，用于改进规则引擎

**L4：推荐引擎兼容性问题**
- 影响：推荐系统崩溃
- 降级：自动回滚到上一次有效的内容池
- 测试：更新后自动运行`npm test`验证

#### 降级路径示意

```
采集成功 → 校验通过 → 备份旧池 → 替换content-pool.json → 测试通过 → ✅
    ↓           ↓                                      ↓
  失败       失败                                    失败
    ↓           ↓                                      ↓
 保留旧池   回滚备份                               回滚备份
    ↓           ↓                                      ↓
  记录日志   记录日志                               记录日志
```

### 开发任务拆分

#### 任务1：B站API Client（核心基础）

**输入**：BVID或分区ID  
**输出**：标准化视频数据对象

**关键实现**：
- `fetchVideoDetail(bvid)` - 获取单个视频详情
- `fetchNewVideos(rid, pageSize)` - 获取分区最新视频
- 请求头：User-Agent, Referer（模拟浏览器）
- 频控：`sleep(2000-3000ms)`
- 重试：3次，指数退避（2s → 4s → 8s）
- 错误分类：网络错误、API错误、解析错误

**测试要求**：
- 能成功获取视频详情（BV1xx411c7mD）
- 能获取指定分区最新视频（rid=1，动画区）
- 处理`-352`错误（降级而非崩溃）
- 处理网络超时（5秒超时）

#### 任务2：Rule-based Tagger（标签引擎）

**输入**：B站原始视频数据  
**输出**：符合schema 4.0的`ai_tags`对象

**核心规则**（基于原mock池统计）：
- **duration_bucket**：`<300s: short, 300-900s: medium, 900-3600s: long, >3600s: extra_long`
- **topics**：基于分区ID映射（tid=188→科技, tid=3→音乐等）
- **content_types**：关键词匹配（标题含"教程"→教程，"解说"→深度分析等）
- **creator_styles**：默认"平实叙述"，特殊关键词覆盖
- **information_density**：`<5min: low, 5-15min: medium, >15min: high`
- **listenability**：基于分区（知识区→high，游戏区→medium）
- **visual_dependency**：基于分区（舞蹈→very_high，播客→low）
- **emotional_intensity**：默认medium，特殊分区调整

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
- 为10个不同类型视频生成标签
- 所有标签通过`validateVideoItem()`校验
- `field_confidence`正确标注

#### 任务3：Content Pool Builder（内容池构建器）

**功能**：
1. 从15个分区采集视频（每分区20条，共300条）
2. 去重（基于BVID）
3. 过滤（时长<30s、广告、无效URL等）
4. 合并旧池（保留7天内视频）
5. 调用Tagger生成标签
6. 校验schema
7. 输出JSON

**分区选择**（覆盖多样性）：
- 1：动画，3：音乐，4：游戏，36：科技
- 188：数码，160：生活，211：美食
- 217：动物圈，119：鬼畜，181：影视
- 177：纪录片，23：电影，155：时尚
- 5：娱乐，167：国创

**测试要求**：
- 能生成≥300条视频的内容池
- 所有视频通过schema校验
- 去重正确（无重复BVID）
- 合并逻辑正确（保留新鲜内容，移除过期内容）

#### 任务4：更新脚本与定时任务

**手动脚本**：`scripts/update-content-pool.mjs`
```bash
node scripts/update-content-pool.mjs [--dry-run] [--no-backup]
```

**定时任务**：cron配置示例
```bash
0 15 * * * cd /path/to/project && node scripts/update-content-pool.mjs >> logs/cron.log 2>&1
```

**测试要求**：
- 手动执行成功
- dry-run模式不修改文件
- 失败时正确降级

#### 任务5：集成测试与文档

**集成测试**：
- 完整采集流程端到端测试
- 推荐引擎能正常使用新内容池
- 现有25个测试全部通过

**文档更新**：
- `docs/ARCHITECTURE.md` - 添加数据采集层
- `docs/DECISIONS.md` - 记录ADR-003
- `README.md` - 更新使用说明

### 测试要求

#### 单元测试

**API Client** (`tests/api-client.test.mjs`)：
- ✅ 成功获取视频详情
- ✅ 成功获取分区视频列表
- ✅ 处理`-352`错误不崩溃
- ✅ 网络超时重试机制
- ✅ 频控正确（请求间隔≥2s）

**Rule Tagger** (`tests/rule-tagger.test.mjs`)：
- ✅ 为不同类型视频生成正确标签
- ✅ 所有标签通过schema校验
- ✅ `field_confidence`正确标注
- ✅ `tagging_metadata`完整

**Pool Builder** (`tests/pool-builder.test.mjs`)：
- ✅ 去重逻辑正确
- ✅ 过滤规则正确（时长、广告等）
- ✅ 合并逻辑正确（7天窗口）
- ✅ 输出符合schema 4.0

#### 集成测试

**完整流程** (`tests/integration.test.mjs`)：
- ✅ 从B站API采集 → 生成标签 → 构建内容池 → 推荐引擎使用
- ✅ 现有25个推荐引擎测试全部通过（使用新内容池）
- ✅ CLI工具能正常推荐真实视频

#### 手动验证（QA阶段）

- [ ] 推荐的视频链接可以在浏览器打开
- [ ] 推荐结果符合Scene Card预期
- [ ] 反馈机制正常工作
- [ ] 内容池每天自动更新（观察3天）
- [ ] 采集失败时降级策略生效

#### 性能要求

- 单次完整采集：≤10分钟（15分区 × 20条 × 3秒间隔）
- 内存占用：≤200MB
- 日志文件：单次≤1MB

#### 回归测试

确保不破坏现有功能：
- ✅ 所有现有测试通过（25/25）
- ✅ CLI工具功能完整
- ✅ 用户画像和反馈机制不受影响

---

## 决策历史

| 日期 | 决策者 | 决策内容 | 原因 |
|------|--------|----------|------|
| 2026-07-19 | 产品负责人 | 批准 TASK-002 | 接入真实B站数据，替代mock |

---

## 复盘（任务完成后填写）

### 做得好的

（待填写）

### 可以改进的

（待填写）

### 经验教训

（待填写）