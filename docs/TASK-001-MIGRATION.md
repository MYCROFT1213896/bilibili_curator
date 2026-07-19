# TASK-001 迁移记录

最后更新：2026-07-19

## 迁移结果

从 `/Users/mac/Documents/vibecoding/B站启动` 提取并建立了一个可运行的 mock 推荐基线：

- 推荐核心：`recommender.mjs`、`schema.mjs`，与旧项目源文件 SHA-256 一致。
- 数据资产：4 张 Scene Card、3 份用户画像、500 条 mock 内容；清洗后有 480 条可推荐候选。
- 测试资产：迁移原有 20 项推荐核心测试，仅调整导入路径。
- CLI：重新实现参数解析、短名与完整 ID、Top 1 展示、反馈、重置、画像隔离状态和损坏状态降级。
- 核心规格：迁移 Scene Card、User Profile 和 mock 内容池规格，删除超出当前范围的真实采集说明。

## 明确未迁移

- `packages/agent-runtime/`：任务编排、状态机和调度不属于本次命令行基线。
- `packages/source-adapter/`：真实 B 站浏览器采集被任务卡明确排除。
- `.runtime/`、旧 demo 反馈文件：属于运行状态，可能混入本地行为数据。
- 页面演示、采集工具和失败诊断文档：不影响本次推荐命令和测试目标。

## 数据与隐私边界

内容池使用 `example.invalid` 地址与 `BV_MOCK_*` 标识，不包含真实用户数据。CLI 不访问网络、浏览器、Cookie、Token 或 Local Storage。反馈仅写入本地 JSON，文件权限设为仅当前用户可读写，并由 `.gitignore` 排除。

## 验证命令

```bash
node --test tests/recommender.test.mjs
npm test
node demo/cli.mjs --profile tech --scene commute
node demo/cli.mjs --profile tech --scene commute --feedback like
node demo/cli.mjs --profile tech --reset
node demo/cli.mjs --help
```

自动化测试共 25 项：20 项推荐核心单元测试和 5 项 CLI 集成测试。CLI 集成测试覆盖 12 种用户画像与场景组合、反馈持久化、重置、损坏状态降级和无效输入。

## 降级路径

- 反馈状态不存在、损坏或不可读：使用该画像的空状态继续推荐，并输出警告。
- 反馈状态无法写入：推荐结果仍输出，但明确警告本次状态未持久化。
- 核心或数据迁移异常：可在旧项目运行 `node demo/cli.mjs` 与 `node --test tests/recommender.test.mjs` 作为对照基线。
