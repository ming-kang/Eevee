import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { apiError, withTestEngine } from "./helpers.ts";

const local = {
  id: "local",
  baseUrl: "http://127.0.0.1:1/v1",
  api: "openai-completions",
  models: [{ id: "chat" }],
};

test("provider creation saves a separate credential, and deletion does not leave it for a reused ID", async () => {
  await withTestEngine(
    async ({ client, engine, home }) => {
      const credential = { key: "local-test-key" };
      const { provider } = await client.createProvider({ ...local, credential });
      assert.equal(provider.authSource, "auth.json");
      assert.equal(provider.canSignOut, true);
      assert.equal(provider.configured, true);
      assert.equal(provider.models[0]?.available, true);
      assert.equal(JSON.stringify(provider).includes(credential.key), false);
      assert.equal(
        (await readFile(join(home, "models.json"), "utf8")).includes(credential.key),
        false,
      );
      assert.equal((await engine.models().getAuth(local.id))?.auth.apiKey, credential.key);
      await client.deleteProvider(local.id);
      assert.equal(await engine.modelRuntime.credentials.read(local.id), undefined);
      assert.equal((await client.createProvider(local)).provider.configured, false);
      await client.deleteProvider(local.id);
      await assert.rejects(
        client.createProvider({ ...local, apiKey: "$KEY", credential }),
        apiError(400),
      );
    },
    { faux: false, env: {} },
  );
});

test("even plaintext config backups leave stored accounts and unrelated provider IDs behind", async () => {
  const options = { faux: false, env: {}, userHomeDir: null } as const;
  await withTestEngine(async ({ client }) => {
    const key = "synthetic-local-key";
    await client.createProvider({ ...local, credential: { key } });
    await client.setProviderApiKey("openai", { key: "synthetic-builtin-key" });
    const bundle = await client.exportConfig({ includeSecrets: true });
    assert.equal(JSON.stringify(bundle).includes(key), false);
    assert.equal(JSON.stringify(bundle).includes("synthetic-builtin-key"), false);
    assert.deepEqual(Object.keys(bundle.modelsConfig?.providers ?? {}), [local.id]);
    await withTestEngine(async ({ client: fresh }) => {
      await fresh.importConfig(bundle);
      assert.equal((await fresh.getProviderDetail(local.id)).provider.configured, false);
      assert.equal((await fresh.getProviderDetail("openai")).provider.configured, false);
    }, options);
  }, options);
});

test("an unresolved custom header does not make the provider list or editor inaccessible", async () => {
  await withTestEngine(
    async ({ client }) => {
      const { provider } = await client.createProvider({
        ...local,
        credential: { key: "test-key" },
        headers: { "X-Account": "$ACCOUNT" },
      });
      assert.equal(provider.configured, false);
      assert.equal(provider.models[0]?.available, false);
      const list = await client.listProviders();
      assert.equal(list.providers.find((item) => item.id === local.id)?.configured, false);
      const probe = await client.probeProvider(local.id);
      assert.equal(probe.ok, false);
      assert.equal(probe.error?.code, "provider_credentials_unresolved");
      assert.match(probe.error.detail ?? "", /ACCOUNT/);
      const fixed = await client.updateProvider(local.id, { headers: null });
      assert.equal(fixed.provider.configured, true);
    },
    { faux: false, env: {} },
  );
});

test("failed credential writes restore models.json and the active runtime so creation can be retried", async (t) => {
  await withTestEngine(
    async ({ client, engine, home }) => {
      const file = join(home, "models.json");
      const input = { ...local, credential: { key: "local-test-key" } };
      const store = engine.modelRuntime.credentials;
      const fail = t.mock.method(store, "modify", async () => {
        throw new Error("credential write failed");
      });
      await assert.rejects(engine.providers.create(input), /credential write failed/);
      await assert.rejects(readFile(file), { code: "ENOENT" });
      assert.equal(engine.models().getProvider(local.id), undefined);
      await client.createProvider({ ...local, id: "other" });
      const original = await readFile(file, "utf8");
      await assert.rejects(engine.providers.create(input), /credential write failed/);
      assert.equal(await readFile(file, "utf8"), original);
      assert.equal(engine.modelRuntime.config().providers[local.id], undefined);
      fail.mock.restore();
      assert.equal((await client.createProvider(input)).provider.configured, true);
    },
    { faux: false, env: {} },
  );
});

test("replacing or signing out clears inline keys but preserves configured references and built-in credentials", async () => {
  await withTestEngine(
    async ({ client, engine }) => {
      await client.createProvider({ ...local, apiKey: "old-key" });
      await client.setProviderApiKey(local.id, { key: "new-key" });
      assert.equal(engine.modelRuntime.config().providers.local?.apiKey, undefined);
      assert.equal((await engine.models().getAuth(local.id))?.auth.apiKey, "new-key");
      await client.logoutProvider(local.id);
      assert.equal((await client.getProviderDetail(local.id)).provider.configured, false);
      await client.updateProvider(local.id, { apiKey: "inline-only" });
      await client.logoutProvider(local.id);
      assert.equal((await client.getProviderDetail(local.id)).provider.configured, false);
      await client.updateProvider(local.id, { apiKey: "$LOCAL_KEY" });
      await client.setProviderApiKey(local.id, { key: "temporary" });
      await client.logoutProvider(local.id);
      assert.equal(engine.modelRuntime.config().providers.local?.apiKey, "$LOCAL_KEY");
      assert.equal((await engine.models().getAuth(local.id))?.auth.apiKey, "from-env");
      assert.equal((await client.getProviderDetail(local.id)).provider.canSignOut, false);
      const template = `prefix-\${LOCAL_KEY}`;
      const configured = await client.updateProvider(local.id, { apiKey: template });
      assert.equal(configured.provider.canSignOut, false);
      await client.setProviderApiKey(local.id, { key: "override" });
      await client.logoutProvider(local.id);
      assert.equal(engine.modelRuntime.config().providers.local?.apiKey, template);
      await client.updateProvider("openai", { name: "Test" });
      await client.setProviderApiKey("openai", { key: "saved" });
      await client.deleteProvider("openai");
      assert.equal((await client.getProviderDetail("openai")).provider.authSource, "auth.json");
    },
    { faux: false, env: { LOCAL_KEY: "from-env" } },
  );
});
