# TASK-005 QA 报告

**任务编号**：TASK-005
**任务标题**：用户画像构建与维护
**QA执行人**：QA Agent (Hermes)
**QA日期**：2026-07-21
**QA结论**：⚠️ 有条件通过

---

## 执行摘要

TASK-005 的核心实现质量良好：122/122 测试全部通过，行覆盖率 93%（用户记忆核心 87.5%–98.4%）。Profile v3 四层权重架构（手动覆盖 > 反馈增量 > 0.7×长期 + 0.3×短期）实现正确，幂等反馈、时间衰减、断崖检测、隐私白名单均通过测试验证。CLI 画像面板可正常展示五层权重。两项成功标准（Top 1 like 率、dislike 后同类推荐下降比例）属于真实使用效果指标，需产品负责人手动验证，开发测试已覆盖底层机制。

---

## 验收标准检查

| 标准 | 状态 | 证据 |
|------|------|------|
| **画像真实性**：Top 1 like ≥ 60% | ⚠️ 待产品负责人验证 | 开发测试已证明反馈闭环、权重合成和排序信号生效（CLI集成测试 #16：like/dislike 即时写入 Profile v3；推荐测试 #79：12 种组合均返回 Top 1）。但"like 率 ≥ 60%"是真实使用效果指标，无法用 Mock 测试代替。需产品负责人用自己的真实推荐手动观察。 |
| **反馈响应速度**：dislike → 同类推荐下降 ≥ 50% | ✅ 机制验证通过 | 测试 #18：同一 dislike 应用 10 次只降 0.15（幂等）。测试 #19：like→dislike 先撤销旧奖励再应用惩罚。`FEEDBACK_DELTAS.dislike = -0.15`，单次 dislike 可将权重从 1.0 降至 0.85，足以影响排序。推荐核的 dislike 惩罚分同步生效。 |
| **短期/长期分离效果**：连续 7 天某主题 → 短期 > 0.3，长期 < 0.1 | ✅ 通过 | 测试 #49：100 条长期 AI 编程（200+天前）+ 7 条历史故事（0–7天前），`short_term_weights.topics.历史 > 0.3`，`long_term_weights.topics.历史 < 0.1`。合成公式 `base = long×0.7 + short×0.3` 正确。 |
| **面板可用性**：10 秒内查看理解画像，编辑即时生效 | ✅ 通过 | `npm run show-profile -- --profile profile_tech_analyst` 输出清晰表格（长期/短期/反馈/手动/生效五列）、时长偏好、回避项、编辑历史。`npm run profile -- set --group topics --key 科技 --weight 0.8` 即时写入。测试 #71–72 覆盖。 |
| **更新稳定性**：每周重算不失败、不断崖变化 | ✅ 通过 | 测试 #122：每周刷新完成快照 + Profile v3 + 缓存 + 变化报告。测试 #69：全量重算变化 > 0.5 时拒绝覆盖，旧文件保持不变（`profile_cliff_detected` 错误码）。测试 #56：LLM 失败时使用本地保守降级（`local-fallback-v1`），推荐不中断。 |

---

## 技术方案验收对照

| 要求 | 状态 | 证据 |
|------|------|------|
| v2→v3 迁移后有效权重不变 | ✅ | 测试 #115 |
| 同一 dislike 10 次只生效一次 | ✅ | 测试 #18 |
| 91–180 天权重 50%，180+ 天 20% | ✅ | 测试 #121，严格边界检查 |
| 短期/长期分离、手动覆盖、反馈增量在全量重算后受保护 | ✅ | 测试 #50 |
| 权重变化 > 0.5 拒绝静默覆盖 | ✅ | 测试 #69 |
| LLM 失败不阻塞旧画像推荐 | ✅ | 测试 #56 |
| 用户记忆层单元测试覆盖率 ≥ 80% | ✅ | feedback-applier: 98.4%, profile-builder: 93.6%, profile-schema: 87.5%, profile-store: 90.0%, profile-visualizer: 94.9%, watch-history-parser: 97.5% |
| 1278 条真实样本全量解析 | ✅ | 开发报告声明（只读验证未写入真实画像） |

---

## 隐私边界检查

| 要求 | 状态 | 证据 |
|------|------|------|
| 只读取白名单字段（标题、UP主、分区、时间、时长、进度、收藏） | ✅ | 测试 #118：`author_mid`、`cover`、`uri` 均丢弃；只保留 12 个白名单字段 |
| 未知点赞状态不猜测 | ✅ | 测试 #118：`is_liked: null`，不推断 |
| LLM 需 `--confirm-send` | ✅ | 测试 #73、refresh-profile --help 输出明确要求 |
| 本地存储，不上传云端 | ✅ | 所有数据路径在 `data/` 下，`.gitignore` 已排除原始数据和历史快照 |
| 数据可删除 | ✅ | 测试 #70：`deleteProfileData` 同时清理画像、反馈、历史快照 |
| `.gitignore` 排除原始输入、画像历史、标签缓存、刷新日志 | ✅ | 已验证 `data/user-data/*.json`（保 example）、`data/user-profiles-history/`、`data/.profile-tag-cache.json`、`logs/profile-refresh/` |

---

## CLI 功能验证

| 命令 | 状态 | 备注 |
|------|------|------|
| `npm test` | ✅ | 122/122 通过 |
| `npm run show-profile -- --profile profile_tech_analyst` | ✅ | 五层权重表格清晰展示 |
| `npm run profile -- --help` | ✅ | 用法说明完整 |
| `npm run refresh-profile -- --help` | ✅ | `--confirm-send` 要求明确 |
| `bash -n scripts/schedule-weekly-profile-refresh.sh` | ✅ | 语法检查通过 |
| `plutil -lint scripts/weekly-profile-refresh.plist.template` | ✅ | plist 格式正确 |

---

## 失败项与复现步骤

**无失败项。** 所有自动化测试通过。以下为待产品负责人验证项：

### 待产品负责人手动验证

1. **Top 1 like 率**：用真实推荐场景（如 `npm run cli -- --profile tech --scene commute`）连续使用 1 周，统计 like 数 / 推荐总数。基线 60%。

2. **dislike 后同类推荐下降**：对某视频 dislike 后，观察后续推荐中同类内容占比是否下降 ≥ 50%。

3. **LLM 路径在线验证**：开发阶段使用 Mock，未产生真实 LLM 成本。若 QA 要在线复现 LLM 路径，需确认 DeepSeek 隐私政策和费用。

---

## 发布建议

⚠️ **有条件通过，可进入产品负责人验收阶段。**

**前置条件**：
- 产品负责人确认 Top 1 like 率 ≥ 60%（需 1 周真实使用观察）
- 产品负责人确认 dislike 后同类推荐下降 ≥ 50%

**发布前 Check List**：
- [ ] 产品负责人在真实 B站 环境中使用 CLI 推荐 1 周，记录 like/dislike 数据
- [ ] 确认画像面板（`show-profile`）展示的标签与实际口味一致
- [ ] 运行一次 `refresh-profile --confirm-send`（本地模式），确认快照和变化报告生成正常
- [ ] 安装 launchd 定时任务：`npm run schedule-profile-refresh`（需先合并到正式目录）

**已知限制（不阻塞发布）**：
- 自动抓取 B站 最新观看历史仍属后续任务（TASK-006），当前需手动导出 JSON
- LLM 画像生成路径在本任务中仅通过 Mock 验证；首次真实 LLM 调用前需确认服务商费用
