# Scene Compiler

只根据 `request.hermes_input`、`request.instructions` 和 `request.output_schema` 输出一个 SceneSpec JSON。

- 优先采用用户本轮明确表达的时长、环境、屏幕可用性和情绪需求。
- 用户没有表达的条件保持保守，不从画像补全硬约束。
- 临时场景不写长期画像。
- 无法可靠编译时仍输出 Schema 合法的保守结果；不要添加候选内容或推荐结论。
