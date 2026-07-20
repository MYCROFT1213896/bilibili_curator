# 系统架构

## 逻辑数据流

`内容候选池 → 内容理解 → 推荐决策 → B站跳转 → 自动反馈 → 用户长期记忆 → 下一次推荐`

推荐决策同时参考：

1. 长期用户画像：稳定兴趣、内容形式偏好、负向偏好。
2. 当前场景：如睡前、通勤、专注或放松。
3. 近期变化：近期接受、跳过、看腻或新出现的兴趣。

## 核心模块

- 采集层：B站公开 API、站内点击/回访、用户授权数据和手动导入等可替换适配器。
- 反馈事件层：统一记录 `user_id`、`video_id`、`event_type`、`timestamp`、`source`、`confidence`。
- 用户记忆层：保存可用于未来决策的偏好结论、来源、置信度和时效，而非仅堆积原始日志。
- 内容理解层：为候选视频提取主题、叙事形式、时长、节奏、刺激度等特征。
- 推荐层：在利用已知偏好与探索潜在兴趣间做可解释取舍。

## 韧性原则

浏览器自动化是可替换采集器。采集失败时，系统应使用站内点击/回访等较弱信号继续工作，并记录失败原因，不阻塞推荐流程。

## TASK-002 / TASK-003 内容供给与理解层

数据流如下：

`真实用户画像 + Scene Card → 分区计划器 → 热门/分区 API → rule-v1 粗标签 → 去重与 7 天合并 → llm-v1 增强 → schema 4.0 校验 → 原子替换 → 推荐核心`

- `category-mapping.mjs`：维护 13 个产品分区、B站父/子分区 ID 和主题映射。
- `profile-based-planner.mjs`：把全部用户画像和运行时 Scene Card 的 topics/content_types 合并为供给需求；通过 taxonomy 白名单反向匹配分区定义，再归一化配额。场景增删或偏好修改会在下一次更新自动生效，不包含 `scene_focus` 等场景 ID 特判。
- `bilibili-api-client.mjs`：封装热门、分区和视频详情接口；统一请求头、5 秒超时、3 次指数退避重试及错误分类。
- `rule-based-tagger.mjs`：把公开字段（含最长 2000 字的公开简介）转换为 schema 4.0 VideoItem，并标记 `needs_llm_enrichment: true`。
- `taxonomy.mjs`：topics、content_types、creator_styles 的单一规范词表，供 Prompt、schema、画像工具和测试共用。
- `llm-client.mjs`：OpenAI 端点使用 Responses strict JSON Schema 并设置 `store: false`；兼容端点可使用 Chat Completions JSON 输出。模型由 `OPENAI_MODEL` 配置，默认 `gpt-5.6-terra`；DeepSeek 批处理显式关闭思考模式并使用确定性温度，避免推理内容挤占结构化输出。
- `llm-enricher.mjs`：默认 15 条/批、4 并发，按视频 ID + 标题复用 7 天缓存；词表或 schema 不合格时逐条退回 rule-v1，并受调用次数、Token 和 2 美元成本硬预算约束。
- `content-pool-builder.mjs`：采集热门 100 条和画像/场景分区约 200 条，过滤短视频/广告、按 BVID 去重、合并 7 天内旧内容，再对最终 300–350 条候选批量增强。
- `update-content-pool.mjs`：提供 dry-run、单画像、备份、原子写入、回归验证和自动回滚；回归子进程不继承真实模型配置，确保测试离线且不会产生额外费用。
- `generate-user-profile.mjs`：读取用户手动导出的关注与收藏，显式确认后生成 `profile_real_user`；LLM 失败时使用本地保守规则，avoidance 只来自用户明确输入。
- `evaluate-video-tags.mjs`：使用带固定公开输入快照的 30 条黄金集按字段评分；配置模型时实时标注，rule-v1 基线为 49.3%，LLM 发布门槛为 >80%。

构建后的内容池必须达到 300 条发布门槛，最多保留 350 条。热门或部分分区失败时扩大可用分区配额补偿；全部 API 失败、有效数量不足、schema 不合格或回归测试失败时保留/恢复旧池。

内容标注只向 LLM 发送公开视频标题、UP 主、分区、时长、公开统计和粗标签。用户画像输入来自用户手动放入 `data/user-data/` 的关注/收藏数据；程序不读取 Cookie、Token、UID、密码或观看历史，真实输入文件默认不进入 Git。

CLI 可从当前进程或项目根目录 `.env` 读取三个 LLM 白名单配置（沿用 `OPENAI_*` 命名，可指向兼容服务商）。未设置 `OPENAI_API_KEY`、API 超时/频控、输出越界或预算耗尽时，内容池继续使用 rule-v1。已有 llm-v1 标签在 7 天内且标题未变化时直接复用，避免重复付费。质量报告写入 `collection_summary.tagging_quality`，只包含公开样本与汇总指标。

## 待决技术问题

- 用户记忆初期采用简单数据库还是 Mem0。
- 真实关注/收藏的长期更新频率，以及是否需要本地化模型替代外部 API。
- 用户记忆层如何保存画像演化来源和用户人工修订。
