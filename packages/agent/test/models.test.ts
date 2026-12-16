import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { Context, ModelsStoreEntry, ThinkingLevelMap } from "@earendil-works/pi-ai";
import {
  AuthStorage,
  composeProviders,
  decodeThinkingLevelConfig,
  encodeThinkingLevelConfig,
  importCustomModels,
  ModelRuntime,
  ModelsConfigError,
  normalizeThinkingLevelMapForRuntime,
  parseModelsConfig,
  prepareModelsConfig,
  resolveProviderAuthHeaders,
  type ThinkingLevelConfig,
  upsertProviderConfig,
  withConfigHeaders,
  writeModelsJsonFile,
} from "../src/models/index.ts";
import { withTempDir } from "./harness.ts";

function userMessage(text: string): Context {
  return {
    systemPrompt: "test",
    messages: [{ role: "user", content: text, timestamp: Date.now() }],
  };
}

async function writeModels(dir: string, providers: Record<string, unknown>): Promise<string> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, "models.json");
  await writeFile(file, JSON.stringify({ providers }));
  return file;
}

async function runtimeFor(
  dir: string,
  providers: Record<string, unknown>,
  env: Record<string, string> = {},
): Promise<ModelRuntime> {
  await writeModels(dir, providers);
  return ModelRuntime.open({ dir, env });
}

async function authFor(runtime: ModelRuntime, provider: string, modelId?: string) {
  const model =
    modelId === undefined
      ? runtime.models().getModels(provider)[0]
      : runtime.resolveModel({ provider, modelId });
  assert.ok(model, provider);
  return runtime.models().getAuth(model);
}

function flattenHeaders(headers: unknown): Record<string, string> {
  if (headers instanceof Headers) return Object.fromEntries(headers.entries());
  if (Array.isArray(headers)) return Object.fromEntries(headers);
  if (typeof headers === "object" && headers !== null)
    return { ...(headers as Record<string, string>) };
  return {};
}

function lowerHeaders(record: Record<string, string>): Map<string, string> {
  return new Map(
    Object.entries(record).map(([key, value]): [string, string] => [key.toLowerCase(), value]),
  );
}

function sseFetch(captured: Array<Record<string, string>>, body: string): typeof globalThis.fetch {
  return (async (_input: unknown, init?: { headers?: unknown }) => {
    captured.push(flattenHeaders(init?.headers));
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof globalThis.fetch;
}

function openAiSse(modelId: string, text: string): string {
  return [
    `data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"${modelId}","choices":[{"index":0,"delta":{"role":"assistant","content":"${text}"},"finish_reason":null}]}`,
    "",
    `data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"${modelId}","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`,
    "",
    "data: [DONE]",
    "",
    "",
  ].join("\n");
}

function modelForStore(provider: string, id: string): ModelsStoreEntry["models"][number] {
  return {
    id,
    name: id,
    api: "openai-completions",
    provider,
    baseUrl: "https://openrouter.ai/api/v1",
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 1000,
    maxTokens: 100,
  };
}

test("parseModelsConfig parses empty and provider fields and rejects malformed values by path", () => {
  assert.deepEqual(parseModelsConfig("{}"), { providers: {} });
  assert.deepEqual(parseModelsConfig("\ufeff{ // comment\n }"), { providers: {} });
  const config = parseModelsConfig(
    JSON.stringify({
      providers: {
        ollama: {
          baseUrl: "http://localhost:11434/v1",
          api: "openai-completions",
          apiKey: "$OLLAMA_KEY",
          authHeader: true,
          headers: { "X-Team": `\${TEAM}` },
          models: [
            {
              id: "qwen",
              name: "Qwen",
              reasoning: true,
              input: ["text", "image"],
              contextWindow: 32000,
              maxTokens: 4096,
              cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
              thinkingLevelMap: { xhigh: "xhigh", minimal: null },
            },
          ],
          modelOverrides: { "some-model": { contextWindow: 64000, cost: { input: 5 } } },
        },
      },
    }),
  );
  const provider = config.providers.ollama;
  assert.ok(provider);
  assert.equal(provider.baseUrl, "http://localhost:11434/v1");
  assert.equal(provider.api, "openai-completions");
  assert.equal(provider.apiKey, "$OLLAMA_KEY");
  assert.equal(provider.authHeader, true);
  assert.deepEqual(provider.headers, { "X-Team": `\${TEAM}` });
  const model = provider.models?.[0];
  assert.ok(model);
  assert.equal(model.id, "qwen");
  assert.equal(model.reasoning, true);
  assert.deepEqual(model.input, ["text", "image"]);
  assert.equal(model.cost?.input, 1);
  assert.equal(model.thinkingLevelMap?.xhigh, "xhigh");
  assert.equal(model.thinkingLevelMap?.minimal, null);
  assert.equal(provider.modelOverrides?.["some-model"]?.contextWindow, 64000);
  assert.equal(provider.modelOverrides?.["some-model"]?.cost?.input, 5);

  for (const [input, path] of [
    ['{"providers": {"x": {"baseUrl": 42}}}', "providers.x.baseUrl"],
    ['{"providers": {"x": {"models": [{"name": "noid"}]}}}', "providers.x.models[0].id"],
    [
      '{"providers": {"x": {"models": [{"id": "a", "input": ["video"]}]}}}',
      "providers.x.models[0].input[0]",
    ],
    [
      '{"providers": {"x": {"modelOverrides": {"vendor/m": {"contextWindow": 0}}}}}',
      "providers.x.modelOverrides.vendor/m.contextWindow",
    ],
  ] as const) {
    assert.throws(
      () => parseModelsConfig(input),
      (err: unknown) => err instanceof ModelsConfigError && err.path === path,
      path,
    );
  }
});

test("composeProviders adds custom providers with defaults and rejects missing endpoint or unknown api", () => {
  const ids = composeProviders({ providers: {} }, { env: {} }).map((p) => p.id);
  assert.ok(ids.includes("anthropic") && ids.includes("openai"));

  const providers = composeProviders(
    parseModelsConfig(
      JSON.stringify({
        providers: {
          ollama: {
            baseUrl: "http://localhost:11434/v1",
            api: "openai-completions",
            models: [{ id: "local-coder:7b" }],
          },
        },
      }),
    ),
    { env: {} },
  );
  const model = providers
    .find((p) => p.id === "ollama")
    ?.getModels()
    .find((m) => m.id === "local-coder:7b");
  assert.ok(model);
  assert.deepEqual(
    [
      model.api,
      model.baseUrl,
      model.reasoning,
      model.contextWindow,
      model.maxTokens,
      model.provider,
    ],
    ["openai-completions", "http://localhost:11434/v1", false, 200000, 64000, "ollama"],
  );
  assert.deepEqual(model.input, ["text"]);
  assert.equal(model.cost.input, 0);

  const missingEndpoint = parseModelsConfig(
    JSON.stringify({ providers: { broken: { models: [{ id: "x" }] } } }),
  );
  assert.throws(() => composeProviders(missingEndpoint, { env: {} }), ModelsConfigError);
  assert.throws(
    () =>
      composeProviders(
        parseModelsConfig(
          JSON.stringify({
            providers: {
              broken: { baseUrl: "http://x", api: "not-a-real-api", models: [{ id: "x" }] },
            },
          }),
        ),
        { env: {} },
      ),
    /unknown api/,
  );
  assert.throws(
    () =>
      composeProviders(
        parseModelsConfig(
          JSON.stringify({
            providers: {
              radius: {
                oauth: "radius",
                baseUrl: "https://radius.test",
                models: [{ id: "missing-api" }],
              },
            },
          }),
        ),
        { env: {} },
      ),
    ModelsConfigError,
  );
});

test("composeProviders rewrites builtins, replaces models wholesale, merges overrides, limits, and compat", () => {
  const builtin = composeProviders({ providers: {} }, { env: {} })
    .find((p) => p.id === "anthropic")
    ?.getModels()[0];
  assert.ok(builtin);

  const rewritten = composeProviders(
    parseModelsConfig(
      JSON.stringify({
        providers: {
          anthropic: {
            baseUrl: "https://proxy.example.com/v1",
            modelOverrides: {
              "claude-opus-4-6": { contextWindow: 555000, cost: { input: 99 } },
              "not-a-real-model": { contextWindow: 1 },
              [builtin.id]: {
                inputLimits: { images: { maxPerMessage: 3, resize: { jpegQuality: 70 } } },
              },
            },
            models: [
              {
                id: builtin.id,
                api: "anthropic-messages",
                inputLimits: {
                  maxRequestBytes: 10_000_000,
                  images: {
                    maxPerMessage: 5,
                    maxPerRequest: 20,
                    resize: {
                      maxWidth: 1600,
                      maxHeight: 1200,
                      maxBytes: 1_000_000,
                      jpegQuality: 85,
                    },
                  },
                },
              },
            ],
          },
        },
      }),
    ),
    { env: {} },
  )
    .find((p) => p.id === "anthropic")
    ?.getModels();
  assert.ok(rewritten);
  for (const entry of rewritten) assert.equal(entry.baseUrl, "https://proxy.example.com/v1");
  const overridden = rewritten.find((m) => m.id === "claude-opus-4-6");
  assert.equal(overridden?.contextWindow, 555000);
  assert.equal(overridden?.cost.input, 99);
  assert.ok((overridden?.cost.output ?? 0) > 0);
  assert.equal(
    rewritten.find((m) => m.id === "not-a-real-model"),
    undefined,
  );
  const replaced = rewritten.find((m) => m.id === builtin.id);
  assert.ok(replaced);
  assert.equal(replaced.contextWindow, 200000);
  assert.equal(replaced.cost.input, 0);
  assert.deepEqual(replaced.inputLimits, {
    maxRequestBytes: 10_000_000,
    images: {
      maxPerMessage: 3,
      maxPerRequest: 20,
      resize: { maxWidth: 1600, maxHeight: 1200, maxBytes: 1_000_000, jpegQuality: 70 },
    },
  });
  const untouched = rewritten.find((m) => m.id !== builtin.id && m.id !== "claude-opus-4-6");
  assert.ok(untouched && (untouched.contextWindow !== 200000 || untouched.cost.input !== 0));

  const compatModel = composeProviders(
    parseModelsConfig(
      JSON.stringify({
        providers: {
          local: {
            baseUrl: "http://localhost:1/v1",
            api: "openai-completions",
            compat: { supportsStore: false, maxTokensField: "max_tokens" },
            models: [{ id: "m", compat: { supportsStore: true } }],
            modelOverrides: { m: { contextWindow: 8192 } },
          },
        },
      }),
    ),
    { env: {} },
  )
    .find((p) => p.id === "local")
    ?.getModels()[0];
  assert.equal(compatModel?.contextWindow, 8192);
  assert.deepEqual(compatModel?.compat, { supportsStore: true, maxTokensField: "max_tokens" });
});

test("ModelRuntime auth resolution covers config key, $ENV, env fallback, and stored precedence", async () => {
  await withTempDir(async (dir) => {
    const configRuntime = await runtimeFor(join(dir, "config"), {
      ollama: {
        baseUrl: "http://localhost:11434/v1",
        api: "openai-completions",
        apiKey: "test-key",
        models: [{ id: "qwen" }],
      },
    });
    const configAuth = await authFor(configRuntime, "ollama", "qwen");
    assert.equal(configAuth?.auth.apiKey, "test-key");
    assert.equal(configAuth?.source, "models.json");

    const envRuntime = await runtimeFor(
      join(dir, "envinterp"),
      {
        proxy: {
          baseUrl: "http://localhost:9999/v1",
          api: "openai-completions",
          apiKey: `Bearer-\${PROXY_KEY}`,
          models: [{ id: "m" }],
        },
      },
      { PROXY_KEY: "secret" },
    );
    assert.equal((await authFor(envRuntime, "proxy", "m"))?.auth.apiKey, "Bearer-secret");
    const missingRuntime = await ModelRuntime.open({ dir: join(dir, "envinterp"), env: {} });
    assert.equal(await authFor(missingRuntime, "proxy", "m"), undefined);

    const fallback = await ModelRuntime.open({
      dir: join(dir, "fallback"),
      env: { ANTHROPIC_API_KEY: "sk-env-only" },
    });
    const fallbackAuth = await authFor(fallback, "anthropic");
    assert.equal(fallbackAuth?.auth.apiKey, "sk-env-only");
    assert.equal(fallbackAuth?.source, "ANTHROPIC_API_KEY");
    assert.equal(
      await authFor(await ModelRuntime.open({ dir: join(dir, "fallback"), env: {} }), "anthropic"),
      undefined,
    );

    const precedence = await runtimeFor(
      join(dir, "precedence"),
      { anthropic: { apiKey: "sk-config" } },
      { ANTHROPIC_API_KEY: "sk-env" },
    );
    assert.equal((await authFor(precedence, "anthropic"))?.auth.apiKey, "sk-config");
    await precedence.credentials.modify("anthropic", async () => ({
      type: "api_key",
      key: "sk-stored",
    }));
    assert.equal((await authFor(precedence, "anthropic"))?.auth.apiKey, "sk-stored");
    await precedence.credentials.delete("anthropic");
    assert.equal((await authFor(precedence, "anthropic"))?.auth.apiKey, "sk-config");

    const strictRuntime = await runtimeFor(join(dir, "strict"), {
      local: {
        baseUrl: "http://localhost:1/v1",
        api: "openai-completions",
        apiKey: "local-key",
        headers: { "X-Required": "$MISSING_HEADER" },
        models: [{ id: "m" }],
      },
    });
    await assert.rejects(authFor(strictRuntime, "local", "m"), /X-Required.*MISSING_HEADER/);
  });
});

test("ModelRuntime resolveChoice clamps unsupported thinking levels", async () => {
  await withTempDir(async (dir) => {
    const runtime = await runtimeFor(join(dir, "choice"), {
      local: {
        baseUrl: "http://localhost:1/v1",
        api: "openai-completions",
        models: [
          { id: "plain" },
          { id: "thinker", reasoning: true, thinkingLevelMap: { minimal: null } },
        ],
      },
    });
    assert.equal(
      runtime.resolveChoice({ provider: "local", modelId: "plain", thinkingLevel: "high" })
        ?.thinkingLevel,
      "off",
    );
    assert.equal(
      runtime.resolveChoice({ provider: "local", modelId: "thinker", thinkingLevel: "minimal" })
        ?.thinkingLevel,
      "low",
    );
    assert.equal(
      runtime.resolveChoice({ provider: "local", modelId: "thinker", thinkingLevel: "high" })
        ?.thinkingLevel,
      "high",
    );
    assert.equal(runtime.resolveChoice({ provider: "local", modelId: "missing" }), undefined);
  });
});

test("AuthStorage persists Pi auth.json credentials and throws on corrupt or invalid files", async () => {
  await withTempDir(async (dir) => {
    const storage = new AuthStorage(join(dir, "auth.json"));
    assert.equal(await storage.read("anthropic"), undefined);
    const written = await storage.modify("anthropic", async (current) => {
      assert.equal(current, undefined);
      return { type: "api_key", key: "sk-test" };
    });
    assert.deepEqual(written, { type: "api_key", key: "sk-test" });
    assert.deepEqual(JSON.parse(await readFile(join(dir, "auth.json"), "utf8")), {
      anthropic: { type: "api_key", key: "sk-test" },
    });
    assert.deepEqual(await storage.read("anthropic"), { type: "api_key", key: "sk-test" });
    assert.deepEqual(await storage.list(), [{ providerId: "anthropic", type: "api_key" }]);
    assert.deepEqual(await storage.modify("anthropic", async () => undefined), {
      type: "api_key",
      key: "sk-test",
    });
    await storage.delete("anthropic");
    assert.equal(await storage.read("anthropic"), undefined);
    await storage.delete("anthropic");

    await writeFile(join(dir, "auth.json"), "not json {{{");
    const corrupt = new AuthStorage(join(dir, "auth.json"));
    await assert.rejects(corrupt.read("x"), /Failed to read auth\.json/);
    await assert.rejects(corrupt.list(), /Failed to read auth\.json/);
    await assert.rejects(
      corrupt.modify("x", async () => ({ type: "api_key", key: "k" })),
      /Failed to read auth\.json/,
    );
    assert.ok((await readFile(join(dir, "auth.json"), "utf8")).length > 0);

    await writeFile(join(dir, "auth.json"), JSON.stringify({ bad: { type: "oauth", access: 1 } }));
    await assert.rejects(
      new AuthStorage(join(dir, "auth.json")).read("bad"),
      /Invalid auth\.json credential/,
    );
  });
});

test("AuthStorage resolves $ENV and !command credentials, merges env precedence, and ModelRuntime passes base env", async () => {
  await withTempDir(async (dir) => {
    await writeFile(
      join(dir, "auth.json"),
      JSON.stringify({
        p: { type: "api_key", key: "$STORED_KEY", env: { STORED_KEY: "resolved-key" } },
        cmd: { type: "api_key", key: "!echo secret" },
        merged: {
          type: "api_key",
          key: "$BASE_KEY-$OVERRIDE_KEY",
          env: { OVERRIDE_KEY: "credential" },
        },
      }),
    );
    const storage = new AuthStorage(join(dir, "auth.json"), {
      BASE_KEY: "base",
      OVERRIDE_KEY: "base",
    });
    const resolved = await storage.read("p");
    assert.equal(resolved?.type === "api_key" ? resolved.key : undefined, "resolved-key");
    const command = await storage.read("cmd");
    assert.equal(command?.type === "api_key" ? command.key : undefined, "secret");
    const merged = await storage.read("merged");
    assert.equal(merged?.type === "api_key" ? merged.key : undefined, "base-credential");

    const runtimeDir = join(dir, "runtime");
    await mkdir(runtimeDir, { recursive: true });
    await writeFile(
      join(runtimeDir, "auth.json"),
      JSON.stringify({
        anthropic: {
          type: "api_key",
          key: "$RUNTIME_STORED_KEY",
          env: { CLOUDFLARE_ACCOUNT_ID: "account-id" },
        },
      }),
    );
    const runtime = await ModelRuntime.open({
      dir: runtimeDir,
      env: { RUNTIME_STORED_KEY: "sk-runtime" },
    });
    assert.equal((await authFor(runtime, "anthropic"))?.auth.apiKey, "sk-runtime");
  });
});

test("AuthStorage credential changes invalidate cached !command values", async () => {
  await withTempDir(async (dir) => {
    const command = `"${process.execPath}" -e "console.log(process.hrtime.bigint().toString())"`;
    await writeFile(
      join(dir, "auth.json"),
      JSON.stringify({ dynamic: { type: "api_key", key: `!${command}` } }),
    );
    const storage = new AuthStorage(join(dir, "auth.json"));
    const keyOf = async () => {
      const value = await storage.read("dynamic");
      return value?.type === "api_key" ? value.key : undefined;
    };
    const first = await keyOf();
    assert.equal(await keyOf(), first);
    await storage.modify("other", async () => ({ type: "api_key", key: "saved" }));
    const third = await keyOf();
    assert.notEqual(third, first);
    await storage.delete("other");
    assert.notEqual(await keyOf(), third);
  });
});

test("custom providers support header-only auth on openai-completions, openai-responses, and anthropic-messages", async () => {
  await withTempDir(async (dir) => {
    const providers = {
      hdrOpenai: {
        baseUrl: "http://127.0.0.1:1/v1",
        api: "openai-completions",
        headers: { Authorization: "Bearer $TOKEN", "X-Team": "alpha" },
        models: [{ id: "gpt-custom", headers: { "X-Model-Header": "model-$TOKEN" } }],
      },
      hdrAnthropic: {
        baseUrl: "http://127.0.0.1:1",
        api: "anthropic-messages",
        headers: { "x-api-key": "sk-ant-test" },
        models: [{ id: "claude-custom" }],
      },
      hdrGateway: {
        baseUrl: "http://127.0.0.1:1/v1",
        api: "openai-responses",
        headers: { "cf-aig-authorization": "Bearer cf-secret" },
        models: [{ id: "resp-custom" }],
      },
      geminiProxy: {
        baseUrl: "http://127.0.0.1:1/v1beta",
        api: "google-generative-ai",
        headers: { "x-goog-api-key": "$GEMINI_PROXY_KEY" },
        models: [{ id: "gemini-custom" }],
      },
    };
    const missing = await runtimeFor(join(dir, "hdrmissing"), providers);
    assert.equal(await missing.models().checkAuth("hdrOpenai"), undefined);
    assert.equal((await missing.getAuthSummary("hdrOpenai")).configured, false);
    assert.equal((await missing.models().getAvailable("hdrOpenai")).length, 0);

    assert.equal(await missing.models().checkAuth("geminiProxy"), undefined);
    const runtime = await runtimeFor(join(dir, "hdr"), providers, {
      TOKEN: "hdr-secret",
      GEMINI_PROXY_KEY: "goog-secret-key",
    });
    for (const provider of ["hdrOpenai", "hdrAnthropic", "hdrGateway", "geminiProxy"]) {
      assert.deepEqual(await runtime.models().checkAuth(provider), {
        type: "api_key",
        source: "models.json",
      });
    }
    const openaiModel = runtime.resolveModel({ provider: "hdrOpenai", modelId: "gpt-custom" });
    const anthropicModel = runtime.resolveModel({
      provider: "hdrAnthropic",
      modelId: "claude-custom",
    });
    assert.ok(openaiModel && anthropicModel);
    const openaiAuth = await runtime.models().getAuth(openaiModel);
    assert.equal(openaiAuth?.source, "models.json");
    assert.equal(openaiAuth?.auth.apiKey, undefined);
    assert.deepEqual(openaiAuth?.auth.headers, {
      Authorization: "Bearer hdr-secret",
      "X-Team": "alpha",
    });
    const summary = await runtime.getAuthSummary("hdrOpenai");
    assert.deepEqual(
      [summary.configured, summary.source, summary.type, summary.preview],
      [true, "models.json", "api_key", "hdr-...cret"],
    );
    const googSummary = await runtime.getAuthSummary("geminiProxy");
    assert.equal(googSummary.configured, true);
    assert.equal(googSummary.preview, "goog...-key");

    const openaiCaptured: Array<Record<string, string>> = [];
    const openaiRes = await runtime.models().complete(openaiModel, userMessage("hi"), {
      fetch: sseFetch(openaiCaptured, openAiSse("gpt-custom", "ok-openai")),
    });
    assert.equal(openaiRes.stopReason, "stop");
    const openaiHeaders = lowerHeaders(openaiCaptured[0] ?? {});
    assert.equal(openaiHeaders.get("authorization"), "Bearer hdr-secret");
    assert.equal(openaiHeaders.get("x-team"), "alpha");
    assert.equal(openaiHeaders.get("x-model-header"), "model-hdr-secret");

    const anthropicAuth = await runtime.models().getAuth(anthropicModel);
    assert.deepEqual(anthropicAuth?.auth.headers, { "x-api-key": "sk-ant-test" });
  });
});

test("composeProviders rejects authHeader: true on unsupported APIs and ModelRuntime degrades with diagnostic", async () => {
  for (const [providerId, config] of [
    [
      "customGoogle",
      {
        baseUrl: "http://localhost:1/v1beta",
        api: "google-generative-ai",
        apiKey: "k",
        authHeader: true,
        models: [{ id: "gemini-custom" }],
      },
    ],
    [
      "customAzure",
      {
        baseUrl: "http://localhost:1/openai/v1",
        api: "azure-openai-responses",
        apiKey: "k",
        authHeader: true,
        models: [{ id: "gpt-azure" }],
      },
    ],
    ["google", { apiKey: "k", authHeader: true }],
  ] as const) {
    const path = `providers.${providerId}.authHeader`;
    assert.throws(
      () =>
        composeProviders(
          parseModelsConfig(JSON.stringify({ providers: { [providerId]: config } })),
          { env: {} },
        ),
      (error: unknown) => error instanceof ModelsConfigError && error.path === path,
    );
    await withTempDir(async (dir) => {
      const runtime = await runtimeFor(dir, { [providerId]: config });
      assert.deepEqual(runtime.config(), { providers: {} });
      assert.ok(runtime.configDiagnostics().some((diag) => diag.path === path));
      await assert.rejects(
        ModelRuntime.open({ dir, env: {}, strict: true }),
        (error: unknown) => error instanceof ModelsConfigError && error.path === path,
      );
    });
  }
});

test("custom providers wrap ApiKeyAuth once without double-executing commands or headers", async () => {
  await withTempDir(async (dir) => {
    const keyHitsFile = join(dir, "key-hits.txt");
    const headerHitsFile = join(dir, "header-hits.txt");
    const keyScript = join(dir, "key-cmd.cjs");
    const headerScript = join(dir, "header-cmd.cjs");
    await writeFile(
      keyScript,
      [
        'const fs = require("node:fs");',
        `fs.appendFileSync(${JSON.stringify(keyHitsFile)}, "hit\\n");`,
        'if (process.argv[2] === "emit") console.log("cmd-secret");',
      ].join("\n"),
    );
    await writeFile(
      headerScript,
      [
        'const fs = require("node:fs");',
        `fs.appendFileSync(${JSON.stringify(headerHitsFile)}, "hit\\n");`,
        'console.log("hdr-secret");',
      ].join("\n"),
    );
    const runtime = await runtimeFor(join(dir, "wrap"), {
      local: {
        baseUrl: "http://127.0.0.1:1/v1",
        api: "openai-completions",
        apiKey: `!"${process.execPath}" "${keyScript}" empty`,
        headers: { "X-Custom-Auth": `!"${process.execPath}" "${headerScript}"` },
        models: [{ id: "m" }],
      },
    });
    assert.equal(await authFor(runtime, "local", "m"), undefined);
    assert.equal((await readFile(keyHitsFile, "utf8")).trim().split("\n").length, 1);

    await runtime.credentials.modify("local", async () => ({
      type: "api_key",
      key: "stored-secret",
    }));
    const auth = await authFor(runtime, "local", "m");
    assert.equal(auth?.auth.apiKey, "stored-secret");
    assert.equal(auth?.auth.headers?.["X-Custom-Auth"], "hdr-secret");
    assert.equal((await readFile(headerHitsFile, "utf8")).trim().split("\n").length, 1);
  });
});

test("provider models refresh after catalog hydrate replaces memoized models", async () => {
  await withTempDir(async (dir) => {
    const runtime = await runtimeFor(join(dir, "radius"), {
      radius: { oauth: "radius", baseUrl: "https://radius.test", compat: { customFlag: true } },
    });
    const radius = runtime.models().getProvider("radius");
    assert.ok(radius);
    const before = radius.getModels();
    assert.equal(before, radius.getModels());
    await runtime.modelsStore.write("radius", {
      models: [modelForStore("radius", "refreshed-radius-model")],
      checkedAt: Date.now(),
    });
    await runtime.hydrateStoredCatalogs();
    const after = radius.getModels();
    assert.notEqual(after, before);
    assert.equal(after, radius.getModels());
    assert.equal(after.length, 1);
    assert.equal(after[0]?.id, "refreshed-radius-model");
    assert.deepEqual(after[0]?.compat, { customFlag: true });
  });
});

test("ModelRuntime.getAuthSummary does not re-execute !command apiKey", async () => {
  await withTempDir(async (dir) => {
    const hitsFile = join(dir, "summary-hits.txt");
    const script = join(dir, "summary-cmd.cjs");
    await writeFile(
      script,
      [
        'const fs = require("node:fs");',
        `fs.appendFileSync(${JSON.stringify(hitsFile)}, "hit\\n");`,
        'console.log("sk-command-secret-1234");',
      ].join("\n"),
    );
    const runtime = await runtimeFor(join(dir, "cmdsummary"), {
      local: {
        baseUrl: "http://127.0.0.1:1/v1",
        api: "openai-completions",
        apiKey: `!"${process.execPath}" "${script}"`,
        authHeader: true,
        models: [{ id: "m" }],
      },
    });
    const summary = await runtime.getAuthSummary("local");
    assert.deepEqual(
      [summary.configured, summary.source, summary.preview],
      [true, "models.json", "sk-c...1234"],
    );
    assert.equal((await readFile(hitsFile, "utf8")).trim().split("\n").length, 1);
  });
});

test("ModelRuntime isolates broken custom providers from healthy custom providers", async () => {
  await withTempDir(async (dir) => {
    const mixed = {
      healthy: {
        baseUrl: "http://localhost:11434/v1",
        api: "openai-completions",
        models: [{ id: "qwen" }],
      },
      badSchema: { baseUrl: 42, api: "openai-completions", models: [{ id: "broken-schema" }] },
      badApi: {
        baseUrl: "http://localhost:1/v1",
        api: "not-a-real-api",
        models: [{ id: "broken-api" }],
      },
      badAuthHeader: {
        baseUrl: "http://localhost:1/v1beta",
        api: "google-generative-ai",
        apiKey: "k",
        authHeader: true,
        models: [{ id: "broken-auth" }],
      },
    };
    const runtime = await runtimeFor(dir, mixed);
    const assertIsolated = (rt: ModelRuntime) => {
      assert.ok(rt.resolveModel({ provider: "healthy", modelId: "qwen" }));
      assert.ok(rt.models().getModel("healthy", "qwen"));
      assert.deepEqual(Object.keys(rt.config().providers), ["healthy"]);
      for (const provider of ["badSchema", "badApi", "badAuthHeader"]) {
        assert.equal(rt.models().getProvider(provider), undefined);
      }
      const diagnostics = rt.configDiagnostics();
      assert.equal(diagnostics.length, 3);
      assert.ok(diagnostics.some((d) => d.path === "providers.badSchema.baseUrl"));
      assert.ok(
        diagnostics.some((d) => d.path === "providers.badApi" && /unknown api/.test(d.message)),
      );
      assert.ok(diagnostics.some((d) => d.path === "providers.badAuthHeader.authHeader"));
    };
    assertIsolated(runtime);
    await assert.rejects(ModelRuntime.open({ dir, env: {}, strict: true }), ModelsConfigError);
  });
});

test("ModelRuntime falls back broken built-in overrides to unmodified built-in while keeping healthy custom providers", async () => {
  const baseline = composeProviders({ providers: {} }, { env: {} });
  const baselineGoogle = baseline.find((p) => p.id === "google")?.getModels()[0];
  const baselineAnthropic = baseline.find((p) => p.id === "anthropic")?.getModels()[0];
  assert.ok(baselineGoogle && baselineAnthropic);

  await withTempDir(async (dir) => {
    const runtime = await runtimeFor(dir, {
      google: { baseUrl: "https://broken-google.example", apiKey: "k", authHeader: true },
      anthropic: { baseUrl: 123 },
      ollama: {
        baseUrl: "http://localhost:11434/v1",
        api: "openai-completions",
        models: [{ id: "llama3" }],
      },
    });
    assert.ok(runtime.resolveModel({ provider: "ollama", modelId: "llama3" }));
    assert.deepEqual(Object.keys(runtime.config().providers), ["ollama"]);
    const googleModel = runtime.resolveModel({ provider: "google", modelId: baselineGoogle.id });
    assert.equal(googleModel?.baseUrl, baselineGoogle.baseUrl);
    assert.notEqual(googleModel?.baseUrl, "https://broken-google.example");
    assert.equal(
      runtime.resolveModel({ provider: "anthropic", modelId: baselineAnthropic.id })?.baseUrl,
      baselineAnthropic.baseUrl,
    );
    const diagnostics = runtime.configDiagnostics();
    assert.equal(diagnostics.length, 2);
    assert.ok(diagnostics.some((d) => d.path === "providers.anthropic.baseUrl"));
    assert.ok(diagnostics.some((d) => d.path === "providers.google.authHeader"));
  });
});

test("ModelRuntime.reload() preserves healthy state transactionally on invalid JSON, strict errors, and hydration failures", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "models.json");
    const providerConfig = (port: number, modelId: string) => ({
      baseUrl: `http://localhost:${port}/v1`,
      api: "openai-completions",
      models: [{ id: modelId }],
    });
    const writeProviders = async (providers: Record<string, unknown>) => {
      await writeFile(file, JSON.stringify({ providers }));
    };
    await writeProviders({ p1: providerConfig(1, "m1") });
    const runtime = await ModelRuntime.open({ dir, env: {} });
    assert.ok(runtime.resolveModel({ provider: "p1", modelId: "m1" }));
    assert.deepEqual(runtime.configDiagnostics(), []);

    await writeFile(file, '{\n  "providers": { bad json\n}');
    await runtime.reload();
    assert.ok(runtime.resolveModel({ provider: "p1", modelId: "m1" }));
    assert.deepEqual(Object.keys(runtime.config().providers), ["p1"]);
    assert.equal(runtime.configDiagnostics().length, 1);
    assert.match(runtime.configDiagnostics()[0]?.message ?? "", /invalid JSON/);
    assert.ok(runtime.configDiagnostics()[0]?.line);
    await assert.rejects(runtime.reload({ strict: true }), ModelsConfigError);
    assert.ok(runtime.resolveModel({ provider: "p1", modelId: "m1" }));

    await writeFile(file, JSON.stringify({ providers: [] }));
    await runtime.reload();
    assert.ok(runtime.resolveModel({ provider: "p1", modelId: "m1" }));
    assert.equal(runtime.configDiagnostics()[0]?.path, "providers");

    await writeProviders({ p2: providerConfig(2, "m2") });
    await runtime.reload();
    assert.deepEqual(runtime.configDiagnostics(), []);
    assert.equal(runtime.resolveModel({ provider: "p1", modelId: "m1" }), undefined);
    assert.ok(runtime.resolveModel({ provider: "p2", modelId: "m2" }));

    await writeProviders({ p3: providerConfig(3, "m3") });
    const originalHydrate = runtime.hydrateStoredCatalogs.bind(runtime);
    let releaseHydrate!: () => void;
    const hydrateGate = new Promise<void>((resolve) => {
      releaseHydrate = resolve;
    });
    let hydrateEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      hydrateEntered = resolve;
    });
    runtime.hydrateStoredCatalogs = async () => {
      hydrateEntered();
      await hydrateGate;
      throw new Error("simulated store corruption");
    };
    const failingReload = runtime.reload();
    await enteredPromise;
    assert.ok(runtime.resolveModel({ provider: "p2", modelId: "m2" }));
    assert.equal(runtime.resolveModel({ provider: "p3", modelId: "m3" }), undefined);
    releaseHydrate();
    await assert.rejects(failingReload, /simulated store corruption/);
    assert.ok(runtime.resolveModel({ provider: "p2", modelId: "m2" }));
    assert.deepEqual(Object.keys(runtime.config().providers), ["p2"]);

    runtime.hydrateStoredCatalogs = originalHydrate;
    await runtime.reload({ strict: true });
    assert.ok(runtime.resolveModel({ provider: "p3", modelId: "m3" }));
    assert.deepEqual(runtime.configDiagnostics(), []);

    await writeProviders({
      broken: { baseUrl: "http://localhost:4/v1", api: "bad-api", models: [{ id: "m4" }] },
    });
    await assert.rejects(runtime.reload({ strict: true }), ModelsConfigError);
    assert.ok(runtime.resolveModel({ provider: "p3", modelId: "m3" }));
    assert.deepEqual(Object.keys(runtime.config().providers), ["p3"]);
    assert.deepEqual(runtime.configDiagnostics(), []);
  });
});

test("ModelRuntime.applyPreparedConfig reuses prepared providers without re-reading models.json and hydrates stored catalogs", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "models.json");
    await writeFile(file, JSON.stringify({ providers: {} }));
    const runtime = await ModelRuntime.open({ dir, env: {} });
    const prepared = await writeModelsJsonFile(file, {
      providers: {
        imported: {
          baseUrl: "http://localhost:2/v1",
          api: "openai-completions",
          models: [{ id: "m2" }],
        },
      },
    });
    await writeFile(file, '{"providers": {"broken": ');
    await runtime.applyPreparedConfig(prepared);
    const importedProvider = runtime.models().getProvider("imported");
    assert.ok(importedProvider);
    assert.equal(
      importedProvider,
      prepared.providers.find((provider) => provider.id === "imported"),
    );
    assert.deepEqual(Object.keys(runtime.config().providers), ["imported"]);
    assert.deepEqual(runtime.configDiagnostics(), []);
    assert.ok(runtime.resolveModel({ provider: "imported", modelId: "m2" }));

    await runtime.modelsStore.write("radius", {
      models: [modelForStore("radius", "stored-radius")],
      checkedAt: Date.now(),
    });
    const radiusPrepared = prepareModelsConfig(
      parseModelsConfig(
        JSON.stringify({
          providers: { radius: { oauth: "radius", baseUrl: "https://radius.test" } },
        }),
      ),
      { env: {} },
    );
    await runtime.applyPreparedConfig(radiusPrepared);
    assert.equal(
      runtime.models().getProvider("radius"),
      radiusPrepared.providers.find((provider) => provider.id === "radius"),
    );
    assert.ok(runtime.resolveModel({ provider: "radius", modelId: "stored-radius" }));
  });
});

test("model edits share the runtime queue and environment without reloading the file", async () => {
  await withTempDir(async (dir) => {
    const runtime = await runtimeFor(dir, {}, { LOCAL_KEY: "local-value" });
    runtime.reload = async () => {
      throw new Error("Unexpected reload");
    };
    const local = upsertProviderConfig("local", {
      baseUrl: "http://localhost:9/v1",
      api: "openai-completions",
      apiKey: "$LOCAL_KEY",
    });
    const [, imported] = await Promise.all([
      runtime.editConfig(local),
      runtime.editConfig(importCustomModels("local", [{ id: "m" }])),
    ]);
    assert.equal(imported, 1);
    assert.equal((await authFor(runtime, "local", "m"))?.auth.apiKey, "local-value");
    assert.deepEqual(
      parseModelsConfig(await readFile(join(dir, "models.json"), "utf8")),
      runtime.config(),
    );
  });
});

test("writeModelsJsonFile prepares providers with the supplied environment for runtime reuse", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "models.json");
    await writeFile(file, JSON.stringify({ providers: {} }));
    const runtime = await ModelRuntime.open({ dir, env: {} });
    const prepared = await writeModelsJsonFile(
      file,
      {
        providers: {
          local: {
            baseUrl: "http://localhost:9/v1",
            api: "openai-completions",
            apiKey: "$IMPORT_KEY",
            models: [{ id: "m" }],
          },
        },
      },
      { env: { IMPORT_KEY: "import-secret" } },
    );
    await runtime.applyPreparedConfig(prepared);
    assert.equal((await authFor(runtime, "local", "m"))?.auth.apiKey, "import-secret");
  });
});

test("ModelRuntime.applyPreparedConfig preserves previous state when catalog hydration fails", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "models.json"), JSON.stringify({ providers: {} }));
    const runtime = await ModelRuntime.open({ dir, env: {} });
    const firstPrepared = prepareModelsConfig(
      parseModelsConfig(
        JSON.stringify({
          providers: {
            p1: {
              baseUrl: "http://localhost:1/v1",
              api: "openai-completions",
              models: [{ id: "m1" }],
            },
          },
        }),
      ),
      { env: {} },
    );
    await runtime.applyPreparedConfig(firstPrepared);
    const firstProvider = runtime.models().getProvider("p1");
    assert.ok(firstProvider);

    const nextPrepared = prepareModelsConfig(
      parseModelsConfig(
        JSON.stringify({
          providers: {
            p2: {
              baseUrl: "http://localhost:2/v1",
              api: "openai-completions",
              models: [{ id: "m2" }],
            },
          },
        }),
      ),
      { env: {} },
    );
    const originalHydrate = runtime.hydrateStoredCatalogs.bind(runtime);
    runtime.hydrateStoredCatalogs = async () => {
      throw new Error("simulated hydration failure");
    };
    await assert.rejects(runtime.applyPreparedConfig(nextPrepared), /simulated hydration failure/);
    assert.equal(runtime.models().getProvider("p1"), firstProvider);
    assert.deepEqual(Object.keys(runtime.config().providers), ["p1"]);
    assert.deepEqual(runtime.configDiagnostics(), []);

    runtime.hydrateStoredCatalogs = originalHydrate;
    await runtime.applyPreparedConfig(nextPrepared);
    assert.ok(runtime.resolveModel({ provider: "p2", modelId: "m2" }));
    assert.equal(runtime.models().getProvider("p1"), undefined);
  });
});

test("resolveProviderAuthHeaders and withConfigHeaders translate authHeader and merge headers case-insensitively", () => {
  assert.deepEqual(
    resolveProviderAuthHeaders({ headers: { "X-Env": "$TOKEN" } }, { TOKEN: "abc" }),
    {
      "X-Env": "abc",
    },
  );
  const translated = withConfigHeaders(
    { apiKey: "sk-123", headers: { authorization: "old", "X-Keep": "1" } },
    { authHeader: true, headers: { "X-Config": "$VAL" } },
    { VAL: "cfg" },
  );
  assert.equal(translated.apiKey, undefined);
  assert.deepEqual(translated.headers, {
    "X-Keep": "1",
    "X-Config": "cfg",
    Authorization: "Bearer sk-123",
  });
});

function configFromMap(map: ThinkingLevelMap | undefined): ThinkingLevelConfig {
  return decodeThinkingLevelConfig(map);
}

test("decodeThinkingLevelConfig covers inheritance and treats extended levels as opt-in", () => {
  const effective = {
    off: null,
    minimal: "min",
    low: "low",
    medium: null,
    high: "xhigh",
    xhigh: "xhigh",
    max: "ultimate",
  } satisfies ThinkingLevelMap;
  const decoded = decodeThinkingLevelConfig(
    effective,
    { off: null, low: "low" },
    { minimal: "min", high: "xhigh", max: "ultimate" },
  );
  assert.deepEqual(decoded.off, { enabled: false, inherited: true });
  assert.deepEqual(decoded.minimal, { enabled: true, mappedTo: "min", inherited: false });
  assert.deepEqual(decoded.low, { enabled: true, inherited: true });
  assert.deepEqual(decoded.medium, { enabled: false, inherited: true });
  assert.deepEqual(decoded.high, { enabled: true, mappedTo: "xhigh", inherited: false });
  assert.deepEqual(decoded.xhigh, { enabled: true, inherited: true });
  assert.deepEqual(decoded.max, { enabled: true, mappedTo: "ultimate", inherited: false });

  const optIn = configFromMap({ xhigh: null, max: "max" });
  assert.equal(optIn.off.enabled, true);
  assert.equal(optIn.minimal.enabled, true);
  assert.equal(optIn.xhigh.enabled, false);
  assert.equal(optIn.max.enabled, true);
  assert.equal(optIn.max.mappedTo, undefined);
});

test("encodeThinkingLevelConfig emits minimal maps, reverses builtin nulls, and never encodes OpenAI off literally", () => {
  const config = configFromMap(undefined);
  assert.equal(encodeThinkingLevelConfig(config), undefined);
  config.xhigh = { enabled: true };
  config.max = { enabled: true, mappedTo: "  ultimate  " };
  config.off = { enabled: false };
  config.low = { enabled: true, mappedTo: " custom-low " };
  assert.deepEqual(encodeThinkingLevelConfig(config), {
    off: null,
    low: "custom-low",
    xhigh: "xhigh",
    max: "ultimate",
  });

  const builtin = {
    off: null,
    minimal: null,
    low: "low",
    medium: "custom",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  } satisfies ThinkingLevelMap;
  const reversed = decodeThinkingLevelConfig(builtin, builtin, builtin);
  assert.equal(encodeThinkingLevelConfig(reversed, { builtinMap: builtin }), undefined);
  reversed.off = { enabled: true };
  reversed.minimal = { enabled: true };
  reversed.low = { enabled: false };
  reversed.medium = { enabled: true };
  reversed.high = { enabled: true, mappedTo: "xhigh" };
  reversed.xhigh = { enabled: false };
  reversed.max = { enabled: true };
  assert.deepEqual(encodeThinkingLevelConfig(reversed, { builtinMap: builtin }), {
    off: "",
    minimal: "minimal",
    low: null,
    medium: "medium",
    high: "xhigh",
    xhigh: null,
  });

  for (const api of ["openai-responses", "azure-openai-responses", "openai-codex-responses"]) {
    const openAi = configFromMap({ off: null });
    openAi.off = { enabled: true };
    assert.deepEqual(encodeThinkingLevelConfig(openAi, { builtinMap: { off: null }, api }), {
      off: "none",
    });
    openAi.off = { enabled: true, mappedTo: "off" };
    assert.deepEqual(encodeThinkingLevelConfig(openAi, { api }), { off: "none" });
  }
  const anthropic = configFromMap({ off: null });
  anthropic.off = { enabled: true };
  assert.deepEqual(
    encodeThinkingLevelConfig(anthropic, { builtinMap: { off: null }, api: "anthropic-messages" }),
    {
      off: "",
    },
  );
});

test("off empty sentinel clears builtin nulls and encode/compose/decode round-trips", async () => {
  assert.deepEqual(normalizeThinkingLevelMapForRuntime({ off: null, high: "high" }, { off: "" }), {
    high: "high",
  });
  await withTempDir(async (dir) => {
    const runtime = await runtimeFor(join(dir, "thinking"), {
      local: {
        baseUrl: "http://localhost:1/v1",
        api: "openai-completions",
        models: [{ id: "m", reasoning: true, thinkingLevelMap: { off: null } }],
        modelOverrides: { m: { thinkingLevelMap: { off: "" } } },
      },
    });
    const model = runtime.resolveModel({ provider: "local", modelId: "m" });
    assert.ok(model);
    assert.equal(model.thinkingLevelMap?.off, undefined);
  });

  const builtin = {
    off: null,
    minimal: "min",
    low: null,
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
  } satisfies ThinkingLevelMap;
  const desired = decodeThinkingLevelConfig(builtin);
  desired.off = { enabled: true };
  desired.minimal = { enabled: true };
  desired.low = { enabled: true, mappedTo: "custom-low" };
  desired.medium = { enabled: false };
  desired.high = { enabled: true };
  desired.xhigh = { enabled: true, mappedTo: "extreme" };
  desired.max = { enabled: true };
  const override = encodeThinkingLevelConfig(desired, {
    builtinMap: builtin,
    api: "anthropic-messages",
  });
  assert.deepEqual(
    decodeThinkingLevelConfig(normalizeThinkingLevelMapForRuntime(builtin, override)),
    desired,
  );
});
