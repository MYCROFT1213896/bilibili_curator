# TASK-014 真实数据授权与 BehaviorEvidenceBatch 规格

**状态**：工程阶段 A 已完成；真实授权尚未配置，未读取个人数据。

## 目标

让规则负责数据治理，让 Hermes 负责语义归纳：

```text
用户明确授权的本机来源
→ 进程内解析、去重、异常修复、真实分布校准
→ 只保存精选 BehaviorEvidenceBatch
→ Hermes Profile Curator
→ ProfilePatch 校验、预览、确认、版本化提交与撤销
```

原始导出文件不会复制到 `.runtime`；Hermes 不直接读取未经清洗的完整历史。

## 授权记录

模板位于 `config/data-authorization.template.json`。支持来源：

- `watch_history`
- `favorites`
- `follows`
- `likes`
- `project_feedback`

交给 Hermes 的字段固定为最小白名单：

- 匿名证据 ID、来源和公开内容 ID；
- 公开标题、UP 主、分区；
- 完成度分档，不提供精确进度；
- 明确互动、粗粒度新旧区间、重复次数；
- 入选原因、证据强度和规则置信度。

授权必须包含画像范围、来源、字段、四类保留期、公开视频证据权限、开始/到期时间和目的。任何新增来源或扩大字段都会被校验器拒绝，必须形成新授权。

配置授权需要确认词：

```bash
npm run data-readiness -- authorization configure \
  --input-file <填写后的授权 JSON> \
  --confirm AUTHORIZE_CURATOR_DATA_USE
```

当前没有执行该命令。`authorization status` 返回 `not_configured`。

撤销授权需要确认词 `REVOKE_CURATOR_DATA_USE`。撤销后新证据生成立即停止；已有证据按保留期处理，也可以先预览再用 `DELETE_CURATOR_PROFILE_EVIDENCE` 删除指定画像的证据包。

## 行为筛选

策略版本为 `task-014-behavior-evidence-v1`。

- 强信号：收藏、点赞、投币、关注、重复消费、高完成度、明确正负反馈或场景反馈。
- 中等信号：相对个人真实分布属于正常完成、重复但强度不足的记录。
- 弱信号：短暂试播、无互动且完成度很低、来源含糊的孤立行为。
- 无效信号：重复事件、缺少公开内容信息、进度明显超过时长等异常记录。

完成度阈值先使用本批观看记录的中位数和上四分位数校准，再限制在保守范围内。低完成度只会被标为弱或中等证据，不会自动转成“不喜欢”。

每批最多给 Hermes 80 条精选证据。逐条记录不包含精确观看时间、精确完成比例、原始链接、Cookie、Token、UID、私信、评论或弹幕。

## CLI

```bash
# 只读查看授权状态
npm run data-readiness -- authorization status

# 只校验，不写入
npm run data-readiness -- authorization validate --input-file <授权 JSON>

# 有效授权后，从本轮 JSON 生成证据包；原始输入不落盘
npm run data-readiness -- evidence prepare --input-file <输入 JSON>

# 查看去标识索引或单批内容
npm run data-readiness -- evidence list
npm run data-readiness -- evidence inspect --batch-id <batch_id>

# 删除前预览
npm run data-readiness -- evidence delete-preview --profile-id <profile_id>
```

`evidence prepare` 的输入结构：

```json
{
  "profile_id": "profile_real_user",
  "sources": {
    "watch_history": [],
    "favorites": [],
    "follows": [],
    "likes": [],
    "project_feedback": []
  }
}
```

只有授权中启用且本次实际非空的来源可以进入处理。

## 与生产门面的连接

`recommend start` 新增可选字段 `profile_evidence_batch`。生产门面会：

1. 校验批次 Schema、安全字段和画像 ID；
2. 生成一项可审计的聚合引用；
3. 把逐条精选证据和最小画像摘要交给 Profile Curator；
4. 继续沿用原有 ProfilePatch、人工覆盖、限幅、版本漂移、正式闸门和撤销保护。

版本已更新为：

- 生产运行时：`task-014-production-runtime-v2`
- 生产 adapter：`task-014-production-adapters-v2`
- Profile Curator 提示词：`task-014-profile-curator-v2`

旧的 `profile_evidence_summaries` 输入继续兼容。

## 尚未完成

- 产品负责人尚未批准具体画像 ID、来源、保留期和公开视频字幕/章节/音频摘要权限。
- 尚未用真实行为生成初始画像预览。
- 画像确认、增量游标、跨批证据删除和 Hermes memory 投影尚未实机验证。
- 真实内容复审、复审缓存和四场景各至少 5 条供给尚未完成。
