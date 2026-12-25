import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import type { KnownApi, Models, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import { compatFieldsForApi, SUPPORTED_CHAT_APIS } from "../src/models/catalog.ts";
import { ModelRuntime, probeProviderModels, runModelSmokeTest } from "../src/models/index.ts";
import { CHAT_API_STREAMS, prepareModelsConfig } from "../src/models/provider-composer.ts";
import { redactSecrets } from "../src/models/sanitize.ts";
import { encodeThinkingLevelConfig } from "../src/models/thinking-map.ts";
import { withTempDir } from "./harness.ts";

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("server address unavailable"));
        return;
      }
      resolve(address.port);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections?.();
  });
}

test("CHAT_API_STREAMS and SUPPORTED_CHAT_APIS cover google-interactions and match KnownApi", () => {
  const expected: readonly KnownApi[] = [
    "openai-completions",
    "openai-responses",
    "azure-openai-responses",
    "openai-codex-responses",
    "anthropic-messages",
    "google-generative-ai",
    "google-interactions",
    "google-vertex",
    "mistral-conversations",
    "bedrock-converse-stream",
    "pi-messages",
  ];
  assert.deepEqual([...SUPPORTED_CHAT_APIS].sort(), [...expected].sort());
  assert.equal(typeof CHAT_API_STREAMS["google-interactions"], "function");
  const streams = CHAT_API_STREAMS["google-interactions"]?.();
  assert.equal(typeof streams?.stream, "function");
  assert.equal(typeof streams?.streamSimple, "function");
  assert.ok(Array.isArray(compatFieldsForApi("google-interactions")));
});

test("wrapProvider shares one cached model list without per-method header wrappers", () => {
  const prepared = prepareModelsConfig({
    providers: {
      local: {
        name: "Local",
        baseUrl: "http://127.0.0.1:1/v1",
        api: "openai-completions",
        headers: { "X-Provider": "provider" },
        models: [{ id: "m", headers: { "X-Model": "entry", "X-Shared": "entry-shared" } }],
        modelOverrides: {
          m: { headers: { "X-Model": "override", "X-Shared": "override-shared" } },
        },
      },
    },
  });
  const provider = prepared.providers.find((entry) => entry.id === "local");
  assert.ok(provider);
  assert.equal(typeof provider.stream, "function");
  const chat = provider.getModels();
  assert.equal(chat, provider.getModels());
  assert.ok(provider.getAllModels?.().some((model) => model === chat[0]));
  const all = provider.getAllModels?.();
  assert.equal(all, provider.getAllModels?.());
  const model = provider.getModels()[0];
  assert.ok(model);
  assert.deepEqual(model.headers, {
    "X-Model": "override",
    "X-Shared": "override-shared",
  });
  assert.deepEqual(provider.getModels()[0], model);
});

test("Model.headers flow through Models.applyAuth into requests with native priority", async () => {
  await withTempDir(async (dir) => {
    const seen: Record<string, string | string[] | undefined>[] = [];
    const server = createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion.chunk",
          created: 1,
          model: "m",
          choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion.chunk",
          created: 1,
          model: "m",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
    const port = await listen(server);
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "models.json"),
        JSON.stringify({
          providers: {
            local: {
              baseUrl: `http://127.0.0.1:${port}/v1`,
              api: "openai-completions",
              apiKey: "provider-key",
              headers: { "X-Provider": "prov", "X-Shared": "provider-shared" },
              models: [
                {
                  id: "m",
                  headers: {
                    "X-Model": "model-$MODEL_TOKEN",
                    "x-shared": "entry-shared",
                  },
                },
              ],
              modelOverrides: {
                m: { headers: { "X-Model": "override-model" } },
              },
            },
          },
        }),
      );
      const runtime = await ModelRuntime.open({
        dir,
        env: { MODEL_TOKEN: "env-token" },
      });
      const model = runtime.resolveModel({ provider: "local", modelId: "m" });
      assert.ok(model);
      assert.deepEqual(model.headers, {
        "X-Model": "override-model",
        "x-shared": "entry-shared",
      });

      const auth = await runtime.models().getAuth(model);
      assert.equal(auth?.auth.headers?.["x-shared"], "entry-shared");

      const result = await runtime
        .models()
        .completeSimple(
          model,
          { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
          { headers: { "X-Shared": "explicit-shared", "X-Explicit": "explicit" } },
        );
      assert.equal(result.stopReason, "stop");
      assert.equal(seen.length, 1);
      const headers = seen[0] ?? {};
      assert.equal(headers["x-provider"], "prov");
      assert.equal(headers["x-model"], "override-model");
      assert.equal(headers["x-shared"], "explicit-shared");
      assert.equal(headers["x-explicit"], "explicit");
      assert.equal(headers.authorization, "Bearer provider-key");
    } finally {
      await close(server);
    }
  });
});

test("runModelSmokeTest lets Models applyAuth and passes no explicit apiKey/headers", async () => {
  let getAuthCalls = 0;
  let streamOptions: ModelsSimpleStreamOptions | undefined;
  const selected = {
    id: "m",
    name: "m",
    api: "openai-completions" as const,
    provider: "local",
    baseUrl: "http://127.0.0.1:1/v1",
    reasoning: true,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1000,
    maxTokens: 100,
  };
  const models = {
    getModel: () => selected,
    getAuth: async () => {
      getAuthCalls++;
      return { auth: { apiKey: "secret-key", headers: { Authorization: "Bearer secret-key" } } };
    },
    streamSimple: (_model: unknown, _context: unknown, options?: ModelsSimpleStreamOptions) => {
      streamOptions = options;
      throw new Error("stop before streaming");
    },
  } as unknown as Models;
  const result = await runModelSmokeTest({
    models,
    providerId: "local",
    modelId: "m",
    thinkingLevel: "high",
  });
  assert.equal(result.ok, false);
  assert.equal(getAuthCalls, 1);
  assert.equal(streamOptions?.apiKey, undefined);
  assert.equal(streamOptions?.headers, undefined);
  assert.equal(streamOptions?.reasoning, "high");
  assert.ok(streamOptions?.signal instanceof AbortSignal);
});

test("probe and sanitize handle nested causes, header overrides, and OSC sequences", async () => {
  const deepError = new TypeError("fetch failed", {
    cause: new Error("middle wrapper", {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNREFUSED" }),
    }),
  });
  await assert.rejects(
    probeProviderModels({
      baseUrl: "https://x.test/v1",
      auth: { apiKey: "sk-default", headers: { AUTHORIZATION: "Bearer custom-auth" } },
      fetch: async (_input, init) => {
        assert.equal(new Headers(init?.headers).get("authorization"), "Bearer custom-auth");
        throw deepError;
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes("connect ECONNREFUSED 127.0.0.1:9"), error.message);
      return true;
    },
  );

  const sanitized = redactSecrets(
    "clean\u001b]0;window-title\u0007 and \u001b[32mgreen\u001b[0m",
    [],
  );
  assert.equal(sanitized, "clean and green");
});

test("encodeThinkingLevelConfig never emits empty-string off values", () => {
  const offEnabled = {
    off: { enabled: true },
    minimal: { enabled: false },
    low: { enabled: true },
    medium: { enabled: true },
    high: { enabled: true },
    xhigh: { enabled: false },
    max: { enabled: false },
  };
  for (const api of ["openai-completions", "openai-responses", "anthropic-messages", undefined]) {
    for (const off of [null, "off", "none", undefined]) {
      const encoded = encodeThinkingLevelConfig(offEnabled, {
        ...(api === undefined ? {} : { api }),
        builtinMap: { ...(off === undefined ? {} : { off }), minimal: "minimal" },
      });
      if (encoded?.off !== undefined) assert.notEqual(encoded.off, "");
    }
  }
});
