import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createModels, fauxProvider, type Models, type Provider } from "@earendil-works/pi-ai";
import {
  getBuiltinProviderIds,
  getBuiltinProviderInfo,
  type ModelRuntime,
} from "@eevee/agent/models";
import { REDACTED_SECRET, type ThinkingLevelConfig } from "@eevee/protocol";
import { EeveeApiError, EeveeClient } from "@eevee/protocol/client";
import { Engine } from "../src/engine.ts";
import type { ProviderDeps } from "../src/engine-providers.ts";
import { getProviderDetail } from "../src/engine-providers-read.ts";
import { startEngineHttpServer } from "../src/http.ts";
import { startTestEngine, type TestEngineContext, withTempDir } from "./helpers.ts";

let shared: TestEngineContext;
before(async () => {
  shared = await startTestEngine({ faux: false, env: { ENV_API_KEY: "resolved-from-env-secret" } });
});
after(async () => {
  await shared.close();
});

function thinkingLevels(overrides: Partial<ThinkingLevelConfig> = {}): ThinkingLevelConfig {
  const off = {
    off: { enabled: false },
    minimal: { enabled: false },
    low: { enabled: false },
    medium: { enabled: false },
    high: { enabled: false },
    xhigh: { enabled: false },
    max: { enabled: false },
  } as ThinkingLevelConfig;
  return { ...off, ...overrides };
}

async function withEngine(
  run: (context: { client: EeveeClient; engine: Engine; dir: string }) => Promise<void>,
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<void> {
  await withTempDir(async (dir) => {
    const engine = await Engine.open({ dataDir: dir, env, userHomeDir: null });
    const server = await startEngineHttpServer(engine, { port: 0, webDistDir: false });
    try {
      await run({ client: new EeveeClient({ baseUrl: server.url }), engine, dir });
    } finally {
      await server.close();
      await engine.close();
    }
  });
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

function builtinProviderWithModels(): { providerId: string; modelId: string } {
  const providerId = getBuiltinProviderIds().find(
    (id) => (getBuiltinProviderInfo(id)?.models.length ?? 0) > 0,
  );
  assert.ok(providerId);
  const modelId = getBuiltinProviderInfo(providerId)?.models[0]?.id;
  assert.ok(modelId);
  return { providerId, modelId };
}

test("custom provider HTTP CRUD redacts secrets, round-trips thinking levels, and decodes slash model ids", async () => {
  const { client, home: dir } = shared;
  assert.ok((await client.getProviderCatalog()).providers.length > 0);

  const created = await client.createProvider({
    id: "custom",
    name: "Custom Provider",
    baseUrl: "http://127.0.0.1:1/v1",
    api: "openai-responses",
    apiKey: "literal-secret",
  });
  assert.equal(created.provider.kind, "custom");
  assert.equal(created.provider.config?.hasApiKey, true);
  assert.equal(JSON.stringify(created).includes("literal-secret"), false);

  const levels = thinkingLevels({
    off: { enabled: true, mappedTo: "off" },
    high: { enabled: true },
    xhigh: { enabled: true },
    max: { enabled: true },
  });
  const withModel = await client.createProviderModel("custom", {
    id: "vendor/model",
    name: "Vendor Model",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 64_000,
    maxTokens: 4096,
    thinkingLevels: levels,
  });
  const model = withModel.provider.models[0];
  assert.equal(model?.id, "vendor/model");
  assert.equal(model?.thinkingLevels.xhigh.enabled, true);
  assert.equal(model?.thinkingLevels.off.mappedTo, "none");
  assert.ok(model?.supportedThinkingLevels.includes("max"));

  const rawAfterCreate = JSON.parse(await readFile(join(dir, "models.json"), "utf8")) as {
    providers: Record<string, { apiKey?: string }>;
  };
  assert.equal(rawAfterCreate.providers.custom?.apiKey, "literal-secret");

  const renamed = await client.updateProviderModel("custom", "vendor/model", {
    name: "Renamed Model",
  });
  assert.equal(renamed.provider.models[0]?.name, "Renamed Model");
  assert.equal(renamed.provider.models[0]?.thinkingLevels.xhigh.enabled, true);

  const referenced = await client.updateProvider("custom", { apiKey: "$CUSTOM_KEY" });
  assert.equal(referenced.provider.config?.apiKeyRef, "$CUSTOM_KEY");
  assert.equal(JSON.stringify(referenced).includes("literal-secret"), false);
  const listed = await client.listModels({ provider: "custom" });
  assert.equal(listed.models[0]?.isCustom, true);

  await assert.rejects(client.updateProvider("custom", { api: "unsupported-api" }), (error) => {
    return error instanceof EeveeApiError && error.status === 400;
  });
  assert.equal(
    (await client.deleteProviderModel("custom", "vendor/model")).provider.models.length,
    0,
  );
  assert.deepEqual(await client.deleteProvider("custom"), { ok: true });
  await assert.rejects(client.getProviderDetail("custom"), (error) => {
    return error instanceof EeveeApiError && error.status === 404;
  });
});

test("builtin model overrides and builtin matching are manageable without replacing the catalog", async () => {
  const { client } = shared;
  const { providerId, modelId } = builtinProviderWithModels();
  const before = await client.getProviderDetail(providerId);
  const baseline = before.provider.models.find((m) => m.id === modelId);
  assert.ok(baseline);
  assert.equal(baseline.isBuiltin, true);
  assert.equal(baseline.hasOverride, false);

  const updated = await client.updateProviderModel(providerId, modelId, {
    name: "Temporary Override",
  });
  const overridden = updated.provider.models.find((m) => m.id === modelId);
  assert.equal(overridden?.name, "Temporary Override");
  assert.equal(overridden?.hasOverride, true);
  assert.equal(overridden?.isBuiltin, true);

  const matches = await client.matchBuiltinModel(providerId, modelId, { query: modelId, limit: 3 });
  assert.ok(matches.candidates.length > 0);
  assert.ok(matches.candidates[0]?.diffs.every((diff) => "value" in diff));

  const restored = await client.deleteProviderModel(providerId, modelId);
  assert.equal(restored.provider.models.find((m) => m.id === modelId)?.name, baseline.name);
  await client.updateProvider(providerId, { name: "Builtin Override" });
  assert.deepEqual(await client.deleteProvider(providerId), { ok: true });
  assert.equal((await client.getProviderDetail(providerId)).provider.config, undefined);
});

test("saved-provider probe, atomic model import, and smoke test work against an OpenAI-compatible stub", async () => {
  const { client } = shared;
  const requests: { url: string; authorization: string | null }[] = [];
  const chunk = (content: string, finish: string | null, usage?: unknown) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1,
      model: "vendor/model",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: finish }],
      ...(usage === undefined ? {} : { usage }),
    })}\n\n`;
  const stub = createServer((req, res) => {
    requests.push({ url: req.url ?? "", authorization: req.headers.authorization ?? null });
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "existing", name: "Existing" },
            {
              id: "vendor/model",
              name: "Vendor Model",
              context_length: 32_000,
              max_output_tokens: 2048,
              reasoning: true,
            },
          ],
        }),
      );
      return;
    }
    if (req.url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(chunk("OK", null));
      res.write(chunk("", "stop", { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 }));
      res.end("data: [DONE]\n\n");
      return;
    }
    res.writeHead(404).end();
  });
  const baseUrl = await listen(stub);
  try {
    await client.createProvider({
      id: "stub",
      name: "Stub",
      baseUrl: `${baseUrl}/v1`,
      api: "openai-completions",
      apiKey: "sk-stub",
      models: [{ id: "existing" }],
    });
    const probed = await client.probeProvider("stub");
    assert.equal(probed.ok, true, probed.error ?? "probe failed");
    assert.equal(probed.catalogUrl, `${baseUrl}/v1/models`);
    assert.equal(probed.models.find((m) => m.id === "existing")?.exists, true);
    assert.equal(probed.models.find((m) => m.id === "vendor/model")?.exists, false);

    const imported = await client.importProviderModels("stub", {
      models: [
        {
          id: "vendor/model",
          name: "Vendor Model",
          contextWindow: 32_000,
          maxTokens: 2048,
          reasoning: true,
        },
      ],
    });
    assert.equal(imported.imported, 1);
    assert.equal(imported.provider.models.length, 2);

    const smoke = await client.testProviderModel("stub", "vendor/model", { timeoutMs: 5000 });
    assert.equal(smoke.ok, true, smoke.error ?? "smoke test failed");
    assert.equal(smoke.replyPreview, "OK");
    assert.equal(smoke.usage?.totalTokens, 5);
    assert.ok(requests.some((r) => r.url === "/v1/chat/completions"));
    assert.ok(requests.every((r) => r.authorization === "Bearer sk-stub"));
  } finally {
    await new Promise<void>((resolve, reject) =>
      stub.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("provider and model update/delete report affectedRoles across settings slots and model profiles", async () => {
  const { client } = shared;
  await client.createProvider({
    id: "role-provider",
    name: "Role Provider",
    baseUrl: "http://127.0.0.1:1/v1",
    api: "openai-responses",
    apiKey: "role-key",
  });
  await client.createProviderModel("role-provider", { id: "m-main", name: "Main" });
  await client.createProviderModel("role-provider", { id: "m-side", name: "Side" });
  await client.createProviderModel("role-provider", { id: "m-unused", name: "Unused" });
  await client.putSettings({
    models: {
      router: { provider: "role-provider", modelId: "m-main" },
      worker: { provider: "role-provider", modelId: "m-main" },
      dreamer: { provider: "role-provider", modelId: "m-side" },
    },
  });
  await client.putModelProfiles({
    profiles: [
      {
        id: "fast",
        model: { provider: "role-provider", modelId: "m-side" },
        description: "Fast worker",
      },
    ],
  });

  assert.equal(
    (await client.updateProviderModel("role-provider", "m-unused", { name: "Still Unused" }))
      .affectedRoles,
    undefined,
  );
  const mainUpdated = await client.updateProviderModel("role-provider", "m-main", {
    name: "Main v2",
  });
  assert.deepEqual(
    mainUpdated.affectedRoles?.map((r) => ({ role: r.role, target: r.target, modelId: r.modelId })),
    [
      { role: "router", target: "settings.models.router", modelId: "m-main" },
      { role: "worker", target: "settings.models.worker", modelId: "m-main" },
    ],
  );
  const providerUpdated = await client.updateProvider("role-provider", {
    name: "Role Provider v2",
  });
  assert.deepEqual(
    providerUpdated.affectedRoles?.map((r) => ({ role: r.role, target: r.target })),
    [
      { role: "router", target: "settings.models.router" },
      { role: "worker", target: "settings.models.worker" },
      { role: "dreamer", target: "settings.models.dreamer" },
      { role: "profile", target: "profile:fast" },
    ],
  );
  const sideDeleted = await client.deleteProviderModel("role-provider", "m-side");
  assert.deepEqual(
    sideDeleted.affectedRoles?.map((r) => ({ role: r.role, target: r.target, modelId: r.modelId })),
    [
      { role: "dreamer", target: "settings.models.dreamer", modelId: "m-side" },
      { role: "profile", target: "profile:fast", modelId: "m-side" },
    ],
  );
  assert.ok(sideDeleted.affectedRoles?.every((r) => r.message.includes("no longer available")));

  const providerDeleted = await client.deleteProvider("role-provider");
  assert.deepEqual(
    providerDeleted.affectedRoles?.map((r) => ({ role: r.role, target: r.target })),
    [
      { role: "router", target: "settings.models.router" },
      { role: "worker", target: "settings.models.worker" },
      { role: "dreamer", target: "settings.models.dreamer" },
      { role: "profile", target: "profile:fast" },
    ],
  );
  await client.patchSettings({ models: { router: null, worker: null, dreamer: null } });
  await client.putModelProfiles({ profiles: [] });
});

test("provider detail and config export redact secrets by default while preserving stored secrets on redacted writes and imports", async () => {
  const { client, home: dir } = shared;
  const { providerId: builtinProviderId, modelId: builtinModelId } = builtinProviderWithModels();

  const created = await client.createProvider({
    id: "sec-provider",
    name: "Secret Provider",
    baseUrl: "http://127.0.0.1:1/v1",
    api: "openai-responses",
    apiKey: "sk-real-provider-key",
    headers: {
      Authorization: "Bearer provider-secret",
      "X-Api-Key": "$ENV_API_KEY",
      "X-Public-Tag": "public-value",
    },
  });
  assert.equal(created.provider.config?.headers?.Authorization, REDACTED_SECRET);
  assert.equal(created.provider.config?.headers?.["X-Api-Key"], "$ENV_API_KEY");
  assert.equal(JSON.stringify(created).includes("sk-real-provider-key"), false);
  assert.equal(JSON.stringify(created).includes("provider-secret"), false);

  const createdModel = await client.createProviderModel("sec-provider", {
    id: "sec-model",
    name: "Secret Model",
    headers: { "X-Auth-Token": "model-secret-token", "X-Trace": "keep-me" },
  });
  const mDetail = createdModel.provider.models.find((m) => m.id === "sec-model");
  assert.equal(mDetail?.headers?.["X-Auth-Token"], REDACTED_SECRET);
  assert.equal(mDetail?.headers?.["X-Trace"], "keep-me");

  const builtinUpdated = await client.updateProviderModel(builtinProviderId, builtinModelId, {
    headers: { Authorization: "Bearer builtin-override-secret", "X-Mode": "fast" },
  });
  const bModel = builtinUpdated.provider.models.find((m) => m.id === builtinModelId);
  assert.equal(bModel?.headers?.Authorization, REDACTED_SECRET);
  assert.equal(JSON.stringify(builtinUpdated).includes("builtin-override-secret"), false);

  await client.updateProvider("sec-provider", {
    name: "Secret Provider Renamed",
    apiKey: REDACTED_SECRET,
    headers: {
      authorization: REDACTED_SECRET,
      "X-Api-Key": "$ENV_API_KEY",
      "X-Public-Tag": "updated-public",
      "X-Unbacked-Token": REDACTED_SECRET,
    },
  });
  await client.updateProviderModel("sec-provider", "sec-model", {
    name: "Secret Model Renamed",
    headers: { "X-Auth-Token": REDACTED_SECRET, "X-Trace": "updated-trace" },
  });
  await client.updateProviderModel(builtinProviderId, builtinModelId, {
    name: "Builtin Renamed",
    headers: { Authorization: REDACTED_SECRET, "X-Mode": "slow" },
  });

  const onDisk = JSON.parse(await readFile(join(dir, "models.json"), "utf8")) as {
    providers: Record<
      string,
      {
        apiKey?: string;
        headers?: Record<string, string>;
        models?: { id: string; headers?: Record<string, string> }[];
        modelOverrides?: Record<string, { headers?: Record<string, string> }>;
      }
    >;
  };
  assert.equal(onDisk.providers["sec-provider"]?.apiKey, "sk-real-provider-key");
  assert.equal(onDisk.providers["sec-provider"]?.headers?.authorization, "Bearer provider-secret");
  assert.equal(onDisk.providers["sec-provider"]?.headers?.["X-Public-Tag"], "updated-public");
  assert.equal(
    onDisk.providers["sec-provider"]?.models?.[0]?.headers?.["X-Auth-Token"],
    "model-secret-token",
  );
  assert.equal(
    onDisk.providers[builtinProviderId]?.modelOverrides?.[builtinModelId]?.headers?.Authorization,
    "Bearer builtin-override-secret",
  );

  const redactedExport = await client.exportConfig();
  const redactedJson = JSON.stringify(redactedExport);
  for (const secret of [
    "sk-real-provider-key",
    "provider-secret",
    "model-secret-token",
    "builtin-override-secret",
  ]) {
    assert.equal(redactedJson.includes(secret), false, secret);
  }
  const exportedProviders = (
    redactedExport.modelsConfig as { providers: Record<string, Record<string, unknown>> }
  ).providers;
  assert.equal(exportedProviders["sec-provider"]?.apiKey, REDACTED_SECRET);
  const fullProviders = (
    (await client.exportConfig({ includeSecrets: true })).modelsConfig as {
      providers: Record<string, Record<string, unknown>>;
    }
  ).providers;
  assert.equal(fullProviders["sec-provider"]?.apiKey, "sk-real-provider-key");

  await client.importConfig(redactedExport);
  const diskAfterImport = JSON.parse(
    await readFile(join(dir, "models.json"), "utf8"),
  ) as typeof onDisk;
  assert.equal(diskAfterImport.providers["sec-provider"]?.apiKey, "sk-real-provider-key");
  assert.equal(
    diskAfterImport.providers[builtinProviderId]?.modelOverrides?.[builtinModelId]?.headers
      ?.Authorization,
    "Bearer builtin-override-secret",
  );

  await withEngine(async ({ client: freshClient, dir: freshDir }) => {
    await freshClient.importConfig(redactedExport);
    assert.equal(
      (await readFile(join(freshDir, "models.json"), "utf8")).includes(REDACTED_SECRET),
      false,
    );
  });
});

test("models reload reports malformed models.json diagnostics and recovers on the next reload", async () => {
  const { client, home: dir } = shared;
  await writeFile(join(dir, "models.json"), '{\n  "providers": { broken');
  const malformed = await client.reloadModels();
  assert.equal(malformed.reloaded, true);
  assert.ok(malformed.diagnostics.length > 0);
  assert.match(malformed.diagnostics[0]?.message ?? "", /invalid JSON/i);
  assert.ok(((await client.listProviders()).diagnostics?.length ?? 0) > 0);

  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:1/v1",
          api: "openai-completions",
          models: [{ id: "one" }],
        },
      },
    }),
  );
  const recovered = await client.reloadModels();
  assert.deepEqual(recovered.diagnostics, []);
  assert.ok(recovered.providerCount > 0);
  assert.equal((await client.getProviderDetail("local")).provider.models[0]?.id, "one");
});

test("importConfig applies prepared models config on success and rejects invalid models config without touching disk or runtime", async () => {
  await withEngine(async ({ client, engine, dir }) => {
    const file = join(dir, "models.json");
    const original = `${JSON.stringify(
      {
        providers: {
          original: {
            baseUrl: "http://127.0.0.1:1/v1",
            api: "openai-completions",
            models: [{ id: "orig-model" }],
          },
        },
      },
      null,
      2,
    )}\n`;
    await writeFile(file, original);
    await client.reloadModels();
    assert.ok(engine.models().getModel("original", "orig-model"));

    await assert.rejects(
      client.importConfig({
        version: 1,
        settings: { backgroundAfterMs: 11 },
        modelProfiles: { profiles: [] },
        mcpServers: {},
        modelsConfig: {
          providers: {
            broken: {
              baseUrl: "http://127.0.0.1:2/v1",
              api: "unknown-api",
              models: [{ id: "bad-model" }],
            },
          },
        },
      }),
      (error: unknown) =>
        error instanceof EeveeApiError &&
        error.status === 400 &&
        error.error.code === "invalid_models_config",
    );
    assert.equal(await readFile(file, "utf8"), original);
    await assert.rejects(readFile(`${file}.bak`));
    assert.deepEqual(await client.getSettings(), {});
    assert.ok(engine.models().getModel("original", "orig-model"));
    assert.equal(engine.modelRuntime.configDiagnostics().length, 0);

    const imported = await client.importConfig({
      version: 1,
      settings: { backgroundAfterMs: 12 },
      modelProfiles: { profiles: [] },
      mcpServers: {},
      modelsConfig: {
        providers: {
          imported: {
            baseUrl: "http://127.0.0.1:3/v1",
            api: "openai-completions",
            models: [{ id: "imp-model", name: "Imported" }],
          },
        },
      },
    });
    const exportedProviders = (
      imported.modelsConfig as { providers: Record<string, Record<string, unknown>> }
    ).providers;
    assert.equal(exportedProviders.imported?.baseUrl, "http://127.0.0.1:3/v1");
    const onDisk = JSON.parse(await readFile(file, "utf8")) as {
      providers: Record<string, { baseUrl?: string; models?: { id: string; name?: string }[] }>;
    };
    assert.equal(onDisk.providers.imported?.baseUrl, "http://127.0.0.1:3/v1");
    assert.deepEqual(onDisk.providers.imported?.models, [{ id: "imp-model", name: "Imported" }]);
    assert.equal(await readFile(`${file}.bak`, "utf8"), original);
    assert.deepEqual(await client.getSettings(), { backgroundAfterMs: 12 });
    assert.equal(engine.models().getModel("imported", "imp-model")?.name, "Imported");
    assert.equal(
      engine.modelRuntime.resolveModel({ provider: "original", modelId: "orig-model" }),
      undefined,
    );
    assert.equal(engine.modelRuntime.config().providers.imported?.baseUrl, "http://127.0.0.1:3/v1");
    assert.equal(engine.modelRuntime.configDiagnostics().length, 0);
  });
});

test("importConfig rolls back models.json and model runtime when prepared catalog hydration fails", async () => {
  await withEngine(async ({ engine, dir }) => {
    const file = join(dir, "models.json");
    const original = `${JSON.stringify(
      {
        providers: {
          original: {
            baseUrl: "http://127.0.0.1:1/v1",
            api: "openai-completions",
            models: [{ id: "orig-model" }],
          },
        },
      },
      null,
      2,
    )}\n`;
    await writeFile(file, original);
    await engine.modelRuntime.reload();
    assert.ok(engine.models().getModel("original", "orig-model"));

    const originalHydrate = engine.modelRuntime.hydrateStoredCatalogs.bind(engine.modelRuntime);
    let failOnce = true;
    engine.modelRuntime.hydrateStoredCatalogs = async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error("simulated hydration failure");
      }
      return originalHydrate();
    };
    await assert.rejects(
      engine.settings.importConfig({
        version: 1,
        settings: { backgroundAfterMs: 21 },
        modelProfiles: { profiles: [] },
        mcpServers: {},
        modelsConfig: {
          providers: {
            imported: {
              baseUrl: "http://127.0.0.1:4/v1",
              api: "openai-completions",
              models: [{ id: "imp-model" }],
            },
          },
        },
      }),
      /simulated hydration failure/,
    );
    assert.equal(await readFile(file, "utf8"), original);
    assert.deepEqual(engine.settings.get(), {});
    assert.ok(engine.models().getModel("original", "orig-model"));
    assert.equal(
      engine.modelRuntime.resolveModel({ provider: "imported", modelId: "imp-model" }),
      undefined,
    );
    assert.deepEqual(engine.modelRuntime.configDiagnostics(), []);
  });
});

test("updateProviderModel clears null optional fields on custom models without resurrecting old values", async () => {
  const { client, home: dir } = shared;
  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        customp: {
          name: "Custom Provider",
          baseUrl: "http://127.0.0.1:4100/v1",
          api: "openai-completions",
          apiKey: "sk-custom",
          models: [
            {
              id: "m-clear",
              name: "Friendly Name",
              reasoning: true,
              thinkingLevelMap: { high: "high", low: null },
              cost: { input: 2.5, output: 5, cacheRead: 0.5, cacheWrite: 1 },
              headers: { "X-Custom": "keep-me", "X-Api-Secret": "super-secret" },
              compat: { supportsStore: false },
              promptCache: { short: 300 },
              samplingParams: { temperature: 0.2 },
            },
          ],
        },
      },
    }),
  );
  await client.reloadModels();
  const before = (await client.getProviderDetail("customp")).provider.models.find(
    (m) => m.id === "m-clear",
  );
  assert.ok(before);
  assert.equal(before.headers?.["X-Api-Secret"], REDACTED_SECRET);
  assert.deepEqual(before.compat, { supportsStore: false });

  await client.updateProviderModel("customp", "m-clear", {
    name: null,
    headers: null,
    thinkingLevels: null,
    cost: null,
    compat: null,
    promptCache: null,
    samplingParams: null,
  });
  const rawOnDisk = JSON.parse(await readFile(join(dir, "models.json"), "utf8")) as {
    providers: Record<string, { models: Record<string, unknown>[] }>;
  };
  const storedModel = rawOnDisk.providers.customp?.models.find((m) => m.id === "m-clear");
  assert.ok(storedModel);
  for (const key of [
    "name",
    "headers",
    "thinkingLevelMap",
    "cost",
    "compat",
    "promptCache",
    "samplingParams",
  ]) {
    assert.equal(Object.hasOwn(storedModel, key), false, key);
  }
  await client.reloadModels();
  const after = (await client.getProviderDetail("customp")).provider.models.find(
    (m) => m.id === "m-clear",
  );
  assert.ok(after);
  assert.equal(after.name, "m-clear");
  assert.equal(after.cost.input, 0);
  assert.equal(after.compat, undefined);
});

test("getProviderDetail only inspects the requested provider without scanning unrelated providers", async () => {
  const targetFaux = fauxProvider({ provider: "target-p", models: [{ id: "m1" }] });
  const otherFaux = fauxProvider({ provider: "other-p", models: [{ id: "m2" }] });
  let otherModelsCalls = 0;
  const wrappedOther: Provider = {
    ...otherFaux.provider,
    getModels: () => {
      otherModelsCalls += 1;
      return otherFaux.provider.getModels();
    },
  };
  const baseModels = createModels();
  baseModels.setProvider(targetFaux.provider);
  baseModels.setProvider(wrappedOther);

  let getProvidersCalls = 0;
  const checkAuthCalls: string[] = [];
  const spiedModels: Models = new Proxy(baseModels, {
    get(target, prop, receiver) {
      if (prop === "getProviders") {
        return () => {
          getProvidersCalls += 1;
          return target.getProviders();
        };
      }
      if (prop === "checkAuth") {
        return (providerId: string) => {
          checkAuthCalls.push(providerId);
          return target.checkAuth(providerId);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const spiedRuntime = {
    config: () => ({ providers: {} }),
    getAuthSummary: async () => ({ configured: false }),
  } as unknown as ModelRuntime;
  const deps: ProviderDeps = {
    models: () => spiedModels,
    credentials: () => undefined,
    runtime: () => spiedRuntime,
  };
  const detail = await getProviderDetail(deps, "target-p");
  assert.equal(detail.provider.id, "target-p");
  assert.equal(getProvidersCalls, 0);
  assert.equal(otherModelsCalls, 0);
  assert.deepEqual(checkAuthCalls, ["target-p"]);
});

test("global mutation queue serializes provider, model profile, and global skills writes after importConfig rollback", async () => {
  await withEngine(async ({ engine, dir }) => {
    await engine.settings.putModelProfiles({
      profiles: [
        {
          id: "initial-prof",
          model: { provider: "init-p", modelId: "init-1" },
          description: "Initial profile",
        },
      ],
    });
    await engine.skills.putPolicy({ policy: { baseSkill: "disabled" } });
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const project = await engine.projects.create({ workspaces: [workspace], title: "Apply" });
    const handle = await engine.openProject(project.id);

    let resolveApplyEntered = () => {};
    const applyEntered = new Promise<void>((resolve) => {
      resolveApplyEntered = resolve;
    });
    let rejectApply: (error: Error) => void = () => {};
    const applyGate = new Promise<void>((_, reject) => {
      rejectApply = reject;
    });
    const originalConfigApplied = handle.configApplied.bind(handle);
    let blockNext = true;
    handle.configApplied = async () => {
      if (blockNext) {
        blockNext = false;
        resolveApplyEntered();
        await applyGate;
      }
      return originalConfigApplied();
    };

    const importPromise = engine.settings.importConfig({
      version: 1,
      settings: { backgroundAfterMs: 9 },
      modelProfiles: { profiles: [] },
      skillsPolicy: { importedSkill: "model" },
      mcpServers: { bad: { command: "bad-cmd", exposure: "direct" } },
      modelsConfig: {
        providers: {
          imported: {
            baseUrl: "http://127.0.0.1:2/v1",
            api: "openai-responses",
            apiKey: "imp-key",
            models: [{ id: "imp-1", name: "Imported Model" }],
          },
        },
      },
    });
    await Promise.race([applyEntered, importPromise]);

    const createProviderPromise = engine.providers.create({
      id: "concurrent-p",
      name: "Concurrent Provider",
      baseUrl: "http://127.0.0.1:3/v1",
      api: "openai-responses",
      apiKey: "conc-key",
      models: [{ id: "conc-1", name: "Concurrent Model" }],
    });
    const putProfilesPromise = engine.settings.putModelProfiles({
      profiles: [
        {
          id: "conc-prof",
          model: { provider: "concurrent-p", modelId: "conc-1" },
          description: "Concurrent profile",
        },
      ],
    });
    const putSkillsPromise = engine.skills.putPolicy({ policy: { concurrentSkill: "user" } });
    rejectApply(new Error("simulated apply failure"));

    await assert.rejects(importPromise, /simulated apply failure/);
    const [createdProvider, updatedProfiles, updatedSkills] = await Promise.all([
      createProviderPromise,
      putProfilesPromise,
      putSkillsPromise,
    ]);
    assert.equal(createdProvider.provider.id, "concurrent-p");
    assert.equal(engine.models().getProvider("imported"), undefined);
    assert.ok(engine.models().getModel("concurrent-p", "conc-1") !== undefined);
    const diskModels = JSON.parse(await readFile(join(dir, "models.json"), "utf8")) as {
      providers: Record<string, unknown>;
    };
    assert.equal(Object.hasOwn(diskModels.providers, "imported"), false);
    assert.equal(Object.hasOwn(diskModels.providers, "concurrent-p"), true);
    assert.deepEqual(engine.settings.get(), {});
    assert.deepEqual(updatedProfiles, engine.settings.getModelProfiles());
    assert.deepEqual(updatedSkills.globalPolicy, { concurrentSkill: "user" });
    assert.deepEqual((await engine.skills.list()).globalPolicy, { concurrentSkill: "user" });
  });
});
