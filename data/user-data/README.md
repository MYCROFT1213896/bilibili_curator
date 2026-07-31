# 用户画像输入数据

这里用于放置你主动导出的 B站观看历史、关注与收藏数据。真实文件默认被 Git 忽略，不会提交到仓库。

> 把文件放入本目录不等于授权系统或 Hermes 使用。当前宿主只接受通过
> `node tools/curator-host-cli.mjs behavior import` 明确声明来源、用途和授权的受控输入；
> 旧 `data-readiness`、`generate-profile` 与 `refresh-profile` 命令已删除。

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

导入动作只在本地完成字段白名单、去重、游标和事实摘要；它不会因文件存在而自动读取，也不会把
Cookie、Token、UID 或原始完整历史发送给推荐终选。需要 Hermes 维护画像时，必须先由
`profile prepare` 生成最小输入，再由 `profile resolve` 校验并发布 `minimal-profile.v1`。

真实来源读取、默认 Hermes Skill/cron 安装或外部 provider 调用都需要产品负责人另行批准。
