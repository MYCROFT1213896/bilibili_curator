#!/usr/bin/env node
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deleteProfileData, readProfiles, updateProfile } from "../src/user-memory/profile-store.mjs";
import { addProfileAvoidance, editProfileWeight, renderProfile } from "../src/user-memory/profile-visualizer.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const rootDir = resolve(dirname(scriptPath), "..");

async function main() {
  const args = parseProfileManagerArgs(process.argv.slice(2));
  if (args.help) return printHelp();
  const profilePath = resolve(rootDir, args.file ?? "data/user-profiles.json");
  const profiles = await readProfiles(profilePath);
  const profile = selectProfile(profiles, args.profile);
  if (args.command === "show") {
    console.log(renderProfile(profile));
    return;
  }
  if (args.command === "set") {
    await updateProfile(profilePath, profile.profile_id, (current) => editProfileWeight(current, args));
    console.log(`已更新 ${args.group}.${args.key} 的手动权重为 ${args.weight}，下次推荐立即生效。`);
    return;
  }
  if (args.command === "avoid") {
    await updateProfile(profilePath, profile.profile_id, (current) => addProfileAvoidance(current, args));
    console.log(`已将 ${args.key} 加入 ${args.group} 回避项，下次推荐立即生效。`);
    return;
  }
  if (args.command === "delete") {
    if (!args.confirmDelete) throw new Error("删除画像和反馈记录需要添加 --confirm-delete");
    const feedbackPath = resolve(rootDir, `data/.feedback-state.${profile.profile_id}.json`);
    const result = await deleteProfileData({
      profilePath, profileId: profile.profile_id, feedbackPath,
      historyDir: resolve(rootDir, "data/user-profiles-history")
    });
    console.log(`已删除画像、对应反馈和历史快照中的个人记录；剩余画像 ${result.remainingProfiles} 个。`);
  }
}

export function parseProfileManagerArgs(argv) {
  const args = { command: "show", profile: null, file: null, group: null, key: null, weight: null, confirmDelete: false, help: false };
  const items = [...argv];
  if (items[0] && !items[0].startsWith("--")) args.command = items.shift();
  if (!["show", "set", "avoid", "delete"].includes(args.command)) throw new Error(`不支持的操作：${args.command}`);
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item === "--help" || item === "-h") args.help = true;
    else if (item === "--confirm-delete") args.confirmDelete = true;
    else if (["--profile", "--file", "--group", "--key", "--weight"].includes(item)) {
      const value = items[++index];
      if (!value || value.startsWith("--")) throw new Error(`${item} 缺少值`);
      args[{ "--profile": "profile", "--file": "file", "--group": "group", "--key": "key", "--weight": "weight" }[item]] = value;
    } else throw new Error(`不支持的参数：${item}`);
  }
  if (["set", "avoid"].includes(args.command) && (!args.group || !args.key)) throw new Error(`${args.command} 需要 --group 和 --key`);
  if (args.command === "set") {
    args.weight = Number(args.weight);
    if (!Number.isFinite(args.weight) || args.weight < 0 || args.weight > 1) throw new Error("set 需要 0 到 1 的 --weight");
  }
  return args;
}

function selectProfile(profiles, requested) {
  const profile = requested
    ? profiles.find((item) => item?.profile_id === requested)
    : profiles.find((item) => item?.profile_id === "profile_real_user") ?? profiles[0];
  if (!profile) throw new Error(requested ? `找不到用户画像：${requested}` : "当前没有可用画像");
  return profile;
}

function printHelp() {
  console.log(`用户画像管理

用法：
  npm run show-profile -- [--profile <ID>]
  npm run profile -- set --profile <ID> --group topics --key 科技 --weight 0.8
  npm run profile -- avoid --profile <ID> --group topics --key 搞笑
  npm run profile -- delete --profile <ID> --confirm-delete

分组：topics / content_types / creator_styles`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(scriptPath)) {
  main().catch((error) => {
    console.error(`错误：${error.message}`);
    process.exitCode = 1;
  });
}
