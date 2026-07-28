import { resolve } from "node:path";
import process from "node:process";

export const DAILY_UPDATE_CRON = "0 15 * * *";
export const DAILY_UPDATE_TIMEZONE = "Asia/Shanghai";

export function createDailyCronEntry(projectDirectory) {
  if (typeof projectDirectory !== "string" || !projectDirectory.trim()) throw new TypeError("projectDirectory 不能为空");
  const projectPath = resolve(projectDirectory);
  return `${DAILY_UPDATE_CRON} cd ${shellQuote(projectPath)} && ${shellQuote(process.execPath)} scripts/update-content-pool.mjs >> logs/cron.log 2>&1`;
}

function shellQuote(value) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
