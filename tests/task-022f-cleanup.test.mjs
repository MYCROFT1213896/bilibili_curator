import assert from "node:assert/strict";
import { access, readFile, readdir } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const deletedRuntimeAndSemanticFiles = Object.freeze([
  "src/api/index.mjs",
  "src/production-runtime/runtime.mjs",
  "src/joint-curation/joint-curation.mjs",
  "src/profile-curator/profile-curator.mjs",
  "src/recommendation-core/recommender.mjs",
  "src/recommendation-core/taxonomy-hierarchy.mjs",
  "src/user-memory/taste-profiles.mjs",
  "src/user-memory/profile-schema.mjs",
  "src/data-collection/content-pool-builder.mjs",
  "src/data-collection/scene-aware-filter.mjs",
  "src/data-collection/strict-scene-supply.mjs",
  "tools/curator-api.mjs",
  "tools/curator-runtime-cli.mjs"
]);

const forbiddenExperimentPaths = Object.freeze([
  "src/curator-agent",
  "src/decision-provider",
  "src/deterministic-services",
  "src/profile-agent",
  "src/profile-analysis",
  "src/profile-compat",
  "src/profile-versioning",
  "src/profile-minimal/background-supply.mjs",
  "src/profile-minimal/formal-rounds.mjs",
  "src/profile-minimal/phase-c2-scenes.mjs",
  "src/profile-minimal/recommendation-summary.mjs",
  "src/profile-minimal/recommendation-validation.mjs"
]);

test("旧 Runtime、冻结语义模块和对应入口已物理删除，taxonomy 基础词表保留", async () => {
  for (const file of deletedRuntimeAndSemanticFiles) {
    await assert.rejects(access(join(projectRoot, file)), { code: "ENOENT" });
  }
  await access(join(projectRoot, "src/recommendation-core/taxonomy.mjs"));
  await access(join(projectRoot, "tests/taxonomy-schema.test.mjs"));
});

test("所有保留 MJS 的相对静态 import 都可解析，不再导入已删模块", async () => {
  const files = await collectMjsFiles(projectRoot, ["src", "tools", "scripts", "tests"]);
  for (const file of files) {
    const source = await readFile(file, "utf8");
    for (const specifier of importSpecifiers(source)) {
      if (!specifier.startsWith(".")) continue;
      const target = await resolveImport(file, specifier);
      assert(
        !deletedRuntimeAndSemanticFiles.includes(relative(projectRoot, target)),
        `${relative(projectRoot, file)} 仍导入已删模块 ${relative(projectRoot, target)}`
      );
    }
  }
});

test("Phase C-2 与 TASK-019-B 可执行实验层未迁入，minimal-profile 仅保留批准文件", async () => {
  for (const path of forbiddenExperimentPaths) {
    await assert.rejects(access(join(projectRoot, path)), { code: "ENOENT" });
  }
  assert.deepEqual(
    (await readdir(join(projectRoot, "src/profile-minimal"))).sort(),
    ["factual-summary.mjs", "index.mjs", "profile-schema.mjs", "prompt.mjs", "render.mjs"]
  );
  const packageJson = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"));
  const commands = Object.values(packageJson.scripts).join("\n");
  assert.doesNotMatch(commands, /curator-runtime-cli|curator-api|data-readiness-cli|profile-curator|joint-curation/);
});

async function collectMjsFiles(root, names) {
  const output = [];
  for (const name of names) {
    await visit(join(root, name), output);
  }
  return output;
}

async function visit(path, output) {
  let entries;
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) await visit(child, output);
    else if (entry.isFile() && entry.name.endsWith(".mjs")) output.push(child);
  }
}

function importSpecifiers(source) {
  const output = new Set();
  const staticPattern = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  const dynamicPattern = /import\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of source.matchAll(staticPattern)) output.add(match[1]);
  for (const match of source.matchAll(dynamicPattern)) output.add(match[1]);
  return [...output];
}

async function resolveImport(importer, specifier) {
  const candidate = resolve(dirname(importer), specifier);
  const possibilities = extname(candidate)
    ? [candidate]
    : [candidate, `${candidate}.mjs`, join(candidate, "index.mjs")];
  for (const path of possibilities) {
    try {
      await access(path);
      return path;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  assert.fail(`${relative(projectRoot, importer)} 存在无法解析的相对 import: ${specifier}`);
}
