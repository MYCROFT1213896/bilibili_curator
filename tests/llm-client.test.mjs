import test from "node:test";
import assert from "node:assert/strict";
import { LlmClientError, OpenAIResponsesClient, estimateOpenAICost } from "../src/data-collection/llm-client.mjs";

test("Responses 客户端使用 strict JSON schema 且不持久化请求", async () => {
  let captured;
  const client = new OpenAIResponsesClient({
    apiKey: "test-key-not-real",
    model: "gpt-5.6-terra",
    fetchFn: async (_url, options) => {
      captured = options;
      return jsonResponse({
        id: "resp_test",
        model: "gpt-5.6-terra",
        output_text: JSON.stringify({ value: "ok" }),
        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, input_tokens_details: { cached_tokens: 40 } }
      });
    }
  });
  const result = await client.generateStructured({
    instructions: "测试",
    input: { hello: "world" },
    name: "test",
    schema: { type: "object", additionalProperties: false, properties: { value: { type: "string" } }, required: ["value"] }
  });
  const body = JSON.parse(captured.body);
  assert.equal(body.store, false);
  assert.equal(body.text.format.type, "json_schema");
  assert.equal(body.text.format.strict, true);
  assert.equal(captured.headers.Authorization, "Bearer test-key-not-real");
  assert.deepEqual(result.data, { value: "ok" });
  assert.equal(result.usage.cached_input_tokens, 40);
});

test("频控错误指数退避后重试，缺少密钥则不发请求", async () => {
  let calls = 0;
  const client = new OpenAIResponsesClient({
    apiKey: "test-key-not-real",
    maxRetries: 1,
    sleep: async () => {},
    fetchFn: async () => {
      calls += 1;
      if (calls === 1) return jsonResponse({ error: { type: "rate_limit" } }, 429);
      return jsonResponse({ output_text: "{\"ok\":true}", usage: {} });
    }
  });
  const request = { instructions: "x", input: "x", name: "x", schema: { type: "object" } };
  assert.deepEqual((await client.generateStructured(request)).data, { ok: true });
  assert.equal(calls, 2);

  const missing = new OpenAIResponsesClient({ apiKey: "", fetchFn: async () => { throw new Error("不应调用"); } });
  await assert.rejects(() => missing.generateStructured(request), (error) => error instanceof LlmClientError && error.details.code === "missing_api_key");
});

test("DeepSeek 自动使用 Chat Completions 和 JSON 输出", async () => {
  let capturedUrl;
  let capturedBody;
  const client = new OpenAIResponsesClient({
    apiKey: "deepseek-key-not-real",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-chat",
    fetchFn: async (url, options) => {
      capturedUrl = url;
      capturedBody = JSON.parse(options.body);
      return jsonResponse({ choices: [{ message: { content: '{"value":"ok"}' } }], usage: { prompt_tokens: 12, completion_tokens: 8 } });
    }
  });
  const result = await client.generateStructured({ instructions: "测试", input: { hello: "world" }, name: "test", schema: { type: "object" } });
  assert.equal(capturedUrl, "https://api.deepseek.com/chat/completions");
  assert.equal(capturedBody.response_format.type, "json_object");
  assert.deepEqual(capturedBody.thinking, { type: "disabled" });
  assert.equal(capturedBody.temperature, 0);
  assert.deepEqual(result.data, { value: "ok" });
  assert.equal(result.usage.input_tokens, 12);
  assert.equal(result.usage.output_tokens, 8);
});

test("成本估算区分普通输入、缓存输入和输出", () => {
  const cost = estimateOpenAICost({ input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200 }, "gpt-5.6-terra");
  assert.equal(cost, 0.0046);
  assert.equal(estimateOpenAICost({ input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200 }, "deepseek-v4-flash"), 0.000141);
});

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}
