import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export const DEPLOYMENT_GATE_SCHEMA_VERSION = "1.0";
export const FORMAL_WRITE_CONFIRMATION = "I_APPROVE_FORMAL_WRITES";

export function closedDeploymentGate() {
  return {
    schema_version: DEPLOYMENT_GATE_SCHEMA_VERSION,
    mode: "shadow",
    profile_formal_write_allowed: false,
    content_formal_write_allowed: false,
    evidence_readiness_id: null,
    product_approval_id: null,
    approved_at: null,
    expires_at: null,
    updated_at: null
  };
}

export async function loadDeploymentGate(path) {
  const resolved = resolve(path);
  try {
    const value = JSON.parse(await readFile(resolved, "utf8"));
    const errors = validateDeploymentGate(value);
    if (errors.length > 0) {
      const error = new Error(`部署闸门无效：${errors[0]}`);
      error.code = "DEPLOYMENT_GATE_INVALID";
      throw error;
    }
    return { gate: value, exists: true, path: resolved };
  } catch (error) {
    if (error.code === "ENOENT") return { gate: closedDeploymentGate(), exists: false, path: resolved };
    throw error;
  }
}

export async function configureDeploymentGate(path, value, options = {}) {
  if (options.confirm !== FORMAL_WRITE_CONFIRMATION) {
    const error = new Error(`更新正式写入闸门必须提供确认词 ${FORMAL_WRITE_CONFIRMATION}`);
    error.code = "FORMAL_WRITE_CONFIRMATION_REQUIRED";
    throw error;
  }
  const now = toIso(options.now ?? new Date());
  const gate = {
    schema_version: DEPLOYMENT_GATE_SCHEMA_VERSION,
    mode: value?.mode ?? "shadow",
    profile_formal_write_allowed: value?.profile_formal_write_allowed === true,
    content_formal_write_allowed: value?.content_formal_write_allowed === true,
    evidence_readiness_id: cleanIdentifier(value?.evidence_readiness_id),
    product_approval_id: cleanIdentifier(value?.product_approval_id),
    approved_at: value?.approved_at ? toIso(value.approved_at) : null,
    expires_at: value?.expires_at ? toIso(value.expires_at) : null,
    updated_at: now
  };
  const errors = validateDeploymentGate(gate, { now });
  if (errors.length > 0) {
    const error = new Error(`部署闸门无效：${errors[0]}`);
    error.code = "DEPLOYMENT_GATE_INVALID";
    throw error;
  }
  const resolved = resolve(path);
  const temporaryPath = `${resolved}.${process.pid}.tmp`;
  await mkdir(dirname(resolved), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporaryPath, `${JSON.stringify(gate, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporaryPath, resolved);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
  return { gate, path: resolved };
}

export function validateDeploymentGate(value, options = {}) {
  const errors = [];
  if (value?.schema_version !== DEPLOYMENT_GATE_SCHEMA_VERSION) errors.push("schema_version");
  if (!["shadow", "formal"].includes(value?.mode)) errors.push("mode");
  for (const field of ["profile_formal_write_allowed", "content_formal_write_allowed"]) {
    if (typeof value?.[field] !== "boolean") errors.push(field);
  }
  const anyFormal = value?.profile_formal_write_allowed === true
    || value?.content_formal_write_allowed === true
    || value?.mode === "formal";
  if (anyFormal) {
    if (!cleanIdentifier(value?.evidence_readiness_id)) errors.push("evidence_readiness_id");
    if (!cleanIdentifier(value?.product_approval_id)) errors.push("product_approval_id");
    if (!isIso(value?.approved_at)) errors.push("approved_at");
    if (!isIso(value?.expires_at)) errors.push("expires_at");
    if (isIso(value?.approved_at) && isIso(value?.expires_at)
      && Date.parse(value.expires_at) <= Date.parse(value.approved_at)) {
      errors.push("approval_window");
    }
    const now = options.now ? Date.parse(options.now) : Date.now();
    if (isIso(value?.expires_at) && Date.parse(value.expires_at) <= now) errors.push("expired");
  }
  return [...new Set(errors)];
}

export function assertFormalWriteAllowed(gate, kind, options = {}) {
  if (!["profile", "content"].includes(kind)) throw new TypeError(`未知正式写入类型：${kind}`);
  const errors = validateDeploymentGate(gate, options);
  const allowed = gate?.mode === "formal"
    && gate?.[`${kind}_formal_write_allowed`] === true
    && errors.length === 0;
  if (!allowed) {
    const error = new Error(`${kind === "profile" ? "画像" : "内容"}正式写入闸门未开启`);
    error.code = "FORMAL_WRITE_GATE_CLOSED";
    error.gate_errors = errors;
    throw error;
  }
  return true;
}

function cleanIdentifier(value) {
  const text = String(value ?? "").trim();
  return /^[0-9A-Za-z._:-]{6,160}$/.test(text) ? text : null;
}

function isIso(value) {
  return typeof value === "string"
    && !Number.isNaN(Date.parse(value))
    && new Date(value).toISOString() === value;
}

function toIso(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("时间无效");
  return date.toISOString();
}
