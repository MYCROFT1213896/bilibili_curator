# 任务卡：用户画像构建与维护

**任务编号**：TASK-005
**任务标题**：用户画像构建与维护
**状态**：COMPLETED
**当前负责人**：Hermes（复盘完成）
**创建日期**：2026-07-20
**技术方案完成日期**：2026-07-21（v2）

---

## 产品定义（由 Hermes 填写）

### 用户问题

当前系统基于**模拟数据**（`user-profiles.json` 中的3个假用户画像）运行推荐，没有真正学习用户的真实偏好。具体痛点：

1. **画像不真实**：现有画像基于 LLM 对关注/收藏的分析生成，但缺少用户**实际观看行为**的数据输入，导致推荐可能偏离真实口味。
2. **反馈不回流**：用户点了"不喜欢"（dislike）或"不适合当前场景"（not_fit_scene），系统只记录到 feedbackState，**从未更新画像权重**，导致同类内容反复出现。
3. **画像不老化**：没有区分"最近突然喜欢的"和"一直喜欢的"，用户短期兴趣变化（如突然看美食视频）被误认为长期偏好。
4. **画像不可见**：用户无法看到系统给自己打了什么标签、权重是多少，更无法手动修正。
5. **画像不更新**：初始画像生成后不再变化，用户口味随时间漂移了，画像还是老样子。

### 为什么值得解决

- **核心目标匹配**："持续学习用户偏好"是项目核心目标之一，没有真实画像，推荐就是盲人摸象。
- **减少选择成本**：准确的画像能让推荐更懂用户，减少"不感兴趣"的推荐比例。
- **尊重用户自主权**：用户应该能看懂系统对自己的理解，并有权修正。
- **闭环价值**：每次反馈都改进画像，系统越用越懂你，这是用户愿意持续使用的核心驱动力。

### 使用场景

1. **首次使用**：系统读取用户导出的观看历史JSON + 关注/收藏，生成初始真实画像。
2. **日常推荐**：用户收到推荐后点了"不喜欢"，系统自动降低该主题权重。
3. **口味变化**：用户最近突然沉迷历史类视频，"短期偏好"自动升高，"长期偏好"保持稳定。
4. **画像查看**：用户打开画像面板，看到"系统认为你偏好：科技(0.9)、历史(0.8)、美食(0.3)"，发现美食权重偏高，手动调低。
5. **每周刷新**：每周日凌晨，系统用过去7天的行为数据自动重算画像，短期偏好重置。

### 本次范围

**明确要做：**

**A. 真实数据源接入**
- 支持读取用户导出的观看历史JSON（约1000+条）
- 解析字段：视频标题、UP主、分区、观看时间、观看时长、是否点赞/收藏
- 后续支持：自动化抓取B站观看历史（通过API/浏览器自动化）

**B. 画像生成（LLM驱动）**
- 基于观看历史 + 关注 + 收藏，生成结构化的 `UserProfile`（schema v2.0）
- 区分**短期偏好**（最近30天）和**长期偏好**（全部历史）
- 短期偏好权重波动更大，长期偏好更稳定
- 引入时间衰减：3个月前的观看行为权重打5折，6个月前打2折

**C. 反馈回流机制**
- `like` → 对应主题/类型权重 +Δ（增量值）
- `dislike` → 对应主题/类型权重 -Δ（更大惩罚）
- `not_fit_scene` → 记录到场景反馈摘要（已有），同时影响该场景下的画像权重
- 反馈后立即写入 `user-profiles.json`，不等待重算

**D. 画像更新频率**
- **每周自动重算**：每周日凌晨（或用户手动触发）
- **增量微调**：每次反馈后立即微调（不等待每周重算）
- **全量重算**：用全部历史数据重新生成画像（每周一次）

**E. 画像可视化面板**
- 展示当前画像的完整信息：主题偏好、内容类型偏好、时长偏好、创作者亲和度等
- 展示短期偏好 vs 长期偏好的对比
- 支持用户手动编辑：调低/调高某主题权重、添加回避项
- 记录用户手动编辑的历史

**F. 数据存储**
- `data/user-profiles.json`：当前活跃画像
- `data/user-profiles-history/`：历史画像快照（每周一份）
- `data/feedback-state.json`：用户反馈记录（已有，扩展）

### 明确不做

- 不做实时流式更新（Kafka/消息队列），用简单的文件读写+定时任务
- 不做跨平台画像同步（只支持B站）
- 不做多用户系统（当前只支持单用户）
- 不做复杂的A/B测试框架
- 不做视频画面分析（多模态理解）

### 成功标准

- **画像真实性**：推荐 Top 1 被用户标记"like"的比例 ≥ 60%（基线：当前模拟画像的 like 率，由产品负责人手动验证）
- **反馈响应速度**：用户点"不喜欢"后，下次推荐同类内容的比例下降 ≥ 50%
- **短期/长期分离效果**：连续7天看某主题视频后，该主题短期权重显著上升（> 0.3），但长期权重上升幅度 < 0.1
- **面板可用性**：用户可以在10秒内查看并理解自己的画像，编辑后即时生效
- **更新稳定性**：每周自动重算不失败，重算后推荐不"断崖式"变化

### 自动反馈

- 记录画像生成时间、数据来源、LLM调用成本
- 记录反馈导致的权重变化历史
- 记录用户手动编辑画像的事件
- 每周生成画像变化报告（哪些偏好上升了、哪些下降了）

### 隐私边界

- **数据来源**：只使用用户主动提供或授权导出的数据
- **数据范围**：只读取公开视频信息（标题、UP主、分区），不读取私信、评论、弹幕
- **本地存储**：所有画像数据存储在本地，不上传云端
- **授权机制**：首次读取观看历史时，需用户明确确认 `--confirm-send`
- **数据删除**：用户随时可以删除画像和反馈记录

### 需要产品负责人决定的事项

1. **✅ 已确认：短期/长期分离的时间窗口**：短期 = 最近30天，长期 = 全部历史

2. **✅ 已确认：反馈权重调整幅度**：`dislike` 降低 0.15，`like` 升高 0.05（惩罚 > 奖励）

3. **✅ 已确认：面板访问方式**：本期实现命令行界面（CLI），后续可扩展为简单 HTML

4. **✅ 已确认：自动化抓取时机**：本期读取用户主动导出的本地文件，每周重算和手动触发共用同一入口；自动抓取留待后续任务

---

## 技术方案（由技术负责人填写）

**完成日期**：2026-07-20

### 问题分类

系统架构 + 数据流 + 隐私边界

### 推荐方案

在现有画像基础上升级到 Profile Schema v3.0，把长期偏好、短期偏好、反馈增量和用户手动覆盖分层保存，再生成向后兼容的 `interest_weights`。读取观看历史时只保留公开视频所需字段；所有写入使用原子替换，失败时继续使用旧画像。

合成优先级：`manual_overrides > feedback_adjustments > 0.7 × long_term + 0.3 × short_term`，最终权重限制在 0 到 1。反馈增量独立保存，避免每周全量重算覆盖用户反馈。

### 备选方案与取舍

- 直接改写 `interest_weights`：实现简单，但全量重算会覆盖反馈和手动编辑，否决。
- Mem0/向量数据库：超出本期文件存储范围，留待后续评估。
- 实时消息队列：任务卡明确排除，否决。

### 模块边界与数据流

```
src/user-memory/
  profile-schema.mjs       v2→v3 迁移、校验与权重合成
  watch-history-parser.mjs 本地观看历史 → 最小化标准事件
  profile-builder.mjs      短期/长期全量重算与 LLM 降级
  feedback-applier.mjs     幂等反馈微调与场景惩罚
  profile-store.mjs        原子写入、快照与变化报告
  profile-visualizer.mjs   CLI 查看、编辑与删除

data/user-data/*.json → parser/builder → Profile v3 → recommender
反馈状态 → feedback-applier → Profile v3 → 下一次推荐
```

### 风险与隐私影响

- 真实观看历史格式已经用项目负责人提供的 1278 条样本确认，只读取标题、UP 主、分区、时间、时长、进度和收藏标记，其余字段丢弃。
- LLM 请求必须显式 `--confirm-send`；不发送 UID、Cookie、私信、评论或弹幕。
- LLM 成本上限 2 美元；失败时保留旧画像或使用本地保守画像。
- 反馈通过稳定事件 ID 保证幂等；所有权重限制在 0 到 1。

### 失败降级

- 历史条目解析失败：跳过并给出汇总警告。
- LLM 或网络失败：使用本地规则生成，推荐流程继续使用有效画像。
- 写入失败：原文件保持不变，未应用反馈可在下次重试。
- 全量重算变化超过 0.5：拒绝覆盖并保留旧画像，输出待确认警告。
- 观看历史不存在：退回关注与收藏；三者均无数据时拒绝生成。

### 开发任务拆分

1. Profile v3 Schema、v2 迁移、合成与校验。
2. 观看历史解析与隐私字段白名单。
3. 反馈幂等回流、Profile Store 与每周快照。
4. LLM/本地降级画像构建与时间衰减。
5. CLI 查看、编辑、删除和每周刷新脚本。

### 测试要求

- v2→v3 迁移后有效权重保持一致。
- 同一 dislike 应用 10 次只生效一次。
- 91–180 天事件权重为 0–90 天的 50%，180 天以上为 20%。
- 短期/长期分离、手动覆盖和反馈增量在全量重算后仍受保护。
- 权重变化超过 0.5 时拒绝静默覆盖；LLM 失败不阻塞旧画像推荐。
- 用户记忆层核心逻辑单元测试覆盖率不低于 80%，并通过完整离线回归。

### 技术方案批准

- [x] 技术方案已完成（2026-07-20，技术负责人）
- [x] 已获产品负责人批准（2026-07-20）
- [x] 产品负责人授权开发工程师在独立工作区启动（2026-07-21）

---

## 开发变更清单（由开发工程师填写）

### 修改技术方案 v2（2026-07-21）

#### 新增文件

- `scripts/generate-taxonomy-embeddings.mjs`：一次性批量生成 74 个标准标签的本地嵌入向量，并校验数量、维度和数值。
- `src/user-memory/local-embedding-client.mjs`：基于 `multilingual-e5-small` 的 Node.js 本地嵌入客户端；模型懒加载、批量推理，失败时由上层降级。
- `src/user-memory/taxonomy-embeddings.mjs`：提交入库的 74 个标准标签预计算结果，共 39 个主题、26 个内容类型、9 个创作者风格，384 维。
- `src/user-memory/taxonomy-mapper.mjs`：自由标签批量去重、余弦相似度最近邻、阈值过滤、组内数量限制及字符串包含降级。
- `tests/taxonomy-mapper.test.mjs`：覆盖 Vlog、编程教程、深度解析、批量单次调用、低相似度和模型失败降级。
- `tests/local-embedding-client.test.mjs`：覆盖本地模型批量调用、空输入和异常输出。
- `package-lock.json`：锁定本地嵌入运行时依赖。

#### 修改文件

- `src/user-memory/profile-builder.mjs`：移除 LLM prompt、JSON Schema 和结果校验中的词表枚举约束；自由标签在写缓存前批量语义归一化，缓存仍只保存标准词表值。
- `tests/profile-builder-v3.test.mjs`：验证词表外自由标签不再抛错、映射后缓存可复用，且第二次构建不重复调用 LLM/嵌入模型。
- `package.json`：新增并固定 `@huggingface/transformers@3.8.1`；该版本通过依赖漏洞审计。

#### 核心变更说明

- 产品负责人在实施中明确允许替换 `text-embedding-3-small`。开发实测及 DeepSeek 官方模型列表均确认当前 DeepSeek API 没有 Embeddings 接口，因此改用本地多语言嵌入模型 `Xenova/multilingual-e5-small`，保持“预计算标准词表 + 运行时批量嵌入自由标签 + 余弦最近邻”的方案不变。
- 74 个标准标签向量已真实生成并提交，不依赖运行时外部 API。自由标签只在本机模型内计算，不向 DeepSeek、Hugging Face 或其他第三方发送；首次缺少模型缓存时只下载公开模型文件。
- 每个 LLM 批次的非标准标签去重后只做一次本地批量推理；标准词表值直接透传。映射结果按 `topics≤4`、`content_types≤3`、`creator_styles≤2` 去重截断。
- 本地模型不可用、下载失败、响应数量/维度异常时，自动降级为词表字符串包含匹配，最终使用“兴趣探索 / 人声杂谈 / 平实叙述”补足空组，不阻塞画像生成。
- 推荐引擎、反馈回路、Profile Schema 和 `taxonomy.mjs` 均未修改；画像仍存储标准词表键，反馈精度和旧缓存兼容性保持不变。

#### 测试覆盖

- 完整离线回归：`npm test`，130/130 通过。
- 覆盖率：`npm run test:coverage`，整体行覆盖率 93.14%；`taxonomy-mapper.mjs` 90.31%，`local-embedding-client.mjs` 85.00%，`profile-builder.mjs` 94.32%。
- 真实本地模型烟雾验证：`Vlog → 生活 / 生活记录`、`编程教程 → 科技 / 教程`、`深度解析 → 深度分析`。
- 依赖安全：`npm audit --omit=dev`，0 个已知漏洞。

#### 已知问题与待 QA 验证

- 本地模型首次在新机器运行时需要下载模型文件；下载失败会安全降级，但语义精度会降低。QA 应同时验证有缓存主路径和无模型降级路径。
- 0.40 阈值沿用批准方案，但不同嵌入模型的相似度分布不同；需用产品负责人的真实自由标签结果检查误映射率，再由产品负责人决定是否另开任务调整阈值，开发者不在本次擅自改范围。
- 本次没有再次调用 LLM 处理 1278 条真实观看标题，也没有改写用户真实画像；真实画像效果仍须 QA 在明确授权和成本边界内独立验证。

---

### 新增文件

- `src/user-memory/profile-schema.mjs`：Profile v3 迁移、校验、四层权重合成、手动覆盖和断崖变化检测。
- `src/user-memory/watch-history-parser.mjs`：兼容真实第三方导出格式，只输出隐私白名单字段。
- `src/user-memory/profile-builder.mjs`：15条/批 LLM 分类、7天缓存、2美元预检硬上限、本地降级、时间衰减和长短期分离。
- `src/user-memory/feedback-applier.mjs`：like/dislike 当前状态对账、幂等增量和场景惩罚摘要。
- `src/user-memory/profile-store.mjs`：权限0600原子写入、周快照、变化报告、断崖拒绝和个人记录删除。
- `src/user-memory/profile-visualizer.mjs`、`tools/manage-user-profile.mjs`：画像查看、手动设权、添加回避项和确认删除 CLI。
- `scripts/weekly-profile-refresh.mjs`：手动/每周全量重算入口，失败保留旧画像。
- `scripts/schedule-weekly-profile-refresh.sh`、`scripts/weekly-profile-refresh.plist.template`：每周日00:00的本机 launchd 安装器。
- `tests/*profile*.test.mjs`、`tests/watch-history-parser.test.mjs`、`tests/feedback-applier.test.mjs`：新增用户记忆层单元与集成测试。

### 修改文件

- `demo/cli.mjs`：like/dislike/not_fit_scene 保存后立即对账 Profile v3；写入失败不阻塞推荐，下次启动重试；reset 撤销画像反馈增量。
- `tools/generate-user-profile.mjs`：旧关注/收藏入口写入时自动迁移为 Profile v3。
- `package.json`：新增 `show-profile`、`profile`、`refresh-profile`、`schedule-profile-refresh` 命令。
- `.gitignore`：排除原始输入、画像历史、标签缓存和刷新日志。
- `README.md`、`data/user-data/README.md`、`docs/ARCHITECTURE.md`、`docs/PRIVACY.md`、`docs/specs/user-profile.md`：补齐中文使用、架构和隐私说明。

### 核心变更说明

- 实际实现采用“长期基础 + 短期基础 + 反馈增量 + 手动覆盖”四层结构。相比技术方案示例多出的 `feedback_adjustments` 是必要修正：否则每周重算会覆盖已累积反馈，与技术方案声明的优先级冲突。
- 最终优先级为 `手动覆盖 > 反馈增量 > 0.7×长期 + 0.3×短期`；v2只存在长期层时有效权重不变，推荐核心无需修改。
- 时间衰减为0–90天1.0、91–180天0.5、180天以上0.2；已有真实历史画像每周长期单项最多变化0.09，短期层仍可快速响应。
- 反馈不按调用次数累加，而是从当前反馈状态重新对账；同一dislike应用10次只生效一次，like改dislike会先撤销旧奖励。大量负反馈饱和后撤销也能正确重算。
- 真实样本中的1278条记录全部解析成功；样本没有点赞字段，程序明确记为未知，不推断。`author_mid`、封面、URI等非白名单字段均丢弃。

### 测试覆盖

- 完整回归：`npm test`，122/122通过。
- 覆盖率：`npm run test:coverage`，整体行覆盖率93.05%；用户记忆核心各文件行覆盖率87.5%–98.4%。
- 真实格式只读验证：1278/1278解析，0条跳过，Profile v3生成成功，外部模型调用0次，未写入用户真实画像。
- CLI集成：反馈即时写Profile v3；本地每周刷新会生成快照、活动画像、缓存和变化报告。
- 调度文件：`zsh -n` 与 `plutil -lint` 均通过。

### 已知问题与待QA/产品验证

- “Top 1 like率≥60%”和“dislike后同类推荐占比下降≥50%”属于真实使用效果指标，开发测试只能证明权重、排序信号和闭环生效，仍需产品负责人用真实推荐独立观察，不能由开发者宣布达标。
- 开发阶段没有把真实观看标题发送给外部模型，也没有产生真实LLM成本；LLM路径使用严格Mock验证。若QA要在线复现，须再次确认服务商隐私政策和费用。
- launchd安装器已提供但未在临时工作树中安装，避免调度路径指向开发工作树；合并到正式目录后由用户运行 `npm run schedule-profile-refresh`。
- 自动抓取B站最新观看历史仍属后续任务；本期按批准范围读取用户主动导出的本地JSON。

---

## QA 报告

详见 `tasks/review/TASK-005-QA-REPORT.md`（QA通过自动化测试，但产品负责人实测后发现问题，见下方）。

---

## 产品负责人修改指令（2026-07-21）

### 实测发现的问题

用产品负责人真实导出的 1278 条观看历史跑了一次 LLM 画像生成，发现以下问题：

1. **标签词表覆盖不足**：41 次 LLM 调用中，大量批次因 LLM 返回的标签不在规范词表中而被降级为本地规则模式。产品负责人的真实观看内容涵盖日常(193条)、人文历史(98条)、数码(97条)、科学科普(93条)、影视杂谈(80条)、搞笑(42条)、美食(38条)等 93 个分区，而当前词表偏向"科技/知识型用户"，导致"Vlog""生活记录""日常闲聊""编程教程"等标签被词表拦截。

2. **画像结果失真**："内容分享"和"平实叙述"权重均达到 1.00，明显是词表收窄导致的分析偏差。

3. **通用性风险**：当前架构依赖预设的标签词表做"同词匹配"。如果用户兴趣变了、或者服务对象换成其他用户，词表必须人工更新——这对一个"通用工具"来说是不可接受的限制。

### 产品方向

**标签系统从"规则词表匹配"改为"语义理解匹配"。**

具体期望：
- LLM 分析内容时可以自由输出自然语言标签，不受预设词表限制
- 内容标签与用户画像之间、画像与场景规则之间的匹配，不再依赖"同词匹配"，而是通过语义相似度来理解
- 系统应能适配任何用户的口味，不需要人工维护词表

### 不做

- 不改变画像的四层权重架构（手动覆盖 > 反馈增量 > 0.7×长期 + 0.3×短期）
- 不改变画像存储结构和 CLI 面板
- 不改变反馈闭环机制

### 需要技术负责人回答的问题

1. 用嵌入模型还是 LLM 做语义匹配？各自的成本、精度、延迟对比。
2. 去掉词表后，反馈闭环（like/dislike → 降权重）如何保持准确性？如果画像标签是"硬核编程教程"，而用户 dislike 了一个"Python入门教学"，系统如何知道该降哪个？
3. 嵌入模型/语义匹配引入的外部依赖和降级路径。
4. LLM 自由标签的一致性如何保证？同一个视频两次分析可能输出不同的措辞，是否会影响匹配稳定性？

---

## 修改技术方案 v2（2026-07-21，技术负责人）

### 问题分类

系统架构缺陷：画像构建通道强制词表枚举，导致 LLM 无法表达真实内容、大量降级为错误兜底。

### 根本原因（代码层面）

`profile-builder.mjs` 中两处硬约束共同导致失真：

1. `historyTaggingRequest()`：prompt 里列出完整词表，并要求「不要输出词表外内容」
2. `historyTaggingSchema()`：JSON schema 用 `enum: TOPICS` 强制 LLM 输出枚举值
3. `validateTaggingResults()`：收到任何词表外标签直接抛错，整批降级

降级后走 `localTags()`，当没有规则命中时兜底写死返回 `["内容分享"]` / `["平实叙述"]`，这就是权重异常 1.00 的直接来源。

### 推荐方案：语义映射层（Semantic Bridge）

**核心原则：不改推荐引擎的匹配逻辑，在画像构建阶段插入语义翻译。**

```
[LLM 自由表达]
  → "Vlog"、"日常生活"、"编程学习"
       ↓
[TaxonomyMapper]（新增模块）
  ① 预计算74个标准标签的嵌入向量（离线，写死入代码）
  ② 批量嵌入 LLM 自由标签（一次 API 调用）
  ③ 余弦相似度 → 最近邻映射
     "Vlog"      → "生活"    (sim=0.82)
     "日常生活"   → "生活"    (sim=0.94)
     "编程学习"   → "科技"    (sim=0.79)
  ④ 相似度 < 0.40 的标签不强制写入（宁缺毋滥）
       ↓
[aggregateWeights] → Profile v3（仍存储标准词表键）
       ↓
[Recommender / FeedbackApplier / ProfileSchema]（均不变）
```

画像存储的键仍为标准词表值，推荐引擎、反馈回路、Schema 校验**全部无需修改**。

### 回答产品负责人的 4 个问题

**Q1：嵌入模型 vs LLM 做语义匹配？**

用嵌入模型（`text-embedding-3-small`，256 维）。

| | 嵌入模型 | LLM |
|---|---|---|
| 成本 | ≈$0.000002/次构建 | 贵 150 倍 |
| 延迟 | 画像构建时一次批量调用，推荐时 0 延迟 | 每次推荐都调用 |
| 确定性 | 同文本 → 同向量 → 稳定 | 自然语言输出，每次可能不同 |
| 用途匹配 | 专为相似度设计 | 过度 |

**Q2：反馈闭环如何保持准确性？**

词表不取消，只改变「LLM → 词表」的通道：从「强制枚举」改为「语义映射」。视频的 `ai_tags` 仍由 `llm-enricher` 生成标准词表标签。用户 dislike 时走的是视频的标准标签 → `feedback_adjustments` 仍然精确，反馈回路完全不受影响。

**Q3：外部依赖和降级路径？**

- 新增依赖：OpenAI Embeddings API（`/embeddings`，已有 `openai-env.mjs`）
- 74 个标准标签的嵌入向量**预计算后写死进代码**（约 60KB），完全离线可用，无运行时依赖
- 降级优先级：嵌入映射 → 字符串包含匹配（B站分区名直查词表）→ 改进后的 `localTags`
- 嵌入 API 失败不阻塞画像生成，仅降低映射精度

**Q4：LLM 自由标签一致性？**

语义映射天然吸收表达差异："Vlog" 和 "日常 Vlog" 都映射到 "生活"，结果一致。加上已有的 7 天标签缓存，同一视频重复分析时复用缓存，无需重新映射。

### 模块边界

```
新增文件：
  src/user-memory/taxonomy-mapper.mjs       语义映射核心：嵌入调用、余弦相似度、批量归一化
  scripts/generate-taxonomy-embeddings.mjs  一次性脚本：预计算词表嵌入，输出至下方文件
  src/user-memory/taxonomy-embeddings.mjs   预计算结果：74个标准标签的嵌入向量（提交入库）

修改文件：
  src/user-memory/profile-builder.mjs       3处外科手术式修改（见开发任务）
  tests/                                    新增语义映射测试

不修改：
  feedback-applier.mjs、profile-schema.mjs、recommender.mjs、taxonomy.mjs
```

### 开发任务拆分（交开发工程师执行）

---

#### 任务 1：预计算词表嵌入向量

新建 `scripts/generate-taxonomy-embeddings.mjs`，内容如下：

```javascript
// 一次性脚本：生成词表嵌入，输出到 src/user-memory/taxonomy-embeddings.mjs
// 用法：node scripts/generate-taxonomy-embeddings.mjs
// 需要 OPENAI_API_KEY 环境变量
import { TOPICS, CONTENT_TYPES, CREATOR_STYLES } from "../src/recommendation-core/taxonomy.mjs";
// 调用 OpenAI /embeddings（model: text-embedding-3-small, dimensions: 256）
// 三组标签合并为一次 batch 请求（共 74 条）
// 输出文件格式：
// export const TAXONOMY_EMBEDDINGS = {
//   topics: { "AI": [0.12, -0.03, ...], "生活": [...], ... },
//   content_types: { ... },
//   creator_styles: { ... }
// };
```

生成后将 `src/user-memory/taxonomy-embeddings.mjs` 提交入库（不依赖运行时 API 调用）。

---

#### 任务 2：新建 `src/user-memory/taxonomy-mapper.mjs`

导出以下两个函数：

```javascript
// normalizeTags(freeTags, options)
// 输入：{ topics: string[], content_types: string[], creator_styles: string[] }（LLM 自由标签）
// 输出：同结构，但值均为词表内标准标签
// options: { client, threshold = 0.40, logger }
// 若嵌入 API 不可用，降级至 fallbackNormalize(freeTags)

// normalizeFreeTagsBatch(taggedBatch, options)
// 输入：{ event, tags }[] （tags 为 LLM 自由标签）
// 一次嵌入 API 调用处理整批，返回 { event, tags }[]（tags 已替换为标准标签）
```

实现要求：
- 余弦相似度计算纯 JS，无外部依赖
- 每组标签去重，上限 topics≤4、content_types≤3、creator_styles≤2
- 相似度低于 threshold（0.40）的标签不写入结果（宁可少于强写错）
- 若映射后某组为空，调用 `fallbackNormalize` 补充（基于 B站分区字符串查词表，优先于旧的"内容分享"默认值）
- 降级函数 `fallbackNormalize(freeTags)` 直接用 `freeTags` 内的字符串做 `TOPICS/CONTENT_TYPES/CREATOR_STYLES` 包含匹配，匹配失败才返回 `"兴趣探索"` / `"人声杂谈"` / `"平实叙述"`（不再全部默认"内容分享"）

---

#### 任务 3：修改 `src/user-memory/profile-builder.mjs`（3 处）

**修改 3a：`historyTaggingRequest()`**

删除 prompt 中的词表枚举和限制语句，替换为自然语言描述：

```javascript
// 旧（删除这4行）：
`topics 词表：${TOPICS.join("、")}`,
`content_types 词表：${CONTENT_TYPES.join("、")}`,
`creator_styles 词表：${CREATOR_STYLES.join("、")}`,
"每条记录选择最少且充分的标签，不要输出词表外内容。"

// 新（替换为）：
"topics：描述视频的内容主题，1-4 个短语，每个不超过 10 字，如：历史人文、日常 Vlog、编程技术。",
"content_types：描述视频的呈现形式，1-3 个短语，如：教程、播客、Vlog、解说、实况、杂谈。",
"creator_styles：描述创作者的表达风格，1-2 个短语，如：幽默吐槽、严谨理性、平实日常。",
"优先用简洁的中文短语，证据不足时使用宽泛标签。"
```

**修改 3b：`historyTaggingSchema()`**

将三个标签字段的 JSON schema 从枚举数组改为自由字符串数组：

```javascript
// 旧：
topics: stringArray(TOPICS, 1, 4),
content_types: stringArray(CONTENT_TYPES, 1, 3),
creator_styles: stringArray(CREATOR_STYLES, 1, 2)

// 新（直接内联，不再调用 stringArray）：
topics:        { type: "array", minItems: 1, maxItems: 4, uniqueItems: true,
                 items: { type: "string", minLength: 1, maxLength: 20 } },
content_types: { type: "array", minItems: 1, maxItems: 3, uniqueItems: true,
                 items: { type: "string", minLength: 1, maxLength: 20 } },
creator_styles:{ type: "array", minItems: 1, maxItems: 2, uniqueItems: true,
                 items: { type: "string", minLength: 1, maxLength: 20 } }
```

**修改 3c：`validateTaggingResults()`**

删除词表校验，改为基本合法性检查：

```javascript
// 旧（删除）：
if (!Array.isArray(item[group]) || item[group].some((key) => !isTaxonomyValue(group, key))) {
  throw new TypeError(`LLM 返回词表外 ${group}`);
}

// 新（替换）：
if (!Array.isArray(item[group]) || item[group].length === 0) {
  throw new TypeError(`LLM 返回的 ${group} 无效`);
}
// 过滤掉空字符串，截断过长内容
tags[group] = [...new Set(item[group]
  .filter(s => typeof s === "string" && s.trim().length > 0)
  .map(s => s.trim().slice(0, 20)))];
```

**修改 3d：`tagEvidence()` 中插入语义映射**

在拿到 LLM 返回结果（`validateTaggingResults` 之后）、写入缓存之前，调用 `normalizeFreeTagsBatch`。 修改位置在 `for (const event of pending)` 循环之前：

```javascript
// 新增：批量将自由标签映射为标准词表标签
const normalizedByEventId = await normalizeFreeTagsBatch(byId, {
  client: options.embeddingClient,
  threshold: options.normalizationThreshold ?? 0.40,
  logger: options.logger
});
// 之后 for 循环中用 normalizedByEventId.get(event.event_id) 替代 byId.get(event.event_id)
// 缓存存储映射后的标准标签（taxonomy values），isFreshCacheEntry 校验不变
```

`normalizeFreeTagsBatch` 接收 `Map<eventId, freeTags>` 或 `Map<eventId, tags>`，返回 `Map<eventId, normalizedTags>`。

---

#### 任务 4：更新测试

在 `tests/` 下新增 `taxonomy-mapper.test.mjs`，覆盖：

- `"Vlog"` → 映射结果在 `TOPICS` 中，且为语义相近的主题（如 "生活"）
- `"编程教程"` → 映射结果在 `TOPICS` 中（如 "科技"）
- `"深度解析"` → 映射结果在 `CONTENT_TYPES` 中（如 "深度分析"）
- 嵌入 API 失败（mock 抛错）→ 降级到字符串匹配，不抛错
- 相似度均低于阈值 → 返回非空组（fallback 补充）
- 批量输入 0 条 → 返回空 Map

在 `tests/profile-builder.test.mjs` 中补充：

- LLM 返回词表外标签（如 `"日常Vlog"`）→ 不再抛错，触发映射
- 映射后 `isFreshCacheEntry` 校验通过（缓存存储的是标准标签）
- 现有 122 个测试必须全部保持通过

---

### 风险与隐私影响

- 嵌入 API：发送的是视频的公开标签字符串（如 "Vlog"），不含用户 UID、观看记录或任何 PII，无隐私风险
- 词表嵌入预计算后写死入代码（约 60KB），不依赖运行时 API，离线可用
- 映射阈值 0.40 为保守值；若映射率偏低可适当下调至 0.35，但须先跑真实样本验证

### 失败降级

- 嵌入 API 不可用 → 使用 `fallbackNormalize`（字符串包含匹配），画像精度降低但不阻塞
- 相似度均低于阈值 → 强制取同组相似度最高项（兜底保留至少 1 个标签）
- 全批次降级 → `generation_source` 记为 `"local-fallback-v1"`（已有逻辑，不变）

### 技术方案批准（v2）

- [x] 修改技术方案已完成（2026-07-21，技术负责人）
- [x] 产品负责人已授权开发工程师执行，并允许替换嵌入模型（2026-07-21）

---

## 决策历史

| 日期 | 决策者 | 决策内容 | 原因 |
|------|--------|----------|------|
| 2026-07-20 | 产品负责人 | 允许系统读取B站观看历史 | 比收藏更能反映真实偏好 |
| 2026-07-20 | 产品负责人 | 先用现有1000+条导出JSON，后续做自动化抓取 | 先验证效果，再优化采集流程 |
| 2026-07-20 | 产品负责人 | 反馈自动降低不喜欢的主题权重 | 快速响应用户偏好变化 |
| 2026-07-20 | 产品负责人 | 区分长期偏好和最近兴趣 | 避免短期波动污染长期画像 |
| 2026-07-20 | 产品负责人 | 每周自动重算画像 | 平衡实时性和计算成本 |
| 2026-07-20 | 产品负责人 | 希望有一个画像可视化面板 | 增强透明度和用户控制权 |
| 2026-07-20 | 产品负责人 | 短期窗口为30天；like +0.05、dislike -0.15 | 稳定短期画像且让负反馈更快生效 |
| 2026-07-20 | 产品负责人 | 提供真实观看历史样本（1278条） | 确认第三方导出字段格式 |
| 2026-07-21 | 产品负责人 | 授权开发工程师在独立工作区启动 TASK-005 | 解决任务卡状态交接阻塞 |
| 2026-07-21 | 产品负责人 | 标签系统从词表枚举改为语义映射 | 词表覆盖不足导致画像失真，需支持任意用户口味 |
| 2026-07-21 | 技术负责人 | 采用嵌入模型语义映射层方案，不改动推荐引擎 | 成本最低、改动范围最小、反馈回路不受影响 |
| 2026-07-21 | 产品负责人 | 允许用可用的本地嵌入模型替换 `text-embedding-3-small` | DeepSeek 当前没有 Embeddings API，需在现有环境完成语义映射 |

---

## 复盘（2026-07-21）

### 核心成果

1. **Profile v3 四层权重架构**：手动覆盖 > 反馈增量 > 0.7×长期 + 0.3×短期，1278 条真实观看历史成功生成画像
2. **语义映射层（v2 关键改进）**：本地嵌入模型（multilingual-e5-small）将 LLM 自由标签翻译为标准词表，LLM 降级率从 ~98% 降至 ~5%
3. **画像 CLI 面板**：可查看五层权重、手动编辑、添加回避项

### QA 实测结论

- 130/130 测试通过，93% 覆盖率，0 漏洞
- 真实数据实测：可识别 20 个主题、20 个内容类型、7 个创作者风格
- 反馈闭环、时间衰减、断崖检测、隐私白名单均验证通过

### 产品负责人验收发现

画像在“标签精度”上达标，但存在**结构性不足**：

1. **缺少层级关系**：所有标签平铺在一层，丢失了“科技→AI→大模型”“生活→美食→探店”这类父子关系
2. **缺少交叉信号**：系统知道用户喜欢“AI”（1.00）和“教程”（0.96），但不知道“AI+教程”和“AI+资讯”是不同的口味
3. **标签深度不够**：20 个标签在同体量系统中属于中等，但对比行业（抖音/快手数百个层级标签、Netflix 数万微标签组合），缺少细粒度的子类拆分

### 对比行业基准

| 维度 | 行业做法 | TASK-005 成果 |
|------|---------|-------------|
| 标签结构 | 层级 3-5 层 | 平铺 1 层 |
| 标签数量 | 数百个（含子类） | 20 主题 + 20 类型 + 7 风格 |
| 画像形式 | 嵌入向量为主 | 标签权重 + 嵌入模型基础设施已就绪 |
| 交叉信号 | 多标签组合表示口味 | 标签之间独立，无组合权重 |

### 经验教训

1. **不要在画像构建阶段限制 LLM**：v1 的词表枚举错误证明了“规则限制 LLM”是死路。v2 改为自由标签+语义映射后效果质变。
2. **嵌入模型是正确的基础设施投资**：虽然当前只用于标签翻译，但它为后续“向量画像”“语义匹配推荐”铺平了道路。
3. **先跑真实数据再验收**：v1 的 Mock 测试全部通过，但真实数据一跑就暴露了词表过窄的问题。真实数据测试不可替代。
4. **画像结构和平铺标签是两个不同的问题**：当前解决了标签覆盖度，但结构深度仍需后续迭代。

### 下一步

画像的结构性优化（层级标签、交叉信号、细粒度拆分）作为 TASK-006 的产品需求输入。
