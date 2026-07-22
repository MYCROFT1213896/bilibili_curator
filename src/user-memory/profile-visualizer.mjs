import { addAvoidance, migrateProfileToV3, setManualWeight, WEIGHT_GROUPS } from "./profile-schema.mjs";
import { groupWeightsByHierarchy } from "../recommendation-core/taxonomy-hierarchy.mjs";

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
  // 层级树状视图（仅主题维度，其他维度扁平）
  const topicsEffective = profile.interest_weights?.topics ?? {};
  if (Object.keys(topicsEffective).length > 0) {
    lines.push("主题层级视图");
    lines.push(renderTopicsHierarchy(topicsEffective));
    lines.push("");
  }
  // 交叉口味视图
  const tasteProfiles = Array.isArray(profile.taste_profiles) ? profile.taste_profiles : [];
  if (tasteProfiles.length > 0) {
    lines.push("交叉口味画像");
    lines.push(renderTasteProfiles(tasteProfiles));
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

function renderTopicsHierarchy(topicsWeights) {
  const { groups, orphans } = groupWeightsByHierarchy(topicsWeights);
  const lines = [];
  for (const { parent, parentWeight, children } of groups) {
    const parentCell = parentWeight !== null ? weightBar(parentWeight) : "     -";
    lines.push(`  ${pad(parent, 8)}  ${parentCell}`);
    for (const { tag, weight } of children) {
      lines.push(`    └─ ${pad(tag, 8)}  ${weightBar(weight)}`);
    }
  }
  for (const { tag, weight } of orphans) {
    lines.push(`  ${pad(tag, 8)}  ${weightBar(weight)}`);
  }
  return lines.length ? lines.join("\n") : "  暂无数据";
}

function renderTasteProfiles(tasteProfiles) {
  const lines = [];
  const barWidth = 20;
  for (const taste of tasteProfiles) {
    const filled = Math.round(taste.weight * barWidth);
    const bar = "█".repeat(filled) + "░".repeat(barWidth - filled);
    lines.push(`  ${pad(taste.label, 8)}  [${bar}]  ${(taste.weight * 100).toFixed(0)}%`);
  }
  return lines.join("\n");
}

function weightBar(weight) {
  if (weight === undefined || weight === null) return "     -";
  return weight.toFixed(2).padStart(6);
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
