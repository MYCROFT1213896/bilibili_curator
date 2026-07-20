import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const ALLOWED_KEYS = new Set(["OPENAI_API_KEY", "OPENAI_MODEL", "OPENAI_BASE_URL"]);

export async function loadOpenAIEnv(rootDir, options = {}) {
  const envPath = resolve(rootDir, options.filename ?? ".env");
  let text;
  try {
    text = await readFile(envPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { loaded: false, keys: [] };
    throw error;
  }

  const keys = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || !ALLOWED_KEYS.has(match[1]) || process.env[match[1]] !== undefined) continue;
    process.env[match[1]] = parseValue(match[2]);
    keys.push(match[1]);
  }
  return { loaded: keys.length > 0, keys };
}

function parseValue(value) {
  const trimmed = String(value).trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}
