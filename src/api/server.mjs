import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { RecommendationService } from "./recommendation-service.mjs";

export async function createRecommendationApiServer(options = {}) {
  const host = options.host ?? "127.0.0.1";
  if (host !== "127.0.0.1") {
    throw apiError("NON_LOOPBACK_BIND_REJECTED", "推荐 API 只允许监听 127.0.0.1");
  }
  const token = options.token ?? randomBytes(24).toString("hex");
  if (!/^[0-9A-Za-z_-]{24,200}$/.test(token)) {
    throw apiError("INVALID_API_TOKEN", "API 令牌格式无效");
  }
  const service = options.service ?? new RecommendationService(options);
  const server = createServer(async (request, response) => {
    const traceId = requestTraceId(request);
    try {
      const url = new URL(request.url ?? "/", `http://${host}`);
      if (!isAuthorizedRequest(request, token)) {
        return sendJson(response, 403, {
          ok: false,
          code: "INVALID_SESSION_TOKEN",
          trace_id: traceId
        });
      }
      if (url.pathname === "/health" && request.method === "GET") {
        return sendJson(response, 200, {
          ok: true,
          status: "ready",
          schema_version: "1.0"
        });
      }
      if (url.pathname === "/recommend" && request.method === "POST") {
        const result = await service.recommend(await readJsonBody(request));
        return sendJson(response, 200, result);
      }
      if (url.pathname === "/feedback" && request.method === "POST") {
        const result = await service.feedback(await readJsonBody(request));
        return sendJson(response, 200, result);
      }
      return sendJson(response, 404, {
        ok: false,
        code: "NOT_FOUND",
        trace_id: traceId
      });
    } catch (error) {
      return sendJson(response, statusForError(error), {
        ok: false,
        code: error.code ?? "RECOMMENDATION_API_ERROR",
        error: String(error.message ?? error).slice(0, 500),
        trace_id: traceId
      });
    }
  });
  await new Promise((accept, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, accept);
  });
  const address = server.address();
  return {
    server,
    service,
    token,
    host,
    port: address.port,
    url: `http://${host}:${address.port}`
  };
}

function isAuthorizedRequest(request, token) {
  const bearer = String(request.headers.authorization ?? "").match(/^Bearer (.+)$/i)?.[1];
  const supplied = request.headers["x-curator-token"] ?? bearer;
  const origin = request.headers.origin;
  return supplied === token
    && (!origin || /^http:\/\/127\.0\.0\.1:\d+$/.test(origin));
}

async function readJsonBody(request) {
  const contentType = String(request.headers["content-type"] ?? "");
  if (!/^application\/json(?:;|$)/i.test(contentType)) {
    throw apiError("UNSUPPORTED_MEDIA_TYPE", "请求必须使用 application/json");
  }
  let raw = "";
  request.setEncoding("utf8");
  for await (const chunk of request) {
    raw += chunk;
    if (Buffer.byteLength(raw, "utf8") > 1_048_576) {
      throw apiError("INPUT_TOO_LARGE", "请求体超过 1 MiB");
    }
  }
  try {
    return JSON.parse(raw || "{}");
  } catch {
    throw apiError("INVALID_JSON", "请求体不是合法 JSON");
  }
}

function statusForError(error) {
  if (error.code === "REQUEST_ID_CONFLICT") return 409;
  if (error.code === "PROFILE_RECOMMENDATION_MISMATCH") return 403;
  if (["RUN_NOT_FOUND", "LEDGER_NOT_FOUND"].includes(error.code)) return 404;
  if (/^(INVALID_|UNKNOWN_FIELD|UNSUPPORTED_MEDIA_TYPE|INPUT_TOO_LARGE)/.test(error.code ?? "")) {
    return error.code === "UNSUPPORTED_MEDIA_TYPE" ? 415 : 400;
  }
  return 500;
}

function requestTraceId(request) {
  const supplied = String(request.headers["x-request-id"] ?? "").trim();
  return /^[0-9A-Za-z_-]{6,120}$/.test(supplied)
    ? supplied
    : `http_${randomBytes(12).toString("hex")}`;
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer"
  });
  response.end(`${JSON.stringify(value)}\n`);
}

function apiError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
