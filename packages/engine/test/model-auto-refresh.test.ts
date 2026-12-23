import assert from "node:assert/strict";
import { test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { ThinkingLevelConfig } from "@eevee/protocol";
import { type TestEngineOptions, waitFor, withTestEngine } from "./helpers.ts";

const [shipped] = getBuiltinModels("anthropic") as Model<Api>[];
assert.ok(shipped);
const next = {
  ...shipped,
  id: "claude-next",
  name: "Claude Next",
  reasoning: true,
  thinkingLevelMap: { off: null, max: "max" },
};

function publish(): Response {
  return Response.json([next], {
    headers: { "last-modified": new Date(Date.now() + 60_000).toUTCString() },
  });
}

function engineOptions(fetch: () => Response, env = {}): TestEngineOptions {
  return { faux: false, env, autoRefreshModels: true, fetch: async () => fetch() };
}

test("the Engine fetches new models for configured providers when it starts", async () => {
  await withTestEngine(
    async ({ client }) => {
      await waitFor(async () => {
        const { models } = await client.listModels({ provider: "anthropic", available: true });
        return models.some(({ id }) => id === next.id);
      }, "the new model");
    },
    engineOptions(publish, { ANTHROPIC_API_KEY: "sk-test" }),
  );
});

test("saving a key brings in the provider's new models, whose thinking levels can be overridden", async () => {
  let requests = 0;
  await withTestEngine(
    async ({ client }) => {
      assert.equal(requests, 0);
      await client.setProviderApiKey("anthropic", { key: "sk-test" });
      assert.equal(requests, 1);
      const { provider } = await client.getProviderDetail("anthropic");
      const model = provider.models.find(({ id }) => id === next.id);
      assert.ok(model);
      assert.equal(model.available, true);
      assert.equal(model.isBuiltin, true);
      assert.equal(model.thinkingLevels.max.enabled, true);

      const thinkingLevels: ThinkingLevelConfig = {
        ...model.thinkingLevels,
        max: { enabled: false },
      };
      const updated = await client.updateProviderModel("anthropic", next.id, { thinkingLevels });
      const overridden = updated.provider.models.find(({ id }) => id === next.id);
      assert.equal(overridden?.thinkingLevels.max.enabled, false);
      assert.equal(overridden?.supportedThinkingLevels.includes("max"), false);
    },
    engineOptions(() => {
      requests++;
      return publish();
    }),
  );
});

test("a key is saved even when pi.dev fails, and only a manual refresh reports it", async () => {
  await withTestEngine(
    async ({ client }) => {
      await client.setProviderApiKey("anthropic", { key: "sk-test" });
      const { provider } = await client.getProviderDetail("anthropic");
      assert.equal(provider.configured, true);
      assert.equal(provider.models.length, getBuiltinModels("anthropic").length);
      const { errors } = await client.refreshModels({ providers: ["anthropic"], force: true });
      assert.equal(errors.anthropic?.code, "provider_refresh_failed");
    },
    engineOptions(() => new Response("", { status: 500 })),
  );
});
