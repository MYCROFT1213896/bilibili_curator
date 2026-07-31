export class HostError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = "HostError";
    this.code = code;
    this.details = sanitizeDetails(options.details);
    this.exitCode = options.exitCode ?? 1;
  }
}

export function hostError(code, message, options = {}) {
  return new HostError(code, message, options);
}

export function toPublicHostError(error) {
  if (error instanceof HostError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {})
    };
  }
  return {
    code: "HOST_INTERNAL_ERROR",
    message: "宿主工具发生未公开的内部错误"
  };
}

function sanitizeDetails(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const output = {};
  for (const [key, item] of Object.entries(value)) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(key)) continue;
    if (typeof item === "boolean" || Number.isFinite(item)) output[key] = item;
    else if (typeof item === "string" && item.length <= 120 && !looksLikePath(item)) output[key] = item;
  }
  return Object.keys(output).length > 0 ? output : undefined;
}

function looksLikePath(value) {
  return value.startsWith("/") || value.includes("\\") || value.includes("../") || value.includes("~/");
}
