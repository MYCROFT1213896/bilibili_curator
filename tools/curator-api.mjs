#!/usr/bin/env node

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRecommendationApiServer } from "../src/api/index.mjs";

const rootDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");

try {
  const api = await createRecommendationApiServer({
    rootDirectory,
    dataDirectory: process.env.BILIBILI_CURATOR_DATA_DIR,
    stateDirectory: process.env.BILIBILI_CURATOR_RUNTIME_DIR,
    profilePath: process.env.BILIBILI_CURATOR_PROFILE_PATH,
    scenePath: process.env.BILIBILI_CURATOR_SCENE_PATH,
    poolPath: process.env.BILIBILI_CURATOR_POOL_PATH,
    gatePath: process.env.BILIBILI_CURATOR_GATE_PATH,
    port: optionalPort(process.env.BILIBILI_CURATOR_API_PORT)
  });
  process.stdout.write(`${JSON.stringify({
    ok: true,
    status: "listening",
    url: api.url,
    token: api.token
  })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({
    ok: false,
    code: error.code ?? "RECOMMENDATION_API_ERROR",
    error: String(error.message ?? error).slice(0, 500)
  })}\n`);
  process.exitCode = 1;
}

function optionalPort(value) {
  if (value === undefined || value === "") return 3210;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TypeError("BILIBILI_CURATOR_API_PORT 必须是 1 到 65535 的整数");
  }
  return port;
}
