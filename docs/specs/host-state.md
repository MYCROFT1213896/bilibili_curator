# 宿主私有状态目标规格

> **状态：022-A～E 已实现。** VERSION、权限、校验和、原子写、previous、锁、settings、
> feedback、behavior、profiles、临时 selections、preset scenes、content、实时候选快照与
> queue generation/claim、daily maintenance 状态均已落地。

## 根目录

```text
.runtime/production/host/
  VERSION
  behavior/active.json
  profiles/active.json
  profiles/versions/
  scenes/presets/active/
  scenes/presets/versions/
  content/active.json
  content/staging/
  content/versions/
  selections/<request-id>/
  queues/active.json
  queues/staging/
  queues/generations/
  queues/claims/
  queues/tombstones/
  feedback/
  settings/active.json
  settings/versions/
  jobs/daily/
  locks/
```

根目录及子目录为 `0700`，业务文件为 `0600`，全部由 Git 忽略。

## 通用包络

每个可发布状态至少绑定：`schema_version`、不含身份信息的对象 ID、业务版本、`created_at`、来源版本、
内容 SHA-256 和幂等键。active 指针只能指向已完整校验并落盘的不可变版本。

写入流程：获取运行锁 → 校验 `VERSION` 和 `base_version` → 写同目录临时文件 → fsync/校验 →
原子替换 → 更新 active 指针 → 保留 previous。中途失败继续使用原 active。

## VERSION

`VERSION` 表示私有状态格式的 breaking 版本。工具必须声明兼容范围；缺失、损坏或不兼容时拒绝
读写并返回稳定错误。不得边读边猜测升级，也不得跨工作树无声共享不兼容状态。

## 显式设置账本

`settings/active.json` 只保存用户主动维护的结构化硬设置，首版包括全局屏蔽创作者。每次更新生成
`settings/versions/` 中的不可变版本并要求 `base_version`。

- `settings inspect` 返回去标识化计数和版本；
- `settings update` 只接受明确动作，不解析自然语言画像来猜测条目；
- `settings delete-preview` 给出精确范围，`settings delete` 要求确认；
- recommend/queue 在本地读取 active 设置并构造 `HardEligibilityContext`；
- 设置明细不进入 Hermes 推荐载荷或普通日志。

## 反馈、选择与队列

- feedback 当前记录幂等的 `shown/played/dislike/skip/later/not_fit_scene`，展示与接受分离；
- selections 保存短期 Scene Card、候选视图哈希、版本和时效，到期后清理；
- queues 保存不可变 generation、active pointer、claim journal 和 tombstone；预生成不写 `shown`；
- claim 成功投递时才写反馈，并绑定 generation 与候选 ID。

## 数据删除与恢复

删除按业务域先预览再确认，不使用宽泛递归目录删除代替产品动作。损坏时从 previous 恢复并记录
去标识化审计；无法安全恢复则拒绝服务，不创建空状态覆盖证据。
