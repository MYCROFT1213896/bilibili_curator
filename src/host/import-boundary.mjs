import { readFile, stat } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import { hostError } from "./errors.mjs";

export const HOST_FROZEN_IMPORTS = Object.freeze([
  "src/recommendation-core/recommender.mjs",
  "src/recommendation-core/taxonomy-hierarchy.mjs",
  "src/user-memory/taste-profiles.mjs",
  "src/user-memory/profile-schema.mjs",
  "src/production-runtime/",
  "src/joint-curation/",
  "src/profile-curator/",
  "src/profile-agent/",
  "src/profile-compat/",
  "src/profile-versioning/"
]);

export async function analyzeHostImportGraph(options = {}) {
  const rootDirectory = resolve(options.rootDirectory ?? process.cwd());
  const entries = options.entries ?? [
    "tools/curator-host-cli.mjs",
    "src/recommendation-core/eligibility.mjs"
  ];
  const pending = entries.map((item) => resolve(rootDirectory, item));
  const visited = new Set();
  const edges = [];

  while (pending.length > 0) {
    const path = pending.pop();
    if (visited.has(path)) continue;
    visited.add(path);
    const source = await readFile(path, "utf8");
    for (const specifier of importSpecifiers(source)) {
      if (!specifier.startsWith(".")) continue;
      const target = await resolveImport(path, specifier);
      edges.push([relative(rootDirectory, path), relative(rootDirectory, target)]);
      if (!visited.has(target)) pending.push(target);
    }
  }

  const files = [...visited].map((path) => relative(rootDirectory, path)).sort();
  const violations = files.filter((file) => HOST_FROZEN_IMPORTS.some((blocked) =>
    blocked.endsWith("/") ? file.startsWith(blocked) : file === blocked
  ));
  return { entries, files, edges, violations };
}

export async function assertHostImportBoundary(options = {}) {
  const result = await analyzeHostImportGraph(options);
  if (result.violations.length > 0) {
    throw hostError("HOST_FROZEN_IMPORT_DETECTED", "新宿主传递 import 图包含冻结模块", {
      details: { violation_count: result.violations.length }
    });
  }
  return result;
}

function importSpecifiers(source) {
  const output = new Set();
  const staticPattern = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  const dynamicPattern = /import\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of source.matchAll(staticPattern)) output.add(match[1]);
  for (const match of source.matchAll(dynamicPattern)) output.add(match[1]);
  return [...output];
}

async function resolveImport(importerPath, specifier) {
  const candidate = resolve(dirname(importerPath), specifier);
  const possibilities = extname(candidate)
    ? [candidate]
    : [candidate, `${candidate}.mjs`, join(candidate, "index.mjs")];
  for (const path of possibilities) {
    try {
      const details = await stat(path);
      if (details.isFile()) return path;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  throw hostError("HOST_IMPORT_UNRESOLVED", "静态 import 图包含无法解析的相对依赖");
}
