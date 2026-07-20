# TASK-003 QA 报告

**任务编号**：TASK-003  
**任务标题**：升级内容理解（LLM标签引擎）+ 建立真实用户画像与场景  
**QA执行人**：Claude Code（技术负责人兼QA）  
**QA日期**：2026-07-20  
**QA结论**：❌ **不通过**

---

## 执行摘要

TASK-003 的工程实现完成度高，代码质量良好，测试覆盖率达标（87/87通过，行覆盖率93.70%）。但**核心功能验收失败**：

1. **关键问题未修复**："这波躺赢了"（娱乐搞笑视频）仍被标注为"科技/工作流"，与TASK-002 QA报告中暴露的问题完全一致
2. **当前内容池仍使用 rule-v1 标签**（100%），未接入真实 LLM 标注
3. **专注场景推荐仍然离谱**：Top 1 推荐"订书钉演奏《千本樱》"，不是白噪音/环境音
4. **黄金集基线准确率仅 49.3%**，远低于 80% 门槛

**根本原因**：开发工程师完成了所有代码和测试，但**未在真实 LLM 环境中运行内容池更新**，当前签入的 content-pool.json 仍是 TASK-002 的旧数据。

---

## 验收标准检查

### 产品定义的成功标准

#### 内容理解层面

| 标准 | 状态 | 证据 |
|------|------|------|
| LLM 标签引擎能准确标注视频 | ❌ 失败 | 当前内容池 100% 使用 rule-v1，未接入 LLM |
| 10个随机样本标签准确率 > 80% | ❌ 失败 | 黄金集基线 49.3%，远低于 80% |
| 不再出现"娱乐搞笑被标为科技"错误 | ❌ 失败 | "这波躺赢了"仍被标为"科技/工作流" |
| 标签兼容 schema，validator 校验通过 | ✅ 通过 | 所有 350 条视频 schema 校验通过 |

#### 用户理解层面

| 标准 | 状态 | 证据 |
|------|------|------|
| 有基于真实数据的用户画像 | ⚠️ 待产品负责人提供数据 | 工具已实现，但需用户授权数据 |
| 画像包含真实兴趣 topics | ⚠️ 待产品负责人验证 | 同上 |
| Scene Card 重新设计后，专注场景不再推荐高信息密度内容 | ❌ 失败 | Top 1 仍是音乐表演，不是白噪音/环境音；188/350视频适配专注场景，但多为高信息密度内容 |

#### 集成验证

| 标准 | 状态 | 证据 |
|------|------|------|
| 新画像 + 新场景 + 旧推荐引擎 → 推荐结果符合直觉 | ❌ 失败 | 专注场景推荐"订书钉演奏《千本樱》"，不符合直觉 |
| 所有现有测试通过 | ✅ 通过 | 87/87 通过 |
| 手动验证至少 3 个场景推荐结果感到"合理" | ⚠️ 待产品负责人验证 | 需产品负责人主观判断 |

---

## 失败项详细分析

### 失败项 1：关键反例未修复

**测试步骤**：
```bash
node --input-type=module -e "
import {readFileSync} from 'fs';
const pool = JSON.parse(readFileSync('./data/content-pool.json', 'utf8'));
const video = pool.items.find(v => v.video_id === 'BV1KKKn6HE67');
console.log('这波躺赢了');
console.log('  topics:', video.ai_tags.topics.join(', '));
console.log('  suitable_scenes:', video.ai_tags.suitable_scenes.join(', '));
"
```

**期望结果**：
- topics: 娱乐, 搞笑
- suitable_scenes: []（不应进入任何场景）

**实际结果**：
- topics: 科技, 工作流, 知识科普
- suitable_scenes: scene_commute, scene_radio_talk, scene_sleep, scene_focus

**影响**：这是 TASK-002 QA 报告中明确指出的问题，TASK-003 的核心目标就是修复此问题，但**完全未修复**。

### 失败项 2：当前内容池未接入 LLM

**验证命令**：
```bash
node --input-type=module -e "
import {readFileSync} from 'fs';
const pool = JSON.parse(readFileSync('./data/content-pool.json', 'utf8'));
const sources = {};
pool.items.forEach(v => {
  const source = v.ai_tags?.tagging_metadata?.source || 'unknown';
  sources[source] = (sources[source] || 0) + 1;
});
console.log('标签来源分布:', sources);
"
```

**期望结果**：至少部分视频使用 llm-v1 标签

**实际结果**：
```
标签来源分布: { 'rule-v1': 350 }
```

**根本原因**：开发工程师未在配置了 `OPENAI_API_KEY` 的环境中运行 `npm run update-pool`，当前签入的 content-pool.json 仍是 TASK-002 的数据。

### 失败项 3：专注场景推荐不符合预期

**验证命令**：
```bash
node demo/cli.mjs --scene scene_focus --profile profile_tech_analyst
```

**期望结果**：推荐白噪音/轻音乐/环境音类内容

**实际结果**：
```
推荐：新乐器！订书钉演奏《千本樱》
理由：音乐表演适合专注工作
```

**分析**：
1. Scene Card 已正确重设计（`information_density: "low"`，偏好白噪音/环境音）
2. 但当前内容池中适配专注场景的 188 个视频中，多数仍是高信息密度内容（如"寻找卢本伟"、"熊出没末路大合集"）
3. 推荐引擎从错误的候选集中挑选，结果仍然离谱

**供给侧问题**：技术方案 v2 明确要求"供给侧配套"（任务 3.4），但当前内容池中环境音类内容严重不足。

### 失败项 4：黄金集基线准确率远低于门槛

**验证命令**：
```bash
node tools/evaluate-video-tags.mjs
```

**实际结果**：
```
标签评价：49.3%，门槛 > 80%，缺失 0/30。
分字段：topics 54.0%；content_types 47.8%；creator_styles 31.7%；
information_density 55.0%；listenability 60.0%；visual_dependency 53.3%；
emotional_intensity 61.7%；pace 60.0%；suitable_scenes 17.8%
```

**分析**：
- 当前 rule-v1 基线仅 49.3%，说明规则引擎标签质量确实不足
- suitable_scenes 仅 17.8%，说明规则引擎无法准确推断场景适配性
- 这证明了 TASK-003 升级的必要性，但**升级未实际生效**

---

## 已验证通过的项目

### 1. 代码质量与测试覆盖

✅ **自动化测试**：87/87 通过
- 新增测试：taxonomy、llm-client、llm-enricher、profile-generator、tagging-evaluation
- 回归测试：所有现有测试通过
- Mock LLM 集成测试：300 条候选全部可生成合法 llm-v1

✅ **测试覆盖率**：
- 行覆盖率：93.74%（门槛 > 90%）
- 分支覆盖率：73.84%
- 函数覆盖率：94.43%

✅ **代码质量**：
- 无 JSON 解析错误
- `git diff --check` 通过
- 无敏感凭证泄露（grep 未发现真实 API Key、Cookie、Token）

### 2. 架构与模块实现

✅ **规范词表模块**（taxonomy.mjs）：
- 包含 39 个 topics（含白噪音、环境音、氛围音乐）
- 包含 27 个 content_types（含环境音）
- 包含 9 个 creator_styles
- 提供词表验证函数
- 测试通过：词表覆盖所有场景、画像、分区映射

✅ **Schema 校验器升级**：
- 支持 `source: "llm-v1"`
- 支持 `needs_llm_enrichment: false`
- 拒绝词表外标签
- 拒绝错误状态组合（如 llm-v1 + needs_llm_enrichment: true）

✅ **LLM Enricher**：
- 零依赖 OpenAI Responses API 客户端
- 批量处理（15条/批，4并发）
- 7天 ID+标题缓存
- 硬预算控制（30次调用 / 40万Token / $2）
- 词表白名单校验
- 指数退避重试
- 逐条降级

✅ **Scene Card 重设计**：
- "学习工作" → "专注工作"
- `information_density: "low"`（从 high 改为 low）
- 偏好白噪音、环境音、氛围音乐
- 排除 AI、科技、商业、深度分析、知识讲解等高信息密度内容

✅ **用户画像生成工具**：
- 隐私受控：必须 `--confirm-send` 才发送数据
- 支持 avoidance 单独明确提供
- 输出完整 schema（含 consumption_preferences、exploration）
- 脱敏示例文件

✅ **评价数据集**：
- 30 条真实内容池样本
- 人工标注完整
- 分字段判定规则
- 支持回归测试

### 3. 隐私与安全

✅ **隐私边界清晰**：
- API Key 存储在 `.env`，未提交到 Git
- README.md 明确说明数据流向
- 画像生成需要用户显式确认
- 不收集 UID、Cookie、Token、观看历史

✅ **降级机制**：
- 无 API Key 时继续使用 rule-v1
- API 失败时逐条降级
- 词表外标签触发降级
- 预算耗尽时停止标注

---

## 阻塞项与根本原因

### 阻塞项 1：未在真实 LLM 环境运行

**现象**：当前 content-pool.json 100% 使用 rule-v1 标签

**根本原因**：
1. 开发实施报告（任务卡 L12-L23）明确说明"交由 QA / 产品负责人验证"，但未实际运行
2. 报告中写"当前签入的内容池仍是 rule-v1；需技术负责人在受控 API Key 环境运行真实 LLM"
3. **这不符合 QA 流程**：开发工程师应在提交 READY_FOR_REVIEW 前自行验证核心功能可用，而非交给 QA 首次运行

### 阻塞项 2：供给侧配套未实施

**现象**：专注场景推荐结果仍然离谱

**根本原因**：
1. 技术方案 v2 任务 3.4 明确要求"供给侧配套"：
   - 前置检查现有池中环境音类内容数量
   - 方案A：采集侧配套（增加音乐分区供给）
   - 方案B：与产品负责人确认缩小场景目标
2. 开发实施报告（L21）声称"采用方案 A，增加音乐分区供给"
3. 但**实际验证发现**：188个适配专注场景的视频中，环境音类内容占比极低，多为高信息密度影视/动画/游戏内容
4. **采集规划器未修改**：profile-based-planner.mjs 未纳入场景需求，仍完全基于画像兴趣分配配额

---

## 需要修复的问题清单

### 必须修复（阻塞发布）

1. **在配置了 API Key 的环境运行内容池更新**
   - 确保至少部分视频使用 llm-v1 标签
   - 验证"这波躺赢了"等关键反例被正确标注
   - 黄金集准确率达到 > 80%

2. **实施供给侧配套**
   - 修改采集规划器，纳入场景需求（特别是专注场景的环境音需求）
   - 或显著增加音乐分区配额
   - 或与产品负责人确认缩小专注场景目标

3. **验证专注场景推荐效果**
   - Top 3 推荐应全部为低信息密度、高音频友好内容
   - 不应出现高信息密度的影视/动画/游戏内容

### 建议改进（可选）

1. **成本估算与预算设置**
   - 当前硬预算：30次调用 / 40万Token / $2
   - 350条视频 × 15条/批 ≈ 24批次，符合30次调用限制
   - 但需验证实际成本是否在 $2 以内

2. **缓存命中率验证**
   - 技术方案要求 > 60%
   - Mock 测试显示 70% 命中率
   - 需在真实环境验证

3. **质量报告输出**
   - 验证 collection_summary.tagging_quality 字段是否正确写入
   - 验证抽样输出是否包含 reasoning 字段

---

## 复现步骤（供开发工程师修复）

### 步骤 1：配置 API Key

```bash
# 创建 .env 文件（或导出环境变量）
echo "OPENAI_API_KEY=sk-..." > .env
```

### 步骤 2：运行内容池更新

```bash
npm run update-pool
```

### 步骤 3：验证标签来源

```bash
node --input-type=module -e "
import {readFileSync} from 'fs';
const pool = JSON.parse(readFileSync('./data/content-pool.json', 'utf8'));
const sources = {};
pool.items.forEach(v => {
  const source = v.ai_tags?.tagging_metadata?.source || 'unknown';
  sources[source] = (sources[source] || 0) + 1;
});
console.log('标签来源分布:', sources);
"
```

**期望**：至少部分视频使用 llm-v1

### 步骤 4：验证关键反例

```bash
node --input-type=module -e "
import {readFileSync} from 'fs';
const pool = JSON.parse(readFileSync('./data/content-pool.json', 'utf8'));
const video = pool.items.find(v => v.video_id === 'BV1KKKn6HE67');
console.log('这波躺赢了 - topics:', video.ai_tags.topics.join(', '));
"
```

**期望**：topics 包含"娱乐"或"搞笑"，不包含"科技"或"工作流"

### 步骤 5：验证黄金集准确率

```bash
node tools/evaluate-video-tags.mjs
```

**期望**：总分 > 80%

### 步骤 6：验证专注场景推荐

```bash
node demo/cli.mjs --scene scene_focus --profile profile_tech_analyst
```

**期望**：Top 1 推荐应为白噪音/环境音/氛围音乐类内容

### 步骤 7：修复供给侧配套

如步骤 6 失败，需要：

**方案 A**：修改 profile-based-planner.mjs，纳入场景需求
```javascript
// 伪代码
if (scene.scene_id === 'scene_focus') {
  // 显著增加音乐分区配额
  categoryWeights['音乐'] *= 3;
}
```

**方案 B**：与产品负责人确认缩小专注场景目标

---

## 测试环境与配置

- Node.js: v22.22.3
- 操作系统: macOS Darwin 25.2.0
- 测试时间: 2026-07-20
- 内容池: data/content-pool.json（350条，全部 rule-v1）
- 黄金集: data/evaluation/video-tagging-golden-set.json（30条）

---

## QA 结论

**状态**：❌ **不通过**

**核心问题**：
1. 关键功能未实际运行（LLM 标注未接入真实环境）
2. 核心问题未修复（"这波躺赢了"仍被误标）
3. 供给侧配套未实施（专注场景推荐仍然离谱）

**代码质量**：优秀（87/87测试通过，覆盖率93.74%）

**下一步**：
1. 开发工程师按"复现步骤"修复上述三个问题
2. 修复后提交新的 READY_FOR_REVIEW
3. 技术负责人重新执行 QA

**发布建议**：**禁止发布**。当前状态下，系统核心功能（LLM 标签引擎）未实际生效，推荐结果仍与 TASK-002 一样离谱，不满足任何产品验收标准。

---

## 附录：开发实施报告评价

开发工程师的实施报告（任务卡 L12-L50）撰写详细，技术细节准确，但存在以下问题：

1. **验收责任转移**：报告中多次写"交由 QA / 产品负责人验证"，但核心功能（LLM 标注）应在提交 REVIEW 前自行验证可用
2. **未区分"代码完成"与"功能可用"**：所有代码和测试都完成了，但核心功能未在真实环境运行
3. **供给侧配套声明不实**：报告声称"采用方案 A，增加音乐分区供给"，但实际验证发现未实施

**建议**：开发工程师在提交 READY_FOR_REVIEW 前，应自行运行端到端测试，确保核心功能在真实环境可用。QA 的职责是独立验证和发现边界问题，而非首次运行核心功能。
