# TASK-013 QA 报告：生产运行入口与真实适配器接线

**日期**：2026-07-25

**最终状态**：工程、自动化 QA 与 Hermes 实机验收均已完成

**TASK-012 发布基线**：`2baf3d9`

## 结论

TASK-013 的工程成功标准已实现：统一 JSON 生产门面、六节点真实 adapter、跨进程状态恢复、候选漂移守卫、投递/反馈幂等状态机、画像/内容正式写入闸门、画像撤销、内容快照和 doctor/status 均已落地。没有安装或修改外部 Hermes Skill、cron，也没有改动旧主工作目录。

TASK-013 已于 2026-07-25 由 Hermes 完成一次受控 `next_action` 全链路实机验证，并由产品负责人确认验收通过，任务现已标记 `COMPLETED`。

## 自动化覆盖

- 全量回归：`292/292` 通过，13 个 suite、0 失败。
- TASK-013 专项：`9/9` 通过。
- 专项覆盖率：生产运行核心行覆盖率 `89.55%`，状态存储 `92.48%`，生产 adapter `100%`。
- `doctor`：`passed:true`；Node 22.22.3、Hermes 0.19.0、LangGraph 声明与安装版本 1.4.8 均与清单一致。
- `git diff --check`：通过。

专项测试覆盖：

1. 六节点生产 adapter 全链路；
2. 进程重启后从持久状态继续；
3. 合法 ProfilePatch、ContentAnalysisPatch 和 FinalSelection；
4. `realtime-hard-v2` 硬约束违规为 0；
5. 展示不等于接受，播放事件及其重复提交幂等；
6. 默认正式写入闸门关闭；
7. 闸门开启后的画像提交、重复提交、撤销、重复撤销；
8. 内容补丁提交和重复提交；
9. 候选越界拒绝；
10. 正式内容池漂移后拒绝旧终选并使用当前快照回退；
11. 相同 action 重试幂等、冲突重放拒绝；
12. 自然语言 SceneSpec 经真实 scene compiler adapter 进入临时 Scene Card；
13. 状态校验和损坏后读取上一已提交快照；
14. 运行文件权限为 `0600`；
15. 旧 TASK-011 输入兼容读取，生产协议输出改为通用部署闸门。

## 安全检查

- 生产状态目录默认 `.runtime/production/`，Git 忽略；
- 状态目录 `0700`，状态/闸门/账本 `0600`；
- 原子替换前保留上一状态，正式画像和内容提交前保存私有快照；
- JSON 输入限制 1 MiB，状态拒绝 Cookie、Token、密码和原始观看历史字段；
- Hermes 只能选择绑定候选快照内视频；
- 内容复审没有合法公开视频摘要时不发起；
- 手动覆盖、全局回避、画像版本和内容池版本不能被 Hermes 绕过；
- `doctor` 识别当前旧 Hermes Skill 冲突、三个严格场景零供给和未配置正式闸门；
- 未修改 `/Users/mac/.hermes/skills/`、crontab 或外部 Hermes 配置。

## 已知边界

1. 真实池的睡前、专注和电台场景仍为零候选，属于 TASK-014。
2. 正式画像/内容闸门尚未开启，需 TASK-014 真实证据验收和产品负责人批准。
3. vNext Hermes Skill 尚未打包和安装，属于 TASK-015。
4. 状态恢复是生产控制器的节点提交恢复；TASK-012 的 LangGraph `MemorySaver` 仍只用于进程内受控编排，两者没有伪装成同一种 checkpoint。
5. 当前保留 30 天运行状态；TASK-016 灰度后可依据真实频率调整。

## Hermes 实机验收门槛

1. `doctor` 输出 `passed:true`，同时明确报告旧 Skill 冲突和真实供给警告；
2. 使用隔离 `BILIBILI_CURATOR_RUNTIME_DIR` 启动自然语言 `shadow` 运行；
3. Hermes 只根据 `next_action.request` 生成 SceneSpec 和 FinalSelection；
4. 每轮 `continue` 后能得到下一动作或终态，不需要了解内部文件路径；
5. 最终选择属于候选快照，硬约束违规为 0；
6. `shown` 返回 `accepted:false`，`played` 返回 `accepted:true`，重复事件幂等；
7. Hermes 不可用时提交 `output:null`，结果只在当前合法候选内确定性回退；
8. 外部 Skill、cron、正式画像和正式内容池保持不变。
