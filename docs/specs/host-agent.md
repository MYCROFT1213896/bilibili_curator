# Hermes 宿主 Agent 目标规格

> **状态：022-A～E 已实现并完成合成与隔离 QA。** 默认 Hermes profile、真实 cron、真实个人数据
> 和产品质量验收仍需产品负责人单独批准。

## 目的

Hermes 是个人内容策展系统唯一的宿主 Agent。仓库不再实现第二套 Agent Runtime；仓库向 Hermes
提供一份 Skill 工作手册、一个稳定 CLI 和受版本控制的本机私有状态。

## Hermes 负责

- 判断用户当前要维护画像、描述场景、获取推荐、管理预设还是查看队列；
- 在画像维护时保守比较新事实与 active `minimal-profile.v1`；
- 把用户简短描述编译为 `SceneSpec`；
- 在本地硬过滤后的候选视图中做语义相关性、场景适配、排序和理由；
- 输出受 Schema 约束的 `ProfileProposal`、`SceneSpec`、`FinalSelection` 或 `QueueSelection`。

## Hermes 不负责

- 直接读写 `.runtime`、`data/` 或授权闸门；
- 解析 Cookie、Token、UID、浏览器登录态或寻找新数据源；
- 自己实现去重、权限、版本、哈希、原子写、回滚或展示前可用性检查；
- 在合法候选外搜索、补选或降低硬门槛；
- 把反馈账本、设置账本或自然语言画像中的猜测变成隐藏硬约束。

## Skill 与工具关系

Skill 只定义意图路由、动作顺序、请求/响应契约、隐私边界、重试次数和用户可见降级。
所有状态动作必须通过：

```bash
node tools/curator-host-cli.mjs <domain> <action>
```

同一请求内，Hermes 最多对非法 SceneSpec 或 FinalSelection 修正一次，即总计最多两次生成尝试。
仍非法时执行任务卡规定的确定性失败路径，不启用旧 Runtime 或软算法。

## 四种工作模式

1. **画像维护**：`behavior import` → `profile prepare` → Hermes 提案 → `profile resolve`。
2. **临时场景推荐**：`scene prepare` → Hermes SceneSpec → `scene resolve` → 推荐。
3. **实时推荐**：`recommend prepare` → Hermes FinalSelection → `recommend resolve`。
4. **每日队列**：`maintenance daily` 受控编排内容刷新和每个 active preset 的队列生成。

Hermes memory 只能帮助对话连续性，不能替代工具返回的 active 版本、候选快照或账本。

## 完成标准

- 新 Skill 不引用旧 CLI、旧六角色协议或任何私有文件路径；
- 四种模式全部由同一门面完成；
- Hermes 输入通过隐私快照测试，输出通过 Schema、成员、版本、哈希和时效校验；
- 任何失败都不会扩大授权、候选或硬约束。
