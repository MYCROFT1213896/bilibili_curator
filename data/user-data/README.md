# 用户画像输入数据

这里用于放置你主动导出的 B站观看历史、关注与收藏数据。真实文件默认被 Git 忽略，不会提交到仓库。

> TASK-014 新边界：把文件放入本目录不等于授权系统或 Hermes 使用。默认长期链路必须先通过 `npm run data-readiness -- authorization status/configure` 建立明确授权，再由规则生成精选 `BehaviorEvidenceBatch`。下文 `generate-profile` / `refresh-profile` 是 TASK-005 遗留兼容入口，不是 vNext 默认维护方式。

## 文件格式

`follows.json`：

```json
[
  { "name": "某科技 UP 主", "video_titles": ["AI 教程", "编程技巧"] }
]
```

`favorites.json`：

```json
[
  { "title": "深度学习入门", "up_name": "某科技 UP 主", "category": "科技" }
]
```

`watch-history.json` 支持数组，或包含 `data/list/history/items` 数组的对象。已用当前第三方导出格式验证以下字段：

```json
[
  {
    "bvid": "BV...",
    "title": "公开视频标题",
    "author_name": "UP 主名称",
    "tag_name": "分区",
    "view_at": 1753046400,
    "duration": 600,
    "progress": 420,
    "is_fav": 1
  }
]
```

程序只保留视频 ID、标题、UP 主、分区、观看时间、视频时长、观看进度和收藏标记。当前样本没有点赞字段，因此点赞状态会记为“未知”，不会猜测。`author_mid`、封面、URI、Cookie 等其他字段全部丢弃。

不要在这些文件中加入 Cookie、Token、密码、私信、评论或弹幕。

运行 `npm run generate-profile -- --confirm-send` 后，关注名称、收藏标题、UP 主和分区会发送给配置的大模型 API 服务商用于生成画像。程序设置 `store: false`；OpenAI API 默认不使用业务/API 输入输出训练模型，但服务商仍可能按其数据控制政策保留必要日志。未加 `--confirm-send` 时程序不会发送数据。

运行 `npm run refresh-profile -- --confirm-send` 时，观看历史中的上述白名单字段可能发送给配置的大模型分类；使用 `--local-only` 可确保不调用外部模型。原始输入、画像标签缓存、周快照和变化报告都保存在本机并被 Git 忽略。
