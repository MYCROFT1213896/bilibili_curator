import { minimalProfileJsonSchema } from "./profile-schema.mjs";

export function buildMinimalProfilePrompt(facts, options = {}) {
  const currentProfile = options.currentProfile ?? null;
  const instructions = [
    "你正在为个人 B站内容策展生成用户画像。",
    "只根据 FACTS 中的授权事实做内容兴趣和消费方式判断。",
    "把点击次数与有效观看投入分开；关注关系是长期线索，但不等于喜欢全部内容。",
    "区分稳定兴趣、近期兴趣、主动偏好、场景型兴趣和不确定性。",
    "manual_corrections 必须逐字复制 FACTS.manual_corrections，不得删除、改写或反驳。",
    "不推断年龄、性别、职业、教育、收入、居住地、健康、宗教或政治立场。",
    "不要输出权重总和、推荐打分公式、卡片配比、增量 patch、action 或 evidence ID。",
    "最终只能输出一个符合 OUTPUT_SCHEMA 的 JSON 对象；不要 Markdown、代码围栏或解释。"
  ];
  return [
    ...instructions,
    "",
    "CURRENT_PROFILE:",
    JSON.stringify(currentProfile),
    "",
    "FACTS:",
    JSON.stringify(facts),
    "",
    "OUTPUT_SCHEMA:",
    JSON.stringify(minimalProfileJsonSchema())
  ].join("\n");
}
