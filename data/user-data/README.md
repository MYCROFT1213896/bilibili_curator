# 用户画像输入数据

这里用于放置你手动导出的 B站关注与收藏数据。真实文件默认被 Git 忽略，不会提交到仓库。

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

只放上述公开内容字段，不要填写 UID、Cookie、Token、密码或观看历史。

运行 `npm run generate-profile -- --confirm-send` 后，关注名称、收藏标题、UP 主和分区会发送给配置的大模型 API 服务商用于生成画像。程序设置 `store: false`；OpenAI API 默认不使用业务/API 输入输出训练模型，但服务商仍可能按其数据控制政策保留必要日志。未加 `--confirm-send` 时程序不会发送数据。
