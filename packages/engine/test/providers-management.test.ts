import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxProvider, type Models, type Provider } from "@earendil-works/pi-ai";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import {
  getBuiltinProviderIds,
  getBuiltinProviderInfo,
  type ModelRuntime,
} from "@eevee/agent/models";
import type { ProjectHandle } from "@eevee/core";
import { type AffectedModelReference, REDACTED_SECRET, WorkerId } from "@eevee/protocol";
import type { ProviderDeps } from "../src/engine-providers.ts";
import { getProviderDetail } from "../src/engine-providers-read.ts";
import {
  apiError,
  createRouterWork,
  startTestEngine,
  type TestEngineContext,
  withTestEngine,
} from "./helpers.ts";

let shared: TestEngineContext;
before(async () => {
  shared = await startTestEngine({ faux: false, env: { ENV_API_KEY: "resolved-from-env-secret" } });
});
after(async () => {
  await shared.close();
});

function modelsJson(providers: Record<string, unknown>): string {
  return `${JSON.stringify({ providers }, null, 2)}\n`;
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

test("the built-in picker only offers registered providers and advertises ChatGPT sign-in", async () => {
  const { providers } = await shared.client.getProviderCatalog();
  const openai = providers.find(({ id }) => id === "openai");
  assert.ok(openai?.authMethods.apiKey);
  assert.equal(openai.authMethods.oauthLabel, "Sign in with ChatGPT");
  assert.ok(providers.some(({ id }) => id === "openai-codex"));
  assert.deepEqual(new Set(providers.map(({ id }) => id)), new Set(getBuiltinProviderIds()));
  assert.ok(!providers.some(({ id }) => id === "google-ai-ultra"));
  for (const { id } of providers) assert.ok(shared.engine.models().getProvider(id), id);
});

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

  const withModel = await client.createProviderModel("custom", {
    id: "vendor/model",
    name: "Vendor Model",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 64_000,
    maxTokens: 4096,
    thinkingLevels: {
      off: { enabled: true, mappedTo: "off" },
      minimal: { enabled: false },
      low: { enabled: false },
      medium: { enabled: false },
      high: { enabled: true },
      xhigh: { enabled: true },
      max: { enabled: true },
    },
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

  await assert.rejects(client.updateProvider("custom", { api: "unsupported-api" }), apiError(400));
  await assert.rejects(
    client.createProviderModel("custom", { id: "bad-url", baseUrl: "file:///tmp/x" }),
    apiError(400),
  );
  await assert.rejects(
    client.updateProviderModel("custom", "vendor/model", { contextWindow: 0 }),
    apiError(400),
  );
  await assert.rejects(
    client.updateProviderModel("custom", "vendor/model", { contextWindow: 1.5 }),
    apiError(400),
  );
  await assert.rejects(
    client.importProviderModels("custom", { models: [{ id: "fraction", maxTokens: 2.5 }] }),
    apiError(400),
  );
  assert.equal(
    (await client.deleteProviderModel("custom", "vendor/model")).provider.models.length,
    0,
  );
  assert.deepEqual(await client.deleteProvider("custom"), { ok: true });
  await assert.rejects(client.getProviderDetail("custom"), apiError(404));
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
  assert.equal(matches.candidates[0]?.tier, "exact");
  assert.ok(matches.candidates[0]?.diffs.every((diff) => "value" in diff));

  const restored = await client.deleteProviderModel(providerId, modelId);
  assert.equal(restored.provider.models.find((m) => m.id === modelId)?.name, baseline.name);
  await client.updateProvider(providerId, { name: "Builtin Override" });
  assert.deepEqual(await client.deleteProvider(providerId), { ok: true });
  assert.equal((await client.getProviderDetail(providerId)).provider.config, undefined);
});

test("catalog discovery and import share unambiguous model endpoints and never pick a random host", async () => {
  const { client } = shared;
  const baseUrl = "https://catalog.test";
  const api = "anthropic-messages";
  const id = "model-endpoints";
  const created = await client.createProvider({ id, models: [{ id: "one", baseUrl, api }] });
  assert.equal(created.provider.connectionNote?.text, `${baseUrl}/v1/models`);
  assert.equal(created.provider.api, api);
  assert.equal(created.provider.baseUrl, baseUrl);
  assert.equal(created.provider.config?.api, undefined);
  const { provider } = await client.importProviderModels(id, { models: [{ id: "two" }] });
  assert.equal(provider.models[1]?.baseUrl, baseUrl);
  assert.equal(provider.models[1]?.api, api);
  const mixed = await client.updateProviderModel(id, "two", { api: "openai-completions" });
  assert.equal(mixed.provider.api, undefined);
  const added = await client.importProviderModels(id, { models: [{ id: "three", api }] });
  assert.equal(added.provider.models.at(-1)?.api, api);
  await client.updateProviderModel(id, "two", { baseUrl: "https://other.test" });
  assert.equal((await client.getProviderDetail(id)).provider.connectionNote, undefined);
  const result = await client.probeProvider(id);
  assert.equal(result.ok, false);
  assert.equal(result.catalogUrl, undefined);
  await client.deleteProvider(id);
});

test("invalid draft URLs are rejected without echoing credentials", async () => {
  const probe = await shared.client.probeDraftProvider({
    baseUrl: "https://user:private@host.test",
  });
  assert.equal(probe.ok, false);
  assert.equal(probe.error?.code, "base_url_invalid");
  assert.match(probe.error.message, /credentials/);
  assert.equal(probe.catalogUrl, undefined);
  assert.equal(JSON.stringify(probe).includes("private"), false);
});

test("saved-provider probe, atomic model import, and smoke test work against an OpenAI-compatible stub", async () => {
  const { client } = shared;
  const requests: { url: string; headers: Record<string, string | string[] | undefined> }[] = [];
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
    requests.push({ url: req.url ?? "", headers: req.headers });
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
      headers: { "X-Saved": "keep" },
      models: [{ id: "existing" }],
    });
    const probed = await client.probeProvider("stub");
    assert.equal(probed.ok, true, probed.error?.message);
    assert.equal(probed.catalogUrl, `${baseUrl}/v1/models`);
    assert.equal(probed.models.find((m) => m.id === "existing")?.exists, true);
    assert.equal(probed.models.find((m) => m.id === "vendor/model")?.exists, false);
    assert.equal(requests.at(-1)?.headers["x-saved"], "keep");

    await client.probeProvider("stub", { headers: {} });
    assert.equal(requests.at(-1)?.headers["x-saved"], undefined);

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
    assert.ok(requests.every((r) => r.headers.authorization === "Bearer sk-stub"));

    const multi = await client.createProvider({
      id: "stub-anthropic",
      baseUrl,
      apiKey: "sk-ant",
      models: [
        { id: "m1", api: "anthropic-messages" },
        { id: "m2", api: "anthropic-messages" },
      ],
    });
    assert.equal(multi.provider.connectionNote?.text, `${baseUrl}/v1/models`);
    const antProbe = await client.probeProvider("stub-anthropic");
    assert.equal(antProbe.ok, true, antProbe.error?.message);
    assert.equal(antProbe.catalogUrl, `${baseUrl}/v1/models`);
    assert.equal(requests.at(-1)?.headers["x-api-key"], "sk-ant");
    assert.equal(requests.at(-1)?.headers["anthropic-version"], "2023-06-01");
    const extra = await client.importProviderModels("stub-anthropic", {
      models: [{ id: "vendor/model" }],
    });
    assert.equal(extra.provider.models.at(-1)?.api, "anthropic-messages");
    await client.updateProvider("stub-anthropic", {
      authHeader: true,
      headers: { "X-Saved": "tag", "X-Token": "test-token" },
    });
    const redacted = await client.probeProvider("stub-anthropic", {
      headers: { "x-token": REDACTED_SECRET },
    });
    assert.equal(redacted.ok, true, redacted.error?.message);
    assert.equal(requests.at(-1)?.headers["x-saved"], undefined);
    assert.equal(requests.at(-1)?.headers["x-token"], "test-token");
    assert.equal(requests.at(-1)?.headers.authorization, "Bearer sk-ant");
    const explicit = await client.probeProvider("stub-anthropic", {
      headers: {},
      authHeader: false,
    });
    assert.equal(explicit.ok, true, explicit.error?.message);
    assert.equal(requests.at(-1)?.headers["x-api-key"], "sk-ant");
    assert.equal(requests.at(-1)?.headers.authorization, undefined);
    const moved = await client.updateProvider("stub-anthropic", { baseUrl: `${baseUrl}/proxy` });
    assert.equal(moved.provider.models.at(-1)?.baseUrl, `${baseUrl}/proxy`);
    await client.deleteProvider("stub-anthropic");
  } finally {
    await new Promise<void>((resolve, reject) =>
      stub.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("provider and model update/delete report affectedRoles across the Router and model profiles", async () => {
  const { client } = shared;
  await client.createProvider({
    id: "role-provider",
    name: "Role Provider",
    baseUrl: "http://127.0.0.1:1/v1",
    api: "openai-responses",
    apiKey: "role-key",
    models: [
      { id: "m-main", name: "Main" },
      { id: "m-side", name: "Side" },
      { id: "m-unused", name: "Unused" },
    ],
  });
  await client.putSettings({
    models: {
      router: { provider: "role-provider", modelId: "m-main" },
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

  const rolesOf = (result: { affectedRoles?: AffectedModelReference[] }) =>
    result.affectedRoles?.map(({ role, target, modelId }) => ({ role, target, modelId }));
  assert.equal(
    (await client.updateProviderModel("role-provider", "m-unused", { name: "Still Unused" }))
      .affectedRoles,
    undefined,
  );
  const mainUpdated = await client.updateProviderModel("role-provider", "m-main", {
    name: "Main v2",
  });
  assert.deepEqual(rolesOf(mainUpdated), [
    { role: "router", target: "settings.models.router", modelId: "m-main" },
  ]);
  const providerRoles = [
    { role: "router", target: "settings.models.router", modelId: "m-main" },
    { role: "profile", target: "profile:fast", modelId: "m-side" },
  ];
  const providerUpdated = await client.updateProvider("role-provider", {
    name: "Role Provider v2",
  });
  assert.deepEqual(rolesOf(providerUpdated), providerRoles);
  const sideDeleted = await client.deleteProviderModel("role-provider", "m-side");
  assert.deepEqual(rolesOf(sideDeleted), [
    { role: "profile", target: "profile:fast", modelId: "m-side" },
  ]);
  assert.ok(sideDeleted.affectedRoles?.every((r) => r.impact === "missing"));

  const providerDeleted = await client.deleteProvider("role-provider");
  assert.deepEqual(rolesOf(providerDeleted), providerRoles);
  await client.patchSettings({ models: { router: null } });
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

  await withTestEngine(
    async ({ client: freshClient, home: freshDir }) => {
      await freshClient.importConfig(redactedExport);
      assert.equal(
        (await readFile(join(freshDir, "models.json"), "utf8")).includes(REDACTED_SECRET),
        false,
      );
    },
    { faux: false, userHomeDir: null },
  );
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
  await withTestEngine(
    async ({ client, engine, home: dir }) => {
      const file = join(dir, "models.json");
      const original = modelsJson({
        original: {
          baseUrl: "http://127.0.0.1:1/v1",
          api: "openai-completions",
          models: [{ id: "orig-model" }],
        },
      });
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
        apiError(400, "models_config_invalid"),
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
      assert.equal(
        engine.modelRuntime.config().providers.imported?.baseUrl,
        "http://127.0.0.1:3/v1",
      );
      assert.equal(engine.modelRuntime.configDiagnostics().length, 0);
    },
    { faux: false, userHomeDir: null },
  );
});

for (const failure of ["hydration", "SQLite", "SQLite without prior file"] as const) {
  test(`importConfig preserves the model file, runtime and settings on failure: ${failure}`, async () => {
    await withTestEngine(
      async ({ engine }) => {
        const file = engine.layout.modelsFile;
        const original =
          failure === "SQLite without prior file"
            ? undefined
            : `// original\n${modelsJson({
                original: {
                  baseUrl: "http://127.0.0.1:1/v1",
                  api: "openai-completions",
                  models: [{ id: "orig-model" }],
                },
              })}`;
        if (original !== undefined) {
          await writeFile(file, original);
          await engine.modelRuntime.reload();
          assert.ok(engine.models().getModel("original", "orig-model"));
        }
        await engine.settings.put({ backgroundAfterMs: 10 });
        const changes: string[] = [];
        const unsubscribe = engine.store.subscribe((change) => changes.push(change.scope));
        if (failure === "hydration") {
          engine.modelRuntime.hydrateStoredCatalogs = async () => {
            throw new Error("simulated hydration failure");
          };
        } else {
          using db = new DatabaseSync(engine.layout.engineDb);
          db.exec(`
            CREATE TRIGGER abort_import BEFORE INSERT ON kv WHEN NEW.key = 'model_profiles'
            BEGIN SELECT RAISE(ABORT, 'simulated SQLite failure'); END;
          `);
        }

        await assert.rejects(
          engine.settings.importConfig({
            version: 1,
            settings: { backgroundAfterMs: 22 },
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
          failure === "hydration" ? /simulated hydration failure/ : /simulated SQLite failure/,
        );

        unsubscribe();
        assert.deepEqual(changes, []);
        assert.deepEqual(engine.settings.get(), { backgroundAfterMs: 10 });
        if (original === undefined) {
          await assert.rejects(readFile(file), { code: "ENOENT" });
        } else {
          assert.equal(await readFile(file, "utf8"), original);
          assert.ok(engine.models().getModel("original", "orig-model"));
        }
        assert.equal(engine.models().getModel("imported", "imp-model"), undefined);
        assert.equal(engine.modelRuntime.config().providers.imported, undefined);
        assert.deepEqual(engine.modelRuntime.configDiagnostics(), []);
      },
      { faux: false, userHomeDir: null },
    );
  });
}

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
  let summaryAuth: { configured: boolean; hasStored?: boolean } = {
    configured: false,
    hasStored: false,
  };
  const spiedRuntime = {
    config: () => ({ providers: {} }),
    getAuthSummary: async () => summaryAuth,
    builtinModel: () => undefined,
  } as unknown as ModelRuntime;
  const deps: ProviderDeps = {
    models: () => spiedModels,
    credentials: () => undefined,
    runtime: () => spiedRuntime,
  };
  const detail = await getProviderDetail(deps, "target-p");
  assert.equal(detail.provider.id, "target-p");
  assert.equal(detail.provider.canSignOut, false);
  assert.equal(getProvidersCalls, 0);
  assert.equal(otherModelsCalls, 0);
  assert.deepEqual(checkAuthCalls, []);

  summaryAuth = { configured: true, hasStored: true };
  const storedDetail = await getProviderDetail(deps, "target-p");
  assert.equal(storedDetail.provider.canSignOut, true);
  assert.deepEqual(checkAuthCalls, []);

  const fallbackDetail = await getProviderDetail(
    { models: () => spiedModels, credentials: () => undefined },
    "target-p",
  );
  assert.equal(fallbackDetail.provider.canSignOut, false);
  assert.deepEqual(checkAuthCalls, ["target-p"]);
});

test("provider, model profile, and global skills writes wait behind an in-flight importConfig", async () => {
  await withTestEngine(
    async ({ engine, dir, home }) => {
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
      using lease = await engine.acquireProject(project.id);
      const { handle } = lease;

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
      const diskModels = JSON.parse(await readFile(join(home, "models.json"), "utf8")) as {
        providers: Record<string, unknown>;
      };
      assert.deepEqual(Object.keys(diskModels.providers).sort(), ["concurrent-p", "imported"]);
      assert.ok(engine.models().getModel("imported", "imp-1"));
      assert.ok(engine.models().getModel("concurrent-p", "conc-1"));
      assert.deepEqual(engine.settings.get(), { backgroundAfterMs: 9 });
      assert.deepEqual(engine.settings.getModelProfiles(), updatedProfiles);
      assert.deepEqual((await engine.skills.list()).globalPolicy, updatedSkills.globalPolicy);
      assert.deepEqual(updatedSkills.globalPolicy, { concurrentSkill: "user" });
    },
    { faux: false, userHomeDir: null },
  );
});

async function effectiveRouterConfig(handle: ProjectHandle) {
  const [doc, agent] = await Promise.all([
    handle.harness.snapshot(AgentDoc, handle.root.id, BACKGROUND_CONTEXT),
    handle.root.agent(BACKGROUND_CONTEXT),
  ]);
  return {
    model: doc?.model,
    thinkingLevel: doc?.thinkingLevel,
    compaction: doc?.compaction,
    tools: agent.tools.map((tool) => tool.name),
    callable: agent.callable.map((tool) => tool.name),
  };
}

test("catalog updates, reload and import reconcile open roles with fresh projects", async () => {
  await withTestEngine(
    async ({ client, engine, dir, home }) => {
      const choice = {
        provider: "local-window",
        modelId: "m-window",
        thinkingLevel: "medium" as const,
      };
      const provider = {
        name: "Local Window",
        baseUrl: "http://127.0.0.1:1/v1",
        api: "openai-completions" as const,
        models: [{ id: choice.modelId, reasoning: true, contextWindow: 128_000, maxTokens: 4096 }],
      };
      await client.createProvider({ ...provider, id: choice.provider, apiKey: "local-key" });
      await client.putSettings({ models: { router: choice } });
      await client.putModelProfiles({
        profiles: [{ id: "Balanced", description: "Everyday work", model: choice }],
      });
      const open = async () => {
        const { project } = await client.createProject({ workspaces: [dir] });
        return createRouterWork(engine, project.id);
      };
      using work = await open();
      const { handle } = work;
      await handle.configApplied();
      const initial = await effectiveRouterConfig(handle);
      assert.deepEqual(initial.compaction, {
        reserveTokens: 19_200,
        keepRecentTokens: 2_176,
        backgroundTokens: 6_400,
      });
      const ticket = await work.create({ content: `# Check queued Worker\n` });
      const queued = await work.send(ticket.id, { kind: "start", title: "Worker" }, "Hold");
      const worker = () =>
        handle.harness.snapshot(
          AgentDoc,
          WorkerId.number(queued.workerId) as ConversationId,
          BACKGROUND_CONTEXT,
        );
      const original = (await worker())?.compaction;
      await client.updateProviderModel(choice.provider, choice.modelId, { contextWindow: 32_000 });
      await handle.configApplied();
      using freshWork = await open();
      const fresh = await effectiveRouterConfig(freshWork.handle);
      assert.notDeepEqual(fresh.compaction, initial.compaction);
      assert.deepEqual(await effectiveRouterConfig(handle), fresh);
      assert.notDeepEqual((await worker())?.compaction, original);
      const agentBefore = await handle.harness.snapshot(
        AgentDoc,
        handle.root.id,
        BACKGROUND_CONTEXT,
      );
      await client.patchSettings({ backgroundAfterMs: 15_000 });
      assert.deepEqual(
        await handle.harness.snapshot(AgentDoc, handle.root.id, BACKGROUND_CONTEXT),
        agentBefore,
      );
      const generation = handle.configStatus.desiredGeneration;
      await writeFile(join(home, "models.json"), '{"providers": { broken');
      assert.ok((await client.reloadModels()).diagnostics.length > 0);
      assert.equal(handle.configStatus.desiredGeneration, generation);
      await writeFile(join(home, "models.json"), modelsJson({}));
      await client.reloadModels();
      await handle.configApplied();
      assert.equal((await effectiveRouterConfig(handle)).compaction, undefined);
      assert.equal((await worker())?.compaction, undefined);
      await writeFile(join(home, "models.json"), modelsJson({ [choice.provider]: provider }));
      await client.reloadModels();
      await handle.configApplied();
      assert.deepEqual(await effectiveRouterConfig(handle), initial);
      assert.deepEqual((await worker())?.compaction, original);
      const bundle = await client.exportConfig();
      await client.importConfig({
        ...bundle,
        modelsConfig: {
          providers: {
            [choice.provider]: {
              ...provider,
              models: [
                { id: choice.modelId, reasoning: true, contextWindow: 32_000, maxTokens: 4096 },
              ],
            },
          },
        },
      });
      assert.equal(handle.configStatus.appliedGeneration, handle.configStatus.desiredGeneration);
      assert.deepEqual(await effectiveRouterConfig(handle), fresh);
    },
    { faux: false, userHomeDir: null, maxActiveWorkers: 0 },
  );
});

test("the Router sees only saved profiles, and a closed project stops refreshing", async () => {
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const { id } = await engine.projects.create({ workspaces: [dir] });
      using lease = await engine.acquireProject(id);
      const { handle } = lease;
      const profiles = async () => {
        const agent = await handle.root.agent(BACKGROUND_CONTEXT);
        return agent.sections
          .find((s) => s.key === "model-profiles")
          ?.render(
            {
              conversationId: handle.root.id,
              agent,
              env: undefined,
              shown: {},
              read: handle.harness,
            },
            BACKGROUND_CONTEXT,
          );
      };
      assert.match((await profiles()) ?? "", /No Worker profile has a model/);
      await client.putModelProfiles({
        profiles: [
          { id: "Quick", description: "Small tasks", model: { provider: "p", modelId: "m" } },
        ],
      });
      await handle.configApplied();
      assert.match((await profiles()) ?? "", /- Quick: Small tasks/);
      await client.deleteProject(id);
      const previous = handle.configStatus;
      await client.reloadModels();
      assert.deepEqual(handle.configStatus, previous);
    },
    { faux: false, userHomeDir: null },
  );
});
