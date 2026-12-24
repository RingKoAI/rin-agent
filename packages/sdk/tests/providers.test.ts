import { afterEach, describe, expect, test } from "bun:test";

import type { ProviderConfig } from "@ringko-ai/configs";

import {
  DEFAULT_CODEX_BASE_URL,
  DEFAULT_DEEPSEEK_BASE_URL,
  DEFAULT_OPENAI_BASE_URL,
  MAX_SSE_LINE_BYTES,
  ProviderHttpError,
  buildAnthropicAuthorizeUrl,
  buildGeminiAuthorizeUrl,
  buildOpenAiAuthorizeUrl,
  collectStream,
  createAnthropicClient,
  createChatCompletionsClient,
  createDeepSeekClient,
  createGeminiClient,
  createOpenAiCompletionsClient,
  createOpenAiResponsesClient,
  createProviderClient,
  generatePkcePair,
  joinEndpoint,
  loginOpenAiOAuth,
  normalizeBaseUrl,
  parseSseStream,
  providerFetch,
  sanitizeErrorText,
  startOpenAiOAuthServer,
  validateEndpointUrl,
  validateHeaderValue,
  type SseEvent,
} from "../providers/index.ts";

const activeServers: ReturnType<typeof Bun.serve>[] = [];

function startMockServer(handler: (req: Request) => Response | Promise<Response>): {
  url: string;
  server: ReturnType<typeof Bun.serve>;
} {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: handler,
  });
  activeServers.push(server);
  return {
    url: `http://127.0.0.1:${server.port}`,
    server,
  };
}

function makeSseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function makeByteStream(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

async function collectSse(stream: ReadableStream<Uint8Array>): Promise<SseEvent[]> {
  const events: SseEvent[] = [];
  for await (const event of parseSseStream(stream)) {
    events.push(event);
  }
  return events;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server !== undefined) {
      await server.stop(true);
    }
  }
});

describe("parseSseStream", () => {
  test("parses CRLF, LF, comments, multi-line data, event names, and trailing EOF event", async () => {
    const stream = makeByteStream([
      ": keep-alive comment\r\n",
      "event: message\r\n",
      "id: evt-1\r\n",
      "data: hello\r\n",
      "data: world\r\n\r\n",
      "data: {\"n\":1}\n",
      "data: {\"n\":2}\n\n",
      "data: trailing",
    ]);

    const events = await collectSse(stream);
    expect(events).toEqual([
      { event: "message", id: "evt-1", data: "hello\nworld" },
      { data: "{\"n\":1}\n{\"n\":2}" },
      { data: "trailing" },
    ]);
  });

  test("handles split multi-byte UTF-8 sequences across chunk boundaries", async () => {
    const encoder = new TextEncoder();
    const full = encoder.encode("data: hi-\u65e5\u672c\u8a9e\n\n");
    const splitAt = 11;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(full.subarray(0, splitAt));
        controller.enqueue(full.subarray(splitAt));
        controller.close();
      },
    });

    const events = await collectSse(stream);
    expect(events).toEqual([{ data: "hi-\u65e5\u672c\u8a9e" }]);
  });

  test("rejects SSE lines exceeding MAX_SSE_LINE_BYTES", async () => {
    const oversized = `data: ${"a".repeat(MAX_SSE_LINE_BYTES)}\n\n`;
    const stream = makeByteStream([oversized]);
    await expect(collectSse(stream)).rejects.toThrow(RangeError);
  });

  test("cancels cleanly when AbortSignal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    const stream = makeByteStream(["data: never\n\n"]);
    const consume = async (): Promise<void> => {
      for await (const _event of parseSseStream(stream, controller.signal)) {
        // No events expected.
      }
    };
    await expect(consume()).rejects.toThrow("cancelled");
  });
});

describe("http guards and retry behavior", () => {
  test("blocks unsafe URL schemes, non-loopback http, embedded credentials, and path traversal", () => {
    expect(validateEndpointUrl("https://api.openai.com/v1/models")).toBe("https://api.openai.com/v1/models");
    expect(validateEndpointUrl("http://127.0.0.1:8080/v1")).toBe("http://127.0.0.1:8080/v1");
    expect(validateEndpointUrl("http://localhost:3000/v1")).toBe("http://localhost:3000/v1");
    expect(validateEndpointUrl("http://[::1]:4000/v1")).toBe("http://[::1]:4000/v1");

    expect(() => validateEndpointUrl("file:///etc/passwd")).toThrow(RangeError);
    expect(() => validateEndpointUrl("javascript:alert(1)")).toThrow(RangeError);
    expect(() => validateEndpointUrl("http://api.example.com/v1")).toThrow(RangeError);
    expect(() => validateEndpointUrl("https://user:pass@api.openai.com/v1")).toThrow(RangeError);
    expect(() => validateEndpointUrl("http://127.0.0.1.evil.com/v1")).toThrow(RangeError);
    expect(() => joinEndpoint("https://api.openai.com/v1", "/../admin")).toThrow(RangeError);
    expect(normalizeBaseUrl("https://api.openai.com/v1///")).toBe("https://api.openai.com/v1");
  });

  test("rejects CR/LF/NUL header injection and redacts secrets from error text", () => {
    expect(validateHeaderValue("X-Test", "ok")).toBe("ok");
    expect(() => validateHeaderValue("X-Test", "bad\r\nInjected: 1")).toThrow(RangeError);
    expect(() => validateHeaderValue("X-Test", "bad\nvalue")).toThrow(RangeError);
    expect(() => validateHeaderValue("X-Test", "bad\0value")).toThrow(RangeError);

    const leaked = "Authorization: Bearer supersecret123 sk-1234567890abcdef AIzaSy1234567890abcdef";
    const redacted = sanitizeErrorText(leaked);
    expect(redacted).not.toContain("supersecret123");
    expect(redacted).not.toContain("sk-1234567890abcdef");
    expect(redacted).not.toContain("AIzaSy1234567890abcdef");
    expect(redacted).toContain("[REDACTED]");
  });

  test("retries HTTP 429 honoring Retry-After and surfaces redacted ProviderHttpError on failure", async () => {
    let attempts = 0;
    const { url } = startMockServer(() => {
      attempts += 1;
      if (attempts === 1) {
        return new Response("rate limited", {
          status: 429,
          headers: { "Retry-After": "0" },
        });
      }
      return Response.json({ ok: true });
    });

    const response = await providerFetch(`${url}/ping`, { maxRetries: 2 });
    expect(attempts).toBe(2);
    expect(await response.json()).toEqual({ ok: true });

    const errorMock = startMockServer(() => new Response("bad key sk-secretvalue999999", { status: 401 }));
    let caught: unknown;
    try {
      await providerFetch(`${errorMock.url}/fail`, { maxRetries: 1 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderHttpError);
    const httpError = caught as ProviderHttpError;
    expect(httpError.status).toBe(401);
    expect(httpError.message).not.toContain("sk-secretvalue999999");
  });
});

describe("custom OpenAI-compatible chat completions client", () => {
  test("handles non-stream, stream with tool calls & cached usage, OAuth headers, and listModels", async () => {
    const capturedHeaders: Record<string, string>[] = [];
    const capturedBodies: Record<string, unknown>[] = [];

    const { url } = startMockServer(async (req) => {
      const parsedUrl = new URL(req.url);
      capturedHeaders.push(Object.fromEntries(req.headers.entries()));

      if (req.method === "GET" && parsedUrl.pathname === "/v1/models") {
        return Response.json({ data: [{ id: "gpt-test-1" }, { id: "gpt-test-2" }] });
      }

      const body = (await req.json()) as Record<string, unknown>;
      capturedBodies.push(body);

      if (body["stream"] === true) {
        return makeSseResponse([
          'data: {"choices":[{"delta":{"reasoning_content":"think "}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"hello "}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"lookup","arguments":"{\\"q\\":"}}]}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"ts\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":4},"completion_tokens_details":{"reasoning_tokens":2}}}\n\n',
          "data: [DONE]\n\n",
        ]);
      }

      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: "Done.",
              reasoning_content: "brief thought",
            },
          },
        ],
        usage: {
          prompt_tokens: 12,
          completion_tokens: 6,
          prompt_tokens_details: { cached_tokens: 3 },
        },
      });
    });

    const apiClient = createChatCompletionsClient({
      providerName: "custom-test",
      baseURL: `${url}/v1`,
      auth: { type: "apikey", apiKey: "test-api-key" },
    });

    const models = await apiClient.listModels?.();
    expect(models).toEqual(["gpt-test-1", "gpt-test-2"]);

    const gen = await apiClient.generate({
      model: "gpt-test-1",
      systemPrompt: "Be helpful",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "lookup", description: "Search", inputSchema: { type: "object" } }],
    });
    expect(gen.content).toBe("Done.");
    expect(gen.reasoningContent).toBe("brief thought");
    expect(gen.stopReason).toBe("stop");
    expect(gen.usage).toEqual({ inputTokens: 12, outputTokens: 6, cachedInputTokens: 3 });

    const oauthClient = createChatCompletionsClient({
      baseURL: `${url}/v1`,
      auth: { type: "oauth", accessToken: "oauth-token", accountId: "acct-42" },
    });
    const streamed = await collectStream(
      oauthClient.stream({
        model: "gpt-test-1",
        messages: [{ role: "user", content: "search" }],
      }),
    );

    expect(streamed.content).toBe("hello ");
    expect(streamed.reasoningContent).toBe("think ");
    expect(streamed.toolCalls).toEqual([{ id: "call_1", name: "lookup", arguments: '{"q":"ts"}' }]);
    expect(streamed.stopReason).toBe("tool_calls");
    expect(streamed.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cachedInputTokens: 4,
      reasoningTokens: 2,
    });

    expect(capturedHeaders[0]?.["authorization"]).toBe("Bearer test-api-key");
    expect(capturedHeaders[2]?.["authorization"]).toBe("Bearer oauth-token");
    expect(capturedHeaders[2]?.["chatgpt-account-id"]).toBe("acct-42");
    expect(capturedBodies[1]?.["stream_options"]).toEqual({ include_usage: true });
  });

  test("forwards configured reasoning_effort wire values verbatim and omits it when unset", async () => {
    const bodies: Record<string, unknown>[] = [];
    const { url } = startMockServer(async (request) => {
      bodies.push((await request.json()) as Record<string, unknown>);
      return Response.json({
        choices: [{ finish_reason: "stop", message: { content: "ok" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    });
    const client = createChatCompletionsClient({
      baseURL: `${url}/v1`,
      auth: { type: "apikey", apiKey: "test-api-key" },
    });
    await client.generate({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      reasoningEffort: "off",
    });
    await client.generate({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      reasoningEffort: "xhigh",
    });
    await client.generate({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      reasoningEffort: "custom-wire",
    });
    await client.generate({ model: "m", messages: [{ role: "user", content: "hi" }] });
    expect(bodies[0]?.["reasoning_effort"]).toBe("off");
    expect(bodies[1]?.["reasoning_effort"]).toBe("xhigh");
    expect(bodies[2]?.["reasoning_effort"]).toBe("custom-wire");
    expect("reasoning_effort" in bodies[3]!).toBe(false);
  });
});

describe("OpenAI Responses API client", () => {
  test("handles non-stream, stream function calls without duplication, and OAuth ChatGPT-Account-Id", async () => {
    let lastHeaders: Record<string, string> = {};
    let lastBody: Record<string, unknown> = {};

    const { url } = startMockServer(async (req) => {
      lastHeaders = Object.fromEntries(req.headers.entries());
      lastBody = (await req.json()) as Record<string, unknown>;

      if (lastBody["stream"] === true) {
        return makeSseResponse([
          'event: response.reasoning_summary_text.delta\ndata: {"delta":"plan"}\n\n',
          'event: response.output_text.delta\ndata: {"delta":"Working"}\n\n',
          'event: response.output_item.added\ndata: {"output_index":0,"item":{"id":"fc_item_1","call_id":"call_r1","type":"function_call","name":"get_weather"}}\n\n',
          'event: response.function_call_arguments.delta\ndata: {"item_id":"fc_item_1","delta":"{\\"city\\":\\"Tokyo\\"}"}\n\n',
          'event: response.output_item.done\ndata: {"output_index":0,"item":{"id":"fc_item_1","call_id":"call_r1","type":"function_call","name":"get_weather","arguments":"{\\"city\\":\\"Tokyo\\"}"}}\n\n',
          'event: response.completed\ndata: {"response":{"status":"completed","usage":{"input_tokens":20,"output_tokens":8,"input_tokens_details":{"cached_tokens":5},"output_tokens_details":{"reasoning_tokens":3}}}}\n\n',
        ]);
      }

      return Response.json({
        status: "completed",
        output: [
          { type: "reasoning", summary: [{ type: "summary_text", text: "checked" }] },
          { type: "message", content: [{ type: "output_text", text: "All good." }] },
          { type: "function_call", call_id: "call_ns", name: "ping", arguments: "{}" },
        ],
        usage: { input_tokens: 15, output_tokens: 4 },
      });
    });

    const client = createOpenAiResponsesClient({
      baseURL: `${url}/codex`,
      auth: { type: "oauth", accessToken: "codex-tok", accountId: "acct-99" },
    });

    const nonStream = await client.generate({
      model: "gpt-5",
      systemPrompt: "Sys",
      reasoningEffort: "high",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(nonStream.content).toBe("All good.");
    expect(nonStream.reasoningContent).toBe("checked");
    expect(nonStream.toolCalls).toEqual([{ id: "call_ns", name: "ping", arguments: "{}" }]);
    expect(nonStream.stopReason).toBe("tool_calls");
    expect(lastBody["instructions"]).toBe("Sys");
    expect(lastBody["reasoning"]).toEqual({ effort: "high" });
    expect(lastHeaders["chatgpt-account-id"]).toBe("acct-99");

    const streamed = await collectStream(
      client.stream({
        model: "gpt-5",
        messages: [{ role: "user", content: "weather" }],
      }),
    );
    expect(streamed.content).toBe("Working");
    expect(streamed.reasoningContent).toBe("plan");
    expect(streamed.toolCalls).toEqual([
      { id: "call_r1", name: "get_weather", arguments: '{"city":"Tokyo"}' },
    ]);
    expect(streamed.stopReason).toBe("tool_calls");
    expect(streamed.usage).toEqual({
      inputTokens: 20,
      outputTokens: 8,
      cachedInputTokens: 5,
      reasoningTokens: 3,
    });

    expect(DEFAULT_OPENAI_BASE_URL).toBe("https://api.openai.com/v1");
    expect(DEFAULT_CODEX_BASE_URL).toBe("https://chatgpt.com/backend-api/codex");
  });
});

describe("OAuth2 PKCE and loopback callback server", () => {
  test("completes valid PKCE login flow and exchanges form-encoded token", async () => {
    let seenForm = "";
    const tokenMock = startMockServer(async (req) => {
      seenForm = await req.text();
      return Response.json({
        access_token: "acc-123",
        refresh_token: "ref-456",
        expires_in: 1800,
        account_id: "acct-1",
      });
    });

    const token = await loginOpenAiOAuth({
      tokenUrl: `${tokenMock.url}/oauth/token`,
      timeoutMs: 5000,
      openBrowser: async (authorizeUrl) => {
        const parsed = new URL(authorizeUrl);
        expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
        const redirectUri = parsed.searchParams.get("redirect_uri") ?? "";
        const state = parsed.searchParams.get("state") ?? "";
        const cb = await fetch(`${redirectUri}?code=auth-code-9&state=${encodeURIComponent(state)}`);
        expect(cb.status).toBe(200);
        expect(cb.headers.get("content-security-policy")).toBe("default-src 'none'");
      },
    });

    expect(token.accessToken).toBe("acc-123");
    expect(token.refreshToken).toBe("ref-456");
    expect(token.accountId).toBe("acct-1");
    expect(token.expiresAt).toBeGreaterThan(Date.now());
    const formParams = new URLSearchParams(seenForm);
    expect(formParams.get("code")).toBe("auth-code-9");
    expect(formParams.get("code_verifier")?.length).toBeGreaterThan(20);
  });

  test("rejects bad state without reflecting HTML and shuts down cleanly", async () => {
    const server = await startOpenAiOAuthServer({
      expectedState: "expected-state-value",
      timeoutMs: 5000,
    });
    const xssPayload = "<script>alert(1)</script>";
    const res = await fetch(`${server.redirectUri}?code=abc&state=${encodeURIComponent(xssPayload)}`);
    const body = await res.text();
    expect(res.status).toBe(400);
    expect(body).not.toContain("<script>");
    await expect(server.waitForCode).rejects.toThrow("state verification");
    await server.close();
  });

  test("builds PKCE authorize URLs for OpenAI, Anthropic, and Gemini", () => {
    const pkce = generatePkcePair();
    expect(pkce.method).toBe("S256");
    expect(buildOpenAiAuthorizeUrl({ redirectUri: "http://127.0.0.1:1/cb", state: "s", codeChallenge: pkce.challenge })).toContain("code_challenge_method=S256");
    expect(buildAnthropicAuthorizeUrl({ redirectUri: "http://127.0.0.1:1/cb", state: "s", codeChallenge: pkce.challenge })).toContain("code_challenge_method=S256");
    expect(buildGeminiAuthorizeUrl({ clientId: "cid", redirectUri: "http://127.0.0.1:1/cb", state: "s", codeChallenge: pkce.challenge })).toContain("code_challenge_method=S256");
  });
});

describe("Anthropic Messages client", () => {
  test("supports x-api-key, OAuth Bearer beta header, thinking, tool_use, and streaming", async () => {
    const seenHeaders: Record<string, string>[] = [];
    const seenBodies: Record<string, unknown>[] = [];

    const { url } = startMockServer(async (req) => {
      seenHeaders.push(Object.fromEntries(req.headers.entries()));
      const body = (await req.json()) as Record<string, unknown>;
      seenBodies.push(body);

      if (body["stream"] === true) {
        return makeSseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":30,"cache_read_input_tokens":10,"output_tokens":0}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"reasoning step"}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Answer"}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu_1","name":"calc"}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"x\\":7}"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":12}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]);
      }

      return Response.json({
        stop_reason: "tool_use",
        content: [
          { type: "thinking", thinking: "hmm" },
          { type: "text", text: "Checking" },
          { type: "tool_use", id: "tu_ns", name: "calc", input: { x: 2 } },
        ],
        usage: { input_tokens: 18, output_tokens: 9, cache_read_input_tokens: 6 },
      });
    });

    const apiClient = createAnthropicClient({
      baseURL: `${url}/v1`,
      auth: { type: "apikey", apiKey: "anth-key" },
    });
    const gen = await apiClient.generate({
      model: "claude-sonnet-4-5",
      systemPrompt: "System rules",
      reasoningEffort: "low",
      maxOutputTokens: 512,
      messages: [
        { role: "user", content: "compute" },
        { role: "assistant", content: "", toolCalls: [{ id: "prev", name: "calc", arguments: '{"x":1}' }] },
        { role: "tool", toolCallId: "prev", content: "1" },
      ],
    });
    expect(gen.content).toBe("Checking");
    expect(gen.reasoningContent).toBe("hmm");
    expect(gen.toolCalls).toEqual([{ id: "tu_ns", name: "calc", arguments: '{"x":2}' }]);
    expect(gen.usage).toEqual({ inputTokens: 18, outputTokens: 9, cachedInputTokens: 6 });
    expect(seenHeaders[0]?.["x-api-key"]).toBe("anth-key");
    expect(seenHeaders[0]?.["authorization"]).toBeUndefined();
    expect(seenBodies[0]?.["system"]).toBe("System rules");
    expect(seenBodies[0]?.["max_tokens"]).toBe(2048);

    const oauthClient = createAnthropicClient({
      baseURL: `${url}/v1`,
      auth: { type: "oauth", accessToken: "anth-oauth" },
    });
    const streamed = await collectStream(
      oauthClient.stream({
        model: "claude-sonnet-4-5",
        messages: [{ role: "user", content: "go" }],
      }),
    );
    expect(streamed.content).toBe("Answer");
    expect(streamed.reasoningContent).toBe("reasoning step");
    expect(streamed.toolCalls).toEqual([{ id: "tu_1", name: "calc", arguments: '{"x":7}' }]);
    expect(streamed.stopReason).toBe("tool_calls");
    expect(streamed.usage).toEqual({ inputTokens: 30, outputTokens: 12, cachedInputTokens: 10 });
    expect(seenHeaders[1]?.["authorization"]).toBe("Bearer anth-oauth");
    expect(seenHeaders[1]?.["anthropic-beta"]).toBe("oauth-2025-04-20");
    expect(seenHeaders[1]?.["x-api-key"]).toBeUndefined();
  });
});

describe("Gemini generateContent client", () => {
  test("uses x-goog-api-key header (never query param), OAuth Bearer, thought parts, and functionCall", async () => {
    const seenUrls: string[] = [];
    const seenHeaders: Record<string, string>[] = [];

    const { url } = startMockServer((req) => {
      seenUrls.push(req.url);
      seenHeaders.push(Object.fromEntries(req.headers.entries()));

      if (req.url.includes(":streamGenerateContent")) {
        return makeSseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"think","thought":true},{"text":"Hello "}]}}]}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"text":"Gemini"},{"functionCall":{"name":"fn","args":{"a":1}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":14,"candidatesTokenCount":7,"cachedContentTokenCount":2,"thoughtsTokenCount":4}}\n\n',
        ]);
      }

      return Response.json({
        candidates: [
          {
            finishReason: "STOP",
            content: {
              parts: [
                { text: "internal", thought: true },
                { text: "Result" },
                { functionCall: { id: "gcall_1", name: "fn", args: { k: "v" } } },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 5 },
      });
    });

    const apiClient = createGeminiClient({
      baseURL: `${url}/v1beta`,
      auth: { type: "apikey", apiKey: "gem-secret-key" },
    });
    const gen = await apiClient.generate({
      model: "gemini-2.5-pro",
      systemPrompt: "Helpful",
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "fn", arguments: '{"x":1}' }] },
        { role: "tool", toolName: "fn", toolCallId: "c1", content: "ok" },
      ],
    });
    expect(gen.content).toBe("Result");
    expect(gen.reasoningContent).toBe("internal");
    expect(gen.toolCalls).toEqual([{ id: "gcall_1", name: "fn", arguments: '{"k":"v"}' }]);
    expect(gen.stopReason).toBe("tool_calls");
    expect(seenUrls[0]).not.toContain("gem-secret-key");
    expect(seenUrls[0]).not.toContain("key=");
    expect(seenHeaders[0]?.["x-goog-api-key"]).toBe("gem-secret-key");

    const oauthClient = createGeminiClient({
      baseURL: `${url}/v1beta`,
      auth: { type: "oauth", accessToken: "gem-oauth" },
    });
    const streamed = await collectStream(
      oauthClient.stream({
        model: "gemini-2.5-pro",
        messages: [{ role: "user", content: "stream" }],
      }),
    );
    expect(streamed.content).toBe("Hello Gemini");
    expect(streamed.reasoningContent).toBe("think");
    expect(streamed.toolCalls).toEqual([{ id: "call_0", name: "fn", arguments: '{"a":1}' }]);
    expect(streamed.stopReason).toBe("tool_calls");
    expect(streamed.usage).toEqual({
      inputTokens: 14,
      outputTokens: 7,
      cachedInputTokens: 2,
      reasoningTokens: 4,
    });
    expect(seenHeaders[1]?.["authorization"]).toBe("Bearer gem-oauth");
    expect(seenHeaders[1]?.["x-goog-api-key"]).toBeUndefined();
  });
});

describe("DeepSeek client", () => {
  test("preserves reasoning_content in outbound tool-call turns and parses prompt_cache_hit_tokens", async () => {
    let seenBody: Record<string, unknown> = {};
    const { url } = startMockServer(async (req) => {
      seenBody = (await req.json()) as Record<string, unknown>;
      return Response.json({
        choices: [{ finish_reason: "stop", message: { content: "ok" } }],
        usage: { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 80 },
      });
    });

    const client = createDeepSeekClient({
      baseURL: url,
      auth: { type: "apikey", apiKey: "ds-key" },
    });
    const res = await client.generate({
      model: "deepseek-reasoner",
      messages: [
        { role: "user", content: "solve" },
        {
          role: "assistant",
          content: "",
          reasoningContent: "step-by-step chain",
          toolCalls: [{ id: "tc1", name: "run", arguments: "{}" }],
        },
        { role: "tool", toolCallId: "tc1", content: "42" },
      ],
    });

    const messages = seenBody["messages"] as Record<string, unknown>[];
    expect(messages[1]?.["reasoning_content"]).toBe("step-by-step chain");
    expect(res.usage).toEqual({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 80 });
    expect(DEFAULT_DEEPSEEK_BASE_URL).toBe("https://api.deepseek.com");
  });
});

describe("createProviderClient factory", () => {
  test("dispatches supported provider types and fails closed on invalid configs", () => {
    const base: Omit<ProviderConfig, "type" | "baseURL"> = {
      name: "test-provider",
      models: [{ id: "m1" }],
    };

    expect(createOpenAiCompletionsClient({ auth: { type: "apikey", apiKey: "k" } }).provider).toBe("openai");
    expect(createProviderClient({ ...base, type: "openai" }, { type: "apikey", apiKey: "k" }).provider).toBe("test-provider");
    expect(createProviderClient({ ...base, type: "openai-oauth" }, { type: "oauth", accessToken: "t" }).provider).toBe("test-provider");
    expect(createProviderClient({ ...base, type: "openai-responses" }, { type: "apikey", apiKey: "k" }).provider).toBe("test-provider");
    expect(createProviderClient({ ...base, type: "anthropic" }, { type: "apikey", apiKey: "k" }).provider).toBe("test-provider");
    expect(createProviderClient({ ...base, type: "anthropic-oauth" }, { type: "oauth", accessToken: "t" }).provider).toBe("test-provider");
    expect(createProviderClient({ ...base, type: "gemini" }, { type: "apikey", apiKey: "k" }).provider).toBe("test-provider");
    expect(createProviderClient({ ...base, type: "google" }, { type: "apikey", apiKey: "k" }).provider).toBe("test-provider");
    expect(createProviderClient({ ...base, type: "gemini-oauth" }, { type: "oauth", accessToken: "t" }).provider).toBe("test-provider");
    expect(createProviderClient({ ...base, type: "deepseek" }, { type: "apikey", apiKey: "k" }).provider).toBe("test-provider");
    expect(
      createProviderClient(
        { ...base, type: "openai-compatible", baseURL: "https://example.com/v1" },
        { type: "apikey", apiKey: "k" },
      ).provider,
    ).toBe("test-provider");
    expect(
      createProviderClient(
        { ...base, type: "custom", baseURL: "https://example.com/v1" },
        { type: "apikey", apiKey: "k" },
      ).provider,
    ).toBe("test-provider");

    expect(() => createProviderClient({ ...base, type: "unknown-vendor" }, { type: "apikey", apiKey: "k" })).toThrow(RangeError);
    expect(() => createProviderClient({ ...base, type: "custom" }, { type: "apikey", apiKey: "k" })).toThrow(RangeError);
    expect(() => createProviderClient({ ...base, type: "openai-oauth" }, { type: "apikey", apiKey: "k" })).toThrow(RangeError);
  });
});
