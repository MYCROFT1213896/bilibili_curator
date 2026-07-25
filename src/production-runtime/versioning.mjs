import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CONTENT_REVIEW_PROMPT_VERSION } from "../content-review/index.mjs";
import { JOINT_CURATION_PROMPT_VERSION } from "../joint-curation/index.mjs";
import { PROFILE_CURATOR_PROMPT_VERSION } from "../profile-curator/index.mjs";
import { SCENE_COMPILER_PROMPT_VERSION } from "../scene-compiler/index.mjs";
import { PRODUCTION_ADAPTER_VERSION } from "./adapters.mjs";

export async function inspectRuntimeCompatibility(rootDirectory, runtimeVersion) {
  const root = resolve(rootDirectory);
  const manifestPath = join(root, "config/production-runtime-version.json");
  const packagePath = join(root, "package.json");
  const errors = [];
  const warnings = [];
  let manifest;
  let packageJson;
  let installedLangGraphVersion = null;
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (error) {
    errors.push({ code: "VERSION_MANIFEST_UNAVAILABLE", detail: error.message });
  }
  try {
    packageJson = JSON.parse(await readFile(packagePath, "utf8"));
  } catch (error) {
    errors.push({ code: "PACKAGE_MANIFEST_UNAVAILABLE", detail: error.message });
  }
  try {
    installedLangGraphVersion = JSON.parse(await readFile(
      join(root, "node_modules/@langchain/langgraph/package.json"),
      "utf8"
    )).version;
  } catch (error) {
    errors.push({ code: "LANGGRAPH_INSTALLATION_UNAVAILABLE", detail: error.message });
  }
  const nodeVersion = process.versions.node;
  const nodeMajor = Number(nodeVersion.split(".")[0]);
  if (manifest && nodeMajor < Number(manifest.minimum_node_major)) {
    errors.push({
      code: "NODE_VERSION_UNSUPPORTED",
      expected: `>=${manifest.minimum_node_major}`,
      actual: nodeVersion
    });
  }
  const langGraphVersion = packageJson?.dependencies?.["@langchain/langgraph"] ?? null;
  if (manifest && langGraphVersion !== manifest.langgraph_version) {
    errors.push({
      code: "LANGGRAPH_VERSION_MISMATCH",
      expected: manifest.langgraph_version,
      actual: langGraphVersion
    });
  }
  if (manifest && installedLangGraphVersion !== manifest.langgraph_version) {
    errors.push({
      code: "LANGGRAPH_INSTALLATION_VERSION_MISMATCH",
      expected: manifest.langgraph_version,
      actual: installedLangGraphVersion
    });
  }
  if (manifest && runtimeVersion && manifest.runtime_version !== runtimeVersion) {
    errors.push({
      code: "RUNTIME_VERSION_MISMATCH",
      expected: manifest.runtime_version,
      actual: runtimeVersion
    });
  }
  if (manifest && manifest.adapter_version !== PRODUCTION_ADAPTER_VERSION) {
    errors.push({
      code: "ADAPTER_VERSION_MISMATCH",
      expected: manifest.adapter_version,
      actual: PRODUCTION_ADAPTER_VERSION
    });
  }
  if (manifest?.eligibility_policy !== "realtime-hard-v2") {
    errors.push({
      code: "ELIGIBILITY_POLICY_MISMATCH",
      expected: "realtime-hard-v2",
      actual: manifest?.eligibility_policy ?? null
    });
  }
  const actualPromptVersions = {
    scene_compiler: SCENE_COMPILER_PROMPT_VERSION,
    profile_curator: PROFILE_CURATOR_PROMPT_VERSION,
    content_analyst: CONTENT_REVIEW_PROMPT_VERSION,
    final_curator: JOINT_CURATION_PROMPT_VERSION
  };
  for (const [role, actual] of Object.entries(actualPromptVersions)) {
    if (manifest?.prompt_versions?.[role] !== actual) {
      errors.push({
        code: "PROMPT_VERSION_MISMATCH",
        role,
        expected: manifest?.prompt_versions?.[role] ?? null,
        actual
      });
    }
  }
  if (manifest && nodeVersion !== manifest.tested_node_version) {
    warnings.push({
      code: "NODE_VERSION_NOT_EXACTLY_TESTED",
      tested: manifest.tested_node_version,
      actual: nodeVersion
    });
  }
  return {
    passed: errors.length === 0,
    manifest_path: manifestPath,
    manifest: manifest ?? null,
    actual: {
      node_version: nodeVersion,
      langgraph_declared_version: langGraphVersion,
      langgraph_installed_version: installedLangGraphVersion,
      runtime_version: runtimeVersion,
      adapter_version: PRODUCTION_ADAPTER_VERSION
    },
    errors,
    warnings
  };
}

export async function assertRuntimeCompatibility(rootDirectory, runtimeVersion) {
  const result = await inspectRuntimeCompatibility(rootDirectory, runtimeVersion);
  if (!result.passed) {
    const error = new Error(`生产运行版本不兼容：${result.errors[0].code}`);
    error.code = result.errors[0].code;
    error.compatibility = result;
    throw error;
  }
  return result;
}
