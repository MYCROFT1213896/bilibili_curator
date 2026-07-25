---
name: bilibili-curator-vnext
description: "B站个人内容策展 vNext：根据通勤、睡前、专注、电台或自然语言场景，默认只选一个严格合法内容；支持换一个、反馈和可撤销画像维护。"
version: 0.1.0
author: B站个人内容策展 Agent
---

# B站个人内容策展 vNext

## 何时使用

用户表达以下任一意图时使用本 Skill：

- 想在通勤、睡前、专注或电台场景找一个 B站内容；
- 询问某个候选是否需要持续看屏幕；
- 对刚才的推荐说“换一个”“这个不错”“不喜欢”“不适合现在”；
- 询问、修改或删除系统记住的内容偏好。

不要与旧 `bilibili-personal-recommender` 或测试 Skill 同时响应同一请求。

## 唯一业务入口

项目目录固定为：

`/Users/mac/Documents/bilibili-curator-agent-next`

只允许通过下列门面读写业务状态：

- `node tools/curator-runtime-cli.mjs`
- `node tools/data-readiness-cli.mjs`

不得直接编辑画像、内容池、反馈账本、运行状态或部署闸门。不得提取浏览器 Cookie、Token、UID 或登录凭据。浏览器只能在用户可见页面获取已经授权的公开视频证据。

## 推荐回合

1. 把用户原话映射为 `scene_id` 或 `user_description`，调用 `recommend start`。
2. 读取返回 JSON 的 `next_action`。只看它给出的 `role`、`request.hermes_input`、`request.instructions` 和 `request.output_schema`。
3. 按对应角色最小提示词生成一个 JSON 对象，再调用 `recommend continue`。
4. 重复第 2～3 步，直到状态为 `completed`、`degraded` 或需要用户澄清。
5. 默认只展示第一条推荐，最多三条。只告诉用户标题、UP 主、时长、公开链接和一句可核查理由，不展示内部路径、分数、候选哈希、运行 ID 或调试字段。
6. 展示成功后记录 `shown`；只有用户真实打开、播放、喜欢、不喜欢、换一个或明确说场景不合适时，才记录对应反馈。展示不等于接受。

四个外部角色分别读取：

- `prompts/scene-compiler.md`
- `prompts/profile-curator.md`
- `prompts/content-analyst.md`
- `prompts/final-curator.md`

## 连续交互

- “换一个”：为同一场景启动新请求，并把上一条作为明确排除；不要绕过当前合法候选池。
- “这个不错”：记录 `like`；如果只是播放，记录 `played`，不要擅自升级成喜欢。
- “不喜欢”：记录 `dislike`，但只把用户明确表达作为负向证据。
- “不适合现在”：记录 `not_fit_scene`，只影响当前场景，不污染全局厌恶。
- “你觉得我喜欢什么”：读取当前画像的可读摘要，不展示证据账本或内部权重。
- 修改或删除偏好：先复述将变更的具体字段，走画像补丁预览；未经用户确认不提交正式画像。

## 失败与降级

- `ok:false`：用简短中文说明可操作原因，不泄漏路径、堆栈或输入数据。
- Hermes 输出被拒绝：接受门面的确定性回退，不自行扩大候选范围。
- 空候选：明确说当前严格条件下没有合格内容；可以询问用户是否换场景或等待内容池更新，但不能切到旧宽松规则冒充结果。
- 状态可恢复：若进程中断，使用 `recommend inspect --run-id` 继续当前 `next_action`，不要重放已完成动作。
- 正式画像或内容闸门关闭：只保留预览，向用户说明尚未批准写入。

## 隐私边界

- Hermes 画像分析只接收规则精选的 `behavior_evidence_batch`，不直接读取未经清洗的完整历史导出。
- 精选证据可以包含公开视频标题、UP 主、分区、完成度分档、明确互动、粗粒度新旧区间和入选原因。
- 不把短暂试播、沉默、未点击或单次跳过推断为“不喜欢”。
- Hermes memory 只保存简短可读画像投影和使用习惯；结构化画像、证据、反馈和审计仍以项目门面为真相源。

## 定时维护

定时任务只由仓库安装器配置：

- 每日 15:00：内容池刷新与候选健康检查；
- 每周日 15:30：新增高价值证据的增量画像维护。

成功且无重要变化时保持安静；失败时只报告一次可操作错误。Skill 自己不得新增、修改或删除 cron。
