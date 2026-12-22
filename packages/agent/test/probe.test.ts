import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Api,
  type AssistantMessage,
  createAssistantMessageEventStream,
  type Model,
  type Models,
  type ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import {
  computeBuiltinFieldDiffs,
  probeProviderModels,
  runModelSmokeTest,
} from "../src/models/index.ts";

function response(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function model(id: string, provider = "local", api = "openai-completions"): Model<Api> {
  return {
    id,
    name: id,
    api,
    provider,
    baseUrl: "http://localhost:1/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1000,
    maxTokens: 100,
  };
}

test("probeProviderModels parses OpenAI and Google catalogs, paginates Anthropic, retries, and caps", async () => {
  let authorization: string | null = null;
  const parsed = await probeProviderModels({
    baseUrl: "https://gateway.test/v1",
    api: "openai-completions",
    auth: { apiKey: "secret" },
    fetch: async (_input, init) => {
      authorization = new Headers(init?.headers).get("authorization");
      return response({
        data: [
          {
            id: "model-a",
            display_name: "Model A",
            context_length: 12345,
            max_output_tokens: 678,
            input_modalities: ["text", "image"],
            supported_features: ["reasoning"],
          },
        ],
      });
    },
  });
  assert.equal(authorization, "Bearer secret");
  assert.deepEqual(parsed.models, [
    {
      id: "model-a",
      name: "Model A",
      contextWindow: 12345,
      maxTokens: 678,
      input: ["text", "image"],
      reasoning: true,
    },
  ]);

  const urls: string[] = [];
  const paged = await probeProviderModels({
    baseUrl: "https://api.anthropic.com",
    api: "anthropic-messages",
    auth: { apiKey: "anthropic-secret" },
    fetch: async (input) => {
      urls.push(String(input));
      return urls.length === 1
        ? response({ data: [{ id: "one" }], has_more: true, last_id: "one" })
        : response({ data: [{ id: "two" }], has_more: false, last_id: "two" });
    },
  });
  assert.equal(paged.pageCount, 2);
  assert.deepEqual(
    paged.models.map((entry) => entry.id),
    ["one", "two"],
  );
  assert.equal(new URL(urls[1] ?? "").searchParams.get("after_id"), "one");

  const requests: Array<{ url: string; headers: Headers }> = [];
  const retried = await probeProviderModels({
    baseUrl: "https://gateway.test/v1/anthropic",
    api: "anthropic-messages",
    auth: { apiKey: "retry-secret" },
    fetch: async (input, init) => {
      requests.push({ url: String(input), headers: new Headers(init?.headers) });
      return requests.length === 1
        ? response({ error: "missing" }, 404)
        : response({ models: [{ id: "ok" }] });
    },
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.url, "https://gateway.test/v1/anthropic/models");
  assert.equal(requests[1]?.url, "https://gateway.test/v1/models");
  assert.equal(requests[1]?.headers.get("authorization"), "Bearer retry-secret");
  assert.equal(requests[1]?.headers.get("x-api-key"), null);
  assert.deepEqual(
    retried.models.map((entry) => entry.id),
    ["ok"],
  );

  const gemini = await probeProviderModels({
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    api: "google-generative-ai",
    fetch: async () =>
      response({
        models: [
          {
            name: "models/gemini-2.5-pro",
            displayName: "Gemini 2.5 Pro",
            inputTokenLimit: 1_048_576,
            outputTokenLimit: 65_536,
            thinking: true,
          },
        ],
      }),
  });
  assert.deepEqual(gemini.models, [
    {
      id: "gemini-2.5-pro",
      name: "Gemini 2.5 Pro",
      contextWindow: 1_048_576,
      maxTokens: 65_536,
      reasoning: true,
    },
  ]);

  const capped = await probeProviderModels({
    baseUrl: "https://gateway.test/v1",
    fetch: async () =>
      response({ data: Array.from({ length: 2005 }, (_, i) => ({ id: `m-${i}` })) }),
  });
  assert.equal(capped.models.length, 2000);
  assert.equal(capped.truncated, true);
  assert.equal(capped.models.at(-1)?.id, "m-1999");

  await assert.rejects(
    probeProviderModels({
      baseUrl: "https://x.test/v1",
      fetch: async () => new Response("", { status: 404 }),
    }),
    (error: unknown) =>
      error instanceof Error &&
      error.message === "Provider probe failed (404) at https://x.test/v1/models",
  );
});

test("Google pagination follows opaque tokens without publishing them, and normalizes chat models", async () => {
  const urls: string[] = [];
  const catalog = await probeProviderModels({
    baseUrl: "https://catalog.test/v1beta",
    api: "google-generative-ai",
    fetch: async (url) => {
      urls.push(String(url));
      return urls.length === 1
        ? response({
            models: [
              { name: "models/a", inputTokenLimit: 1.5, outputTokenLimit: 128 },
              { name: "models/embed", supportedGenerationMethods: ["embedContent"] },
            ],
            nextPageToken: "next+/=",
          })
        : response({
            models: [
              { name: "models/a" },
              { name: "models/b", supportedGenerationMethods: ["generateContent"] },
            ],
          });
    },
  });
  assert.equal(catalog.pageCount, 2);
  assert.equal(new URL(urls[1] ?? "").searchParams.get("pageToken"), "next+/=");
  assert.equal(catalog.url, "https://catalog.test/v1beta/models");
  assert.deepEqual(catalog.models, [{ id: "a", maxTokens: 128 }, { id: "b" }]);
  const other = await probeProviderModels({
    baseUrl: "https://catalog.test",
    api: "openai-completions",
    fetch: async () => response({ data: [{ name: "Display name only" }, { id: "chat" }] }),
  });
  assert.deepEqual(other.models, [{ id: "chat" }]);
});

test("probe failures say which of address, key, provider or network to fix", async () => {
  const probe = (fetchCatalog: typeof fetch, timeoutMs?: number) =>
    probeProviderModels({
      baseUrl: "https://x.test/v1",
      fetch: fetchCatalog,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  const url = "https://x.test/v1/models";
  const text =
    (body: string, status = 200) =>
    async () =>
      new Response(body, { status });

  await assert.rejects(probe(text("bad key", 401)), {
    code: "probe_unauthorized",
    params: { status: 401 },
    detail: "bad key",
  });
  await assert.rejects(probe(text("", 404)), { code: "probe_not_found", params: { url } });
  await assert.rejects(probe(text("busy", 503)), {
    code: "probe_http_error",
    params: { status: 503 },
    detail: "busy",
  });
  for (const body of ["<html>", "[]", '{"ok":true}']) {
    await assert.rejects(probe(text(body)), { code: "probe_response_invalid", params: { url } });
  }
  const refused = new TypeError("fetch failed", {
    cause: new Error("connect ECONNREFUSED 127.0.0.1:1"),
  });
  await assert.rejects(
    probe(async () => {
      throw refused;
    }),
    {
      code: "probe_unreachable",
      params: { url },
      detail: "fetch failed (connect ECONNREFUSED 127.0.0.1:1)",
    },
  );
  const stalled: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });
  await assert.rejects(probe(stalled, 500), { code: "probe_timeout", params: { seconds: 0.5 } });
});

test("probeProviderModels honors timeout and cancellation and redacts secrets including Google keys", async () => {
  const pendingFetch: typeof fetch = async (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });
  await assert.rejects(
    probeProviderModels({ baseUrl: "https://x.test/v1", fetch: pendingFetch, timeoutMs: 10 }),
    /timed out/,
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    probeProviderModels({
      baseUrl: "https://x.test/v1",
      fetch: pendingFetch,
      signal: controller.signal,
    }),
    /aborted/,
  );

  const assertRedacted = (secret: string) => (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    assert.ok(!message.includes(secret), message);
    assert.ok(!message.includes("\u001b"), message);
    assert.ok(message.includes("[redacted]"), message);
    return true;
  };
  await assert.rejects(
    probeProviderModels({
      baseUrl: "https://x.test/v1",
      auth: { apiKey: "sk-super-secret", headers: { "X-Token": "header-secret" } },
      fetch: async () =>
        new Response("\u001b[31msk-super-secret header-secret\u001b[0m", { status: 400 }),
    }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      assert.ok(!message.includes("header-secret"), message);
      return assertRedacted("sk-super-secret")(error);
    },
  );

  let seenKey: string | null = null;
  await assert.rejects(
    probeProviderModels({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      api: "google-generative-ai",
      auth: { apiKey: "AIza-secret-token" },
      fetch: async (_input, init) => {
        seenKey = new Headers(init?.headers).get("x-goog-api-key");
        return new Response("bad key AIza-secret-token", { status: 403 });
      },
    }),
    assertRedacted("AIza-secret-token"),
  );
  assert.equal(seenKey, "AIza-secret-token");
});

test("builtin diffs omit cost tiers and block cross-API protocol fields", () => {
  const base = model("reference", "anthropic", "anthropic-messages");
  const reference = {
    ...base,
    cost: { ...base.cost, tiers: [{ ...base.cost, inputTokensAbove: 100, input: 2 }] },
    thinkingLevelMap: { high: "high" },
    compat: { supportsTemperature: false },
  } as Model<Api>;
  const diffs = computeBuiltinFieldDiffs({}, reference, "openai-completions");
  assert.deepEqual(diffs.find((diff) => diff.field === "cost")?.value, base.cost);
  const compat = diffs.find((diff) => diff.field === "compat");
  const thinking = diffs.find((diff) => diff.field === "thinkingLevelMap");
  assert.equal(compat?.applicable, false);
  assert.equal(compat?.checked, false);
  assert.equal(thinking?.applicable, false);
  assert.equal(
    computeBuiltinFieldDiffs({}, reference, "anthropic-messages").find(
      (diff) => diff.field === "thinkingLevelMap",
    )?.applicable,
    true,
  );
});

function smokeModels(): {
  readonly models: Models;
  readonly options: { current?: ModelsSimpleStreamOptions };
} {
  const current: { current?: ModelsSimpleStreamOptions } = {};
  const selected = model("smoke");
  const usage = {
    input: 3,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 5,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const message: AssistantMessage = {
    role: "assistant",
    content: [
      { type: "text", text: "OK" },
      { type: "toolCall", id: "call", name: "eevee_smoke_test", arguments: {} },
    ],
    api: selected.api,
    provider: selected.provider,
    model: selected.id,
    usage,
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
  const models = {
    getModel: () => selected,
    getAuth: () => ({ auth: { apiKey: "smoke-secret" }, source: "test" }),
    streamSimple: (_model: Model<Api>, _context: unknown, options?: ModelsSimpleStreamOptions) => {
      current.current = options;
      const stream = createAssistantMessageEventStream();
      const partial = { ...message, content: [] };
      stream.push({ type: "start", partial });
      stream.push({ type: "thinking_delta", contentIndex: 0, delta: "think", partial });
      stream.push({ type: "text_delta", contentIndex: 0, delta: "OK", partial });
      stream.push({ type: "toolcall_delta", contentIndex: 1, delta: "{}", partial });
      stream.push({ type: "done", reason: "toolUse", message });
      return stream;
    },
  } as unknown as Models;
  return { models, options: current };
}

function errorSmokeModels(secret: string, streamSimple: Models["streamSimple"]): Models {
  const selected = model("smoke");
  return {
    getModel: () => selected,
    getAuth: () => ({ auth: { apiKey: secret } }),
    streamSimple,
  } as unknown as Models;
}

test("runModelSmokeTest measures streamed output, reasoning, tools, and usage", async () => {
  const fake = smokeModels();
  const result = await runModelSmokeTest({
    models: fake.models,
    providerId: "local",
    modelId: "smoke",
    thinkingLevel: "high",
    testTools: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.replyPreview, "OK");
  assert.equal(result.sawReasoning, true);
  assert.equal(result.sawToolCall, true);
  assert.equal(result.usage?.totalTokens, 5);
  assert.ok(result.ttftMs !== undefined);
  assert.equal(fake.options.current?.reasoning, "high");
  assert.equal(fake.options.current?.maxTokens, 32);
});

test("runModelSmokeTest sanitizes credentials in errors and reports timeout and abort cleanly", async () => {
  const throwing = errorSmokeModels("never-print-this", () => {
    throw new Error("request failed with never-print-this");
  });
  const failed = await runModelSmokeTest({
    models: throwing,
    providerId: "local",
    modelId: "smoke",
  });
  assert.equal(failed.ok, false);
  assert.ok(!failed.error?.includes("never-print-this"));
  assert.ok(failed.error?.includes("[redacted]"));

  const timedOut = await runModelSmokeTest({
    models: abortModels("smoke-timeout-secret"),
    providerId: "local",
    modelId: "smoke",
    timeoutMs: 10,
  });
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error ?? "", /timed out/);

  const controller = new AbortController();
  controller.abort();
  const aborted = await runModelSmokeTest({
    models: abortModels("smoke-timeout-secret"),
    providerId: "local",
    modelId: "smoke",
    signal: controller.signal,
  });
  assert.equal(aborted.ok, false);
  assert.match(aborted.error ?? "", /aborted/);
  assert.ok(!(aborted.error ?? "").includes("smoke-timeout-secret"));
});

function abortModels(secret: string): Models {
  const selected = model("smoke");
  return errorSmokeModels(secret, (_model, _context, options) => {
    const stream = createAssistantMessageEventStream();
    const emitAborted = () => {
      stream.push({
        type: "error",
        reason: "aborted",
        error: {
          role: "assistant",
          content: [],
          api: selected.api,
          provider: selected.provider,
          model: selected.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "aborted",
          errorMessage: `aborted with ${secret}`,
          timestamp: Date.now(),
        },
      });
    };
    if (options?.signal?.aborted) emitAborted();
    else options?.signal?.addEventListener("abort", emitAborted, { once: true });
    return stream;
  });
}
