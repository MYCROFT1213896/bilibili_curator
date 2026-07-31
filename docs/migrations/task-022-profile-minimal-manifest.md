# TASK-022 minimal-profile 迁移清单

> **状态：022-A 启动前置；本轮只记录来源，不复制源码。**

## 来源风险

当前工作区 `src/profile-minimal/` 为空。唯一已知来源是旧工作区
`/Users/mac/Documents/bilibili-curator-agent/src/profile-minimal/` 的未跟踪目录；它没有 Git 基线，
且正式能力与 Phase C-2 实验运行层混放。源目录存在和下列哈希匹配是 022-A 的硬前置。

## 允许逐文件迁移

| 文件 | SHA-256 | 目标用途 |
|---|---|---|
| `factual-summary.mjs` | `6ca928cfc867925537d768a3898043f4a605067a8c0faa84af5309afa7a04976` | 从白名单行为生成最小事实摘要 |
| `profile-schema.mjs` | `d4033411bfd8e8e6e92a558a3992436a717b18e66523e1fa2274afb801cfbd23` | `minimal-profile.v1` Schema/校验 |
| `prompt.mjs` | `3139a28f49dc9a7e1cb664285dcf6aaf57d9c66e1f630e6b6e57609810fc06f6` | 画像生成契约 |
| `render.mjs` | `b5ddacce37cb996e3200ec95bd062c9b64e371dbec286a293fa6ac4fe65773a1` | Markdown 渲染 |

逐文件审计结果：上述文件只依赖 Node 内建模块、`watch-history-parser` 或同一白名单目录文件；当前未发现
对 taste profile、`taxonomy-hierarchy.mjs`、Profile v3、六通道召回或 Phase C-2 运行层的导入。
实施时仍必须重新计算哈希和传递 import，不得仅信本文。

## 不得原样迁移

| 文件 | 已核对 SHA-256 | 处理 |
|---|---|---|
| `index.mjs` | `32f40438e4e93e7bfcf7e7d7f04415d6941369eef14eacc34cc19054b6948d72` | 含实验导出；在新工作区重建只导出四个白名单模块 |
| `background-supply.mjs` | `f004165b011356fb8b1fc8283dbc6ae4c4c9023b973f84e2868352c81261c625` | Phase C-2，禁止迁移 |
| `formal-rounds.mjs` | `068f92ec6190bd7e0a538d079aa842be77c94a9a57f5ae11295b1fbb01eb33a1` | Phase C-2，禁止迁移 |
| `phase-c2-scenes.mjs` | `94b59108c5150220c8dfd36b01b35956c462da7427ec89e44fdce2ad33333ec4` | Phase C-2，禁止迁移 |
| `recommendation-validation.mjs` | `98e60ce2c4491f915b206d62b25e341b2cbef02dbb977e011f10d09280287c96` | Phase C-2，禁止迁移 |
| `recommendation-summary.mjs` | `bbd0a624bd438840b77965064d408856de8e6536d9872cf4f5e48aab78c647c6` | 默认禁止；如未来需要必须单独审查和决策 |

禁止整目录复制。禁止项的哈希只用于确认当前审查对象，不能把禁止文件变成允许迁移文件。

## 迁移验证

1. 确认来源仍存在，重新计算四个允许文件的完整 SHA-256；任一漂移则停止并请产品负责人确认；
2. 逐文件和传递 import 扫描，确认未引入冻结模块或实验运行层；
3. 在目标目录重建干净 `index.mjs`，只导出批准能力；
4. 用去标识化 fixture 验证事实摘要、Schema、提示契约和渲染；
5. 本机只校验 TASK-021 已保留 `profile-preview.json` / `profile-facts.json` 的 Schema、覆盖关系和
   既有哈希兼容性，不打印内容，不把 facts 发给推荐终选；
6. 未获得新授权时，不重读原始观看历史、不执行真实增量导入或真实画像重建。
