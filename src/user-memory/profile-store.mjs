import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { maxInterestChange, migrateProfileToV3 } from "./profile-schema.mjs";
import { TOPIC_PARENT_MAP } from "../recommendation-core/taxonomy-hierarchy.mjs";

export async function readProfiles(path) {
  const value = JSON.parse(await readFile(path, "utf8"));
  if (!Array.isArray(value)) throw new TypeError(`${basename(path)} 必须是画像数组`);
  return value;
}

export async function writeProfiles(path, profiles) {
  if (!Array.isArray(profiles)) throw new TypeError("用户画像必须是数组");
  await atomicWriteJson(path, profiles);
}

export async function writePrivateJson(path, value) {
  await atomicWriteJson(path, value);
}

export async function upsertProfile(path, value, options = {}) {
  const profiles = options.profiles ?? await readProfiles(path);
  const profile = migrateProfileToV3(value, options);
  const index = profiles.findIndex((item) => item?.profile_id === profile.profile_id);
  if (index >= 0 && options.guardLargeChanges !== false) {
    const change = maxInterestChange(migrateProfileToV3(profiles[index], options), profile);
    if (change.maximum > (options.maximumChange ?? 0.5) && !options.force) {
      const error = new Error(`画像变化过大：${change.field} 变化 ${change.maximum}，已保留旧画像`);
      error.code = "profile_cliff_detected";
      error.change = change;
      throw error;
    }
  }
  const next = structuredClone(profiles);
  if (index >= 0) next[index] = profile;
  else next.push(profile);
  await writeProfiles(path, next);
  return { profiles: next, profile, replaced: index >= 0 };
}

export async function updateProfile(path, profileId, updater, options = {}) {
  const profiles = await readProfiles(path);
  const index = profiles.findIndex((item) => item?.profile_id === profileId);
  if (index < 0) throw new Error(`找不到用户画像：${profileId}`);
  const current = migrateProfileToV3(profiles[index], options);
  const updated = await updater(structuredClone(current));
  const profile = migrateProfileToV3(updated, options);
  const next = structuredClone(profiles);
  next[index] = profile;
  await writeProfiles(path, next);
  return { profiles: next, profile };
}

export async function snapshotProfiles(profiles, options = {}) {
  if (!Array.isArray(profiles)) throw new TypeError("快照内容必须是画像数组");
  const historyDir = resolve(options.historyDir ?? "data/user-profiles-history");
  const week = isoWeek(options.now ?? new Date());
  const snapshotPath = resolve(historyDir, `${week}.json`);
  await mkdir(historyDir, { recursive: true });
  await atomicWriteJson(snapshotPath, profiles);
  return snapshotPath;
}

export function buildProfileChangeReport(before, after, options = {}) {
  const previous = new Map((before ?? []).map((profile) => [profile.profile_id, migrateProfileToV3(profile, options)]));
  const changes = [];
  for (const rawProfile of after ?? []) {
    const profile = migrateProfileToV3(rawProfile, options);
    const old = previous.get(profile.profile_id);
    const fields = [];
    for (const group of ["topics", "content_types", "creator_styles"]) {
      const keys = new Set([
        ...Object.keys(old?.interest_weights?.[group] ?? {}),
        ...Object.keys(profile.interest_weights[group])
      ]);
      for (const key of keys) {
        const from = old?.interest_weights?.[group]?.[key] ?? 0;
        const to = profile.interest_weights[group][key] ?? 0;
        const delta = round(to - from);
        if (Math.abs(delta) >= 0.01) fields.push({ field: `${group}.${key}`, from, to, delta });
      }
    }
    const previousTastes = new Map((old?.taste_profiles ?? []).map((item) => [item.taste_id, item]));
    const currentTastes = new Map((profile.taste_profiles ?? []).map((item) => [item.taste_id, item]));
    const tasteProfiles = [...new Set([...previousTastes.keys(), ...currentTastes.keys()])]
      .map((tasteId) => {
        const previousTaste = previousTastes.get(tasteId);
        const currentTaste = currentTastes.get(tasteId);
        const from = previousTaste?.weight ?? 0;
        const to = currentTaste?.weight ?? 0;
        return {
          taste_id: tasteId,
          label: currentTaste?.label ?? previousTaste?.label ?? tasteId,
          from,
          to,
          delta: round(to - from)
        };
      })
      .filter((item) => Math.abs(item.delta) >= 0.01)
      .sort((left, right) => Math.abs(right.delta) - Math.abs(left.delta));
    changes.push({
      profile_id: profile.profile_id,
      fields: fields.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta)),
      taste_profiles: tasteProfiles,
      hierarchy_coverage: hierarchyCoverage(profile.interest_weights.topics)
    });
  }
  return { generated_at: toIso(options.now ?? new Date()), profiles: changes };
}

export async function writeProfileChangeReport(report, options = {}) {
  const historyDir = resolve(options.historyDir ?? "data/user-profiles-history");
  const path = resolve(historyDir, `${isoWeek(options.now ?? new Date())}-changes.json`);
  await mkdir(historyDir, { recursive: true });
  await atomicWriteJson(path, report);
  return path;
}

export async function deleteProfileData(options) {
  const profilePath = resolve(options.profilePath);
  const profileId = String(options.profileId ?? "").trim();
  if (!profileId) throw new TypeError("删除画像必须提供 profileId");
  const profiles = await readProfiles(profilePath);
  const next = profiles.filter((profile) => profile?.profile_id !== profileId);
  if (next.length === profiles.length) throw new Error(`找不到用户画像：${profileId}`);
  await writeProfiles(profilePath, next);

  const removed = [profilePath];
  if (options.feedbackPath) {
    await unlink(resolve(options.feedbackPath)).then(() => removed.push(resolve(options.feedbackPath))).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  if (options.historyDir) await purgeHistory(resolve(options.historyDir), profileId, removed);
  return { removed, remainingProfiles: next.length };
}

async function purgeHistory(historyDir, profileId, removed) {
  let entries;
  try {
    entries = await readdir(historyDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const path = resolve(historyDir, entry.name);
    let profiles;
    try {
      profiles = JSON.parse(await readFile(path, "utf8"));
    } catch {
      continue;
    }
    if (entry.name.endsWith("-changes.json") && Array.isArray(profiles?.profiles)) {
      const nextReport = { ...profiles, profiles: profiles.profiles.filter((profile) => profile?.profile_id !== profileId) };
      if (nextReport.profiles.length !== profiles.profiles.length) {
        if (nextReport.profiles.length === 0) await unlink(path);
        else await atomicWriteJson(path, nextReport);
        removed.push(path);
      }
      continue;
    }
    if (!Array.isArray(profiles)) continue;
    const next = profiles.filter((profile) => profile?.profile_id !== profileId);
    if (next.length === profiles.length) continue;
    if (next.length === 0) await unlink(path);
    else await atomicWriteJson(path, next);
    removed.push(path);
  }
}

async function atomicWriteJson(path, value) {
  const temporaryPath = `${path}.${process.pid}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporaryPath, path);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

function isoWeek(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("快照时间无效");
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((utc - yearStart) / 86_400_000) + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

function toIso(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间无效");
  return date.toISOString();
}

function round(value) {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function hierarchyCoverage(topicWeights = {}) {
  const activeTags = Object.entries(topicWeights)
    .filter(([, weight]) => Number(weight) > 0)
    .map(([tag]) => tag);
  const children = activeTags.filter((tag) => TOPIC_PARENT_MAP[tag]);
  const parentGroups = new Set([
    ...children.map((tag) => TOPIC_PARENT_MAP[tag]),
    ...activeTags.filter((tag) => Object.values(TOPIC_PARENT_MAP).includes(tag))
  ]);
  const topLevel = activeTags.filter((tag) => !TOPIC_PARENT_MAP[tag]);
  return {
    levels: activeTags.length === 0 ? 0 : (children.length > 0 ? 2 : 1),
    level_1_parent_groups: parentGroups.size,
    level_1_top_level_tags: topLevel.length,
    level_2_child_tags: children.length,
    total_topic_tags: activeTags.length
  };
}
