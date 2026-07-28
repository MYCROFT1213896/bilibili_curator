#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeStrictSceneSupply } from "../src/data-collection/strict-scene-supply.mjs";

const rootDir = resolve(fileURLToPath(new URL("..", import.meta.url)));

try {
  const poolPath = resolve(rootDir, process.argv[2] ?? "data/content-pool.json");
  const [pool, sceneCards, userProfiles] = await Promise.all([
    readJson(poolPath),
    readJson(resolve(rootDir, "data/scene-cards.json")),
    readJson(resolve(rootDir, "data/user-profiles.json"))
  ]);
  process.stdout.write(`${JSON.stringify(analyzeStrictSceneSupply({
    videos: pool.items ?? [],
    sceneCards,
    userProfiles
  }), null, 2)}\n`);
} catch (error) {
  process.stderr.write(`严格场景供给诊断失败：${String(error?.message ?? error).slice(0, 500)}\n`);
  process.exitCode = 1;
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}
