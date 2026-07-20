const DEFAULT_MODEL = "gpt-5.6-terra";
const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504]);

export class LlmClientError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "LlmClientError";
    this.details = details;
  }
}

export class OpenAIResponsesClient {
  constructor(options = {}) {
    this.apiKey = options.apiKey ?? process.env.OPENAI_API_KEY ?? "";
    this.baseUrl = String(options.baseUrl ?? process.env.OPENAI_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/$/, "");
    this.protocol = options.protocol ?? process.env.OPENAI_API_PROTOCOL ?? detectProtocol(this.baseUrl);
    this.model = options.model ?? process.env.OPENAI_MODEL ?? (this.protocol === "chat-completions" ? "deepseek-chat" : DEFAULT_MODEL);
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxRetries = options.maxRetries ?? 2;
    this.sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    if (typeof this.fetchFn !== "function") throw new TypeError("fetchFn 必须是函数");
  }

  isConfigured() {
    return typeof this.apiKey === "string" && this.apiKey.length > 0;
  }

  async generateStructured({ instructions, input, schema, name, maxOutputTokens = 3000 }) {
    if (!this.isConfigured()) throw new LlmClientError("缺少 OPENAI_API_KEY", { code: "missing_api_key" });
    if (!schema || typeof schema !== "object") throw new TypeError("schema 必须是对象");
    const body = {
      model: this.model,
      instructions: String(instructions ?? ""),
      input: typeof input === "string" ? input : JSON.stringify(input),
      max_output_tokens: maxOutputTokens,
      reasoning: { effort: "none" },
      text: {
        format: {
          type: "json_schema",
          name: sanitizeSchemaName(name ?? "structured_response"),
          strict: true,
          schema
        }
      },
      store: false
    };

    let lastError;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        return await this.#request(body);
      } catch (error) {
        lastError = error;
        if (!isRetryable(error) || attempt >= this.maxRetries) break;
        await this.sleep(Math.min(4000, 250 * (2 ** attempt)));
      }
    }
    throw lastError;
  }

  async #request(body) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    let response;
    try {
      const request = this.protocol === "chat-completions"
        ? buildChatCompletionsRequest(this.baseUrl, body)
        : { url: `${this.baseUrl}/responses`, body };
      response = await this.fetchFn(request.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(request.body),
        signal: controller.signal
      });
    } catch (error) {
      const code = error?.name === "AbortError" ? "timeout" : "network_error";
      throw new LlmClientError(code === "timeout" ? "LLM 请求超时" : "LLM 网络请求失败", { code, cause: safeMessage(error) });
    } finally {
      clearTimeout(timeout);
    }

    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw new LlmClientError(`LLM API 返回 HTTP ${response.status}`, {
        code: "http_error",
        status: response.status,
        type: payload?.error?.type ?? null
      });
    }
    if (payload?.error) throw new LlmClientError("LLM API 返回错误", { code: "api_error", type: payload.error.type ?? null });

    const outputText = this.protocol === "chat-completions" ? extractChatCompletionText(payload) : extractOutputText(payload);
    if (!outputText) throw new LlmClientError("LLM 响应缺少结构化文本", { code: "missing_output" });
    let data;
    try {
      data = JSON.parse(outputText);
    } catch (error) {
      throw new LlmClientError("LLM 结构化输出不是有效 JSON", { code: "invalid_json", cause: safeMessage(error) });
    }
    return {
      data,
      model: payload.model ?? this.model,
      responseId: payload.id ?? null,
      usage: normalizeUsage(payload.usage)
    };
  }
}

function detectProtocol(baseUrl) {
  return /(^|\.)deepseek\.com$/i.test(new URL(baseUrl).hostname) ? "chat-completions" : "responses";
}

function buildChatCompletionsRequest(baseUrl, body) {
  return {
    url: `${baseUrl}/chat/completions`,
    body: {
      model: body.model,
      messages: [
        { role: "system", content: `${body.instructions}\n\n必须严格按照以下 JSON Schema 输出，不要输出 Markdown 或额外文字：\n${JSON.stringify(body.text.format.schema)}` },
        { role: "user", content: body.input }
      ],
      max_tokens: body.max_output_tokens,
      thinking: { type: "disabled" },
      temperature: 0,
      response_format: { type: "json_object" }
    }
  };
}

function extractChatCompletionText(payload) {
  const content = payload?.choices?.[0]?.message?.content;
  return typeof content === "string" ? content : null;
}

export function estimateOpenAICost(usage = {}, model = DEFAULT_MODEL, pricing = {}) {
  const rates = resolvePricing(model, pricing);
  const inputTokens = nonNegative(usage.input_tokens);
  const cachedTokens = Math.min(inputTokens, nonNegative(usage.cached_input_tokens));
  const uncachedTokens = inputTokens - cachedTokens;
  const outputTokens = nonNegative(usage.output_tokens);
  return roundUsd((
    uncachedTokens * rates.input
    + cachedTokens * rates.cachedInput
    + outputTokens * rates.output
  ) / 1_000_000);
}

function resolvePricing(model, overrides) {
  if (Number.isFinite(overrides.input) && Number.isFinite(overrides.output)) {
    return { input: overrides.input, cachedInput: overrides.cachedInput ?? overrides.input, output: overrides.output };
  }
  if (/gpt-5\.6-luna/i.test(model)) return { input: 1, cachedInput: 0.1, output: 6 };
  if (/gpt-5\.6-(?:terra)/i.test(model)) return { input: 2.5, cachedInput: 0.25, output: 15 };
  if (/gpt-5\.6(?:-sol)?$/i.test(model)) return { input: 5, cachedInput: 0.5, output: 30 };
  if (/deepseek-v4-flash/i.test(model)) return { input: 0.14, cachedInput: 0.0028, output: 0.28 };
  if (/deepseek-v4-pro/i.test(model)) return { input: 0.435, cachedInput: 0.003625, output: 0.87 };
  return { input: 5, cachedInput: 0.5, output: 30 };
}

function normalizeUsage(usage = {}) {
  return {
    input_tokens: nonNegative(usage?.input_tokens ?? usage?.prompt_tokens),
    cached_input_tokens: nonNegative(
      usage?.input_tokens_details?.cached_tokens
      ?? usage?.prompt_tokens_details?.cached_tokens
      ?? usage?.prompt_cache_hit_tokens
      ?? usage?.cached_input_tokens
    ),
    output_tokens: nonNegative(usage?.output_tokens ?? usage?.completion_tokens),
    total_tokens: nonNegative(usage?.total_tokens)
  };
}

function extractOutputText(payload) {
  if (typeof payload?.output_text === "string") return payload.output_text;
  for (const item of payload?.output ?? []) {
    for (const content of item?.content ?? []) {
      if (content?.type === "refusal") throw new LlmClientError("LLM 拒绝处理请求", { code: "refusal" });
      if (typeof content?.text === "string") return content.text;
    }
  }
  return null;
}

function isRetryable(error) {
  if (!(error instanceof LlmClientError)) return false;
  return ["timeout", "network_error"].includes(error.details.code) || RETRYABLE_STATUS.has(error.details.status);
}

function sanitizeSchemaName(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "structured_response";
}

function nonNegative(value) {
  return Math.max(0, Number(value) || 0);
}

function roundUsd(value) {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function safeMessage(error) {
  return String(error?.message ?? error).slice(0, 240);
}
