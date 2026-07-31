export function renderMinimalProfileMarkdown(profile) {
  const lines = [
    "# B站用户画像",
    "",
    `> 生成时间：${profile.generated_at}。仅用于内容推荐，不用于身份或敏感属性推断。`,
    "",
    "## 一页结论",
    "",
    profile.summary,
    "",
    "## 数据覆盖",
    "",
    `- 来源：${profile.data_coverage.sources.join("、") || "无"}`,
    `- 时间范围：${profile.data_coverage.from ?? "未知"} 至 ${profile.data_coverage.to ?? "未知"}`,
    `- 观看记录：${profile.data_coverage.watch_count}`,
    `- 关注关系：${profile.data_coverage.follow_count}`,
    ...section("数据局限", profile.data_coverage.limitations),
    ...interestSection("稳定兴趣", profile.stable_interests),
    ...interestSection("近期兴趣", profile.recent_interests),
    ...preferenceSection(profile.content_preferences),
    ...section("创作者与系列亲和", profile.creator_and_series_affinity),
    ...section("探索方向", profile.exploration),
    ...section("回避与负向信号", profile.avoidance),
    ...section("不确定性", profile.uncertainties),
    ...section("用户明确修正", profile.manual_corrections)
  ];
  return `${lines.join("\n").trim()}\n`;
}

function interestSection(title, items) {
  return [
    "",
    `## ${title}`,
    "",
    ...(items.length > 0
      ? items.map((item) =>
        `- ${item.label}（${item.strength}，置信度 ${item.confidence}）：${item.why}`
      )
      : ["- 暂无可靠结论"])
  ];
}

function preferenceSection(value) {
  const labels = {
    duration: "时长",
    forms: "内容形式",
    narrative: "叙事",
    learning: "学习",
    contextual: "场景型"
  };
  return [
    "",
    "## 内容消费偏好",
    "",
    ...Object.entries(labels).map(([field, label]) =>
      `- ${label}：${value[field].join("；") || "暂无可靠结论"}`
    )
  ];
}

function section(title, items) {
  return [
    "",
    `## ${title}`,
    "",
    ...(items.length > 0 ? items.map((item) => `- ${item}`) : ["- 无"])
  ];
}
