import { addAvoidance, migrateProfileToV3, setManualWeight, WEIGHT_GROUPS } from "./profile-schema.mjs";

export function renderProfile(value) {
  const profile = migrateProfileToV3(value);
  const lines = [
    `用户画像：${profile.name}（${profile.profile_id}）`,
    profile.description,
    `最近更新：${profile.profile_metadata.last_generated_at ?? "未知"}`,
    `数据来源：${profile.profile_metadata.data_sources.join("、") || "未记录"}；观看历史 ${profile.profile_metadata.watch_history_count} 条`,
    ""
  ];
  for (const group of WEIGHT_GROUPS) {
    lines.push(groupTitle(group));
    const keys = new Set([
      ...Object.keys(profile.long_term_weights[group]),
      ...Object.keys(profile.short_term_weights[group]),
      ...Object.keys(profile.feedback_adjustments[group]),
      ...Object.keys(profile.manual_overrides[group])
    ]);
    const rows = [...keys].map((key) => ({
      key,
      long: profile.long_term_weights[group][key],
      short: profile.short_term_weights[group][key],
      feedback: profile.feedback_adjustments[group][key],
      manual: profile.manual_overrides[group][key],
      effective: profile.interest_weights[group][key]
    })).sort((a, b) => (b.effective ?? 0) - (a.effective ?? 0)).slice(0, 20);
    lines.push(formatTable(rows));
    lines.push("");
  }
  lines.push(`时长偏好：${profile.consumption_preferences?.duration_minutes?.min ?? "?"}–${profile.consumption_preferences?.duration_minutes?.max ?? "?"} 分钟`);
  lines.push(`回避项：${formatAvoidance(profile.avoidance)}`);
  lines.push(`手动修改记录：${profile.profile_metadata.edit_history.length} 条`);
  return lines.join("\n");
}

export function editProfileWeight(profile, { group, key, weight, now }) {
  return setManualWeight(profile, group, key, weight, { now });
}

export function addProfileAvoidance(profile, { group, key, now }) {
  return addAvoidance(profile, group, key, { now });
}

function formatTable(rows) {
  if (rows.length === 0) return "  暂无数据";
  const widths = { key: Math.max(4, ...rows.map((row) => displayWidth(row.key))), value: 6 };
  const header = `  ${pad("标签", widths.key)}  长期    短期    反馈    手动    生效`;
  const divider = `  ${"-".repeat(widths.key)}  ------  ------  ------  ------  ------`;
  return [header, divider, ...rows.map((row) => `  ${pad(row.key, widths.key)}  ${cell(row.long)}  ${cell(row.short)}  ${cell(row.feedback, true)}  ${cell(row.manual)}  ${cell(row.effective)}`)].join("\n");
}

function cell(value, signed = false) {
  if (value === undefined) return "     -";
  const number = Number(value);
  const text = signed && number > 0 ? `+${number.toFixed(2)}` : number.toFixed(2);
  return text.padStart(6);
}

function pad(value, width) {
  return `${value}${" ".repeat(Math.max(0, width - displayWidth(value)))}`;
}

function displayWidth(value) {
  return [...String(value)].reduce((sum, character) => sum + (/^[\x00-\xff]$/.test(character) ? 1 : 2), 0);
}

function groupTitle(group) {
  return { topics: "主题偏好", content_types: "内容类型偏好", creator_styles: "创作者风格偏好" }[group];
}

function formatAvoidance(avoidance = {}) {
  const values = [
    ...(avoidance.topics ?? []), ...(avoidance.content_types ?? []),
    ...(avoidance.creator_styles ?? []), ...(avoidance.blocked_creators ?? [])
  ];
  return values.length ? values.join("、") : "无";
}
