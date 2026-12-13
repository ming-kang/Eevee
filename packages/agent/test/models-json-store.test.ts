import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  deleteCustomModel,
  deleteModelOverride,
  deleteProviderConfig,
  importCustomModels,
  mutateModelsJson,
  patchCustomModel,
  readModelsJsonDocument,
  upsertCustomModel,
  upsertModelOverride,
  upsertProviderConfig,
  writeModelsJsonFile,
} from "../src/models/index.ts";
import { withTempDir } from "./harness.ts";

const localProvider = {
  baseUrl: "http://localhost:1/v1",
  api: "openai-completions",
} as const;

async function assertMode600(path: string): Promise<void> {
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600, path);
}

test("models.json mutations preserve JSONC comments, BOM, CRLF, and trailing commas", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "models.json");
    const original = [
      "\ufeff{",
      "  // provider comment",
      '  "providers": {',
      '    "local": {',
      '      "baseUrl": "http://localhost:1/v1",',
      '      "api": "openai-completions",',
      '      "apiKey": "$OLD_KEY", // credential comment',
      '      "models": [',
      '        { "id": "one" },',
      "      ],",
      "    },",
      "  },",
      "}",
      "",
    ].join("\r\n");
    await writeFile(file, original);
    await upsertProviderConfig(file, "local", { name: "Local gateway", apiKey: null });
    const updated = await readFile(file, "utf8");
    assert.ok(updated.startsWith("\ufeff{"));
    assert.ok(updated.includes("// provider comment"));
    assert.ok(updated.includes("// credential comment"));
    assert.ok(updated.includes('"models": [\r\n'));
    assert.ok(updated.includes("      ],\r\n"));
    assert.ok(updated.includes('"name": "Local gateway"'));
    assert.ok(!updated.includes("OLD_KEY"));
    assert.equal(await readFile(`${file}.bak`, "utf8"), original);
    await upsertProviderConfig(file, "local", { name: "Renamed again" });
    assert.equal(await readFile(`${file}.bak`, "utf8"), original);
  });
});

test("models.json concurrent mutations retain every update", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "models.json");
    await upsertProviderConfig(file, "local", { ...localProvider, models: [{ id: "one" }] });
    await Promise.all([
      upsertProviderConfig(file, "local", { name: "Local" }),
      upsertProviderConfig(file, "local", { headers: { "X-Test": "yes" } }),
      upsertCustomModel(file, "local", { id: "two", contextWindow: 2000 }),
    ]);
    const local = (await readModelsJsonDocument(file)).config.providers.local;
    assert.ok(local);
    assert.equal(local.name, "Local");
    assert.deepEqual(local.headers, { "X-Test": "yes" });
    assert.deepEqual(local.models?.map((model) => model.id).sort(), ["one", "two"]);
  });
});

test("models.json schema and compose failures roll back without touching disk", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "models.json");
    const original = '{ // keep me\n  "providers": {}\n}\n';
    await writeFile(file, original);
    await assert.rejects(
      mutateModelsJson(file, (draft) => {
        draft.providers.local = { baseUrl: 42 } as never;
      }),
      /expected a string/,
    );
    assert.equal(await readFile(file, "utf8"), original);
    await assert.rejects(stat(`${file}.bak`));
    await assert.rejects(
      mutateModelsJson(file, (draft) => {
        draft.providers.broken = { models: [{ id: "x" }] };
      }),
      /custom providers need a baseUrl/,
    );
    assert.equal(await readFile(file, "utf8"), original);
  });
});

test("models.json CRUD helpers merge, prune, delete, and report missing files", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "models.json");
    await upsertProviderConfig(file, "local", { ...localProvider, apiKey: "one" });
    await upsertProviderConfig(file, "local", { apiKey: null, name: "Local" });
    await upsertCustomModel(file, "local", { id: "model", name: "First" });
    await upsertCustomModel(file, "local", { id: "model", name: "Second", reasoning: true });
    await upsertModelOverride(file, "local", "model", { contextWindow: 4000 });
    await upsertModelOverride(file, "local", "model", { maxTokens: 100 });
    let config = (await readModelsJsonDocument(file)).config;
    assert.equal(config.providers.local?.apiKey, undefined);
    assert.equal(config.providers.local?.models?.[0]?.name, "Second");
    assert.equal(config.providers.local?.modelOverrides?.model?.contextWindow, 4000);
    assert.equal(config.providers.local?.modelOverrides?.model?.maxTokens, 100);
    await deleteModelOverride(file, "local", "model");
    await deleteCustomModel(file, "local", "model");
    config = (await readModelsJsonDocument(file)).config;
    assert.equal(config.providers.local?.modelOverrides, undefined);
    assert.equal(config.providers.local?.models, undefined);
    assert.equal(config.providers.local?.name, "Local");
    await deleteProviderConfig(file, "local");
    assert.deepEqual((await readModelsJsonDocument(file)).config, { providers: {} });

    const missing = join(dir, "missing.json");
    assert.deepEqual(await readModelsJsonDocument(missing), {
      exists: false,
      config: { providers: {} },
      rawText: "",
    });
    await assert.rejects(stat(missing));
  });
});

test("models.json and .bak enforce 0o600 permissions on POSIX and writeModelsJsonFile locks and backs up", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "models.json");
    await upsertProviderConfig(file, "local", {
      ...localProvider,
      apiKey: "secret-1",
      models: [{ id: "m1" }],
    });
    await assertMode600(file);
    await upsertProviderConfig(file, "local", { name: "Updated" });
    await assertMode600(file);
    await assertMode600(`${file}.bak`);

    const file2 = join(dir, "imported-models.json");
    await writeFile(file2, '{"providers":{}}', { mode: 0o644 });
    await writeModelsJsonFile(file2, {
      providers: {
        imported: { ...localProvider, apiKey: "imported-secret", models: [{ id: "m2" }] },
      },
    });
    assert.equal(await readFile(`${file2}.bak`, "utf8"), '{"providers":{}}');
    assert.equal(
      (await readModelsJsonDocument(file2)).config.providers.imported?.apiKey,
      "imported-secret",
    );
    await assertMode600(file2);
    await assertMode600(`${file2}.bak`);
  });
});

test("upsertCustomModel replaces cleanly without resurrecting cleared fields, and patchCustomModel clears with null", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "models.json");
    await upsertProviderConfig(file, "local", localProvider);
    await upsertCustomModel(file, "local", {
      id: "m1",
      name: "Model One",
      reasoning: true,
      contextWindow: 64_000,
      headers: { "X-Custom": "1" },
    });
    await upsertCustomModel(file, "local", { id: "m1", name: "Model One Replaced" });
    assert.deepEqual((await readModelsJsonDocument(file)).config.providers.local?.models?.[0], {
      id: "m1",
      name: "Model One Replaced",
    });
    await patchCustomModel(file, "local", "m1", {
      reasoning: true,
      contextWindow: 32_000,
      headers: { "X-A": "1" },
    });
    await patchCustomModel(file, "local", "m1", {
      reasoning: null,
      headers: null,
      maxTokens: 4096,
    });
    assert.deepEqual((await readModelsJsonDocument(file)).config.providers.local?.models?.[0], {
      id: "m1",
      name: "Model One Replaced",
      contextWindow: 32_000,
      maxTokens: 4096,
    });
  });
});

test("importCustomModels appends only non-existing models atomically and reports imported count", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "models.json");
    await upsertProviderConfig(file, "local", {
      ...localProvider,
      models: [{ id: "existing", name: "Keep Existing" }],
    });
    const first = await importCustomModels(file, "local", [
      { id: "existing", name: "Should Not Overwrite" },
      { id: "added-1", name: "Added One", contextWindow: 16_000 },
      { id: "added-1", name: "Duplicate In Batch" },
      { id: "added-2", name: "Added Two" },
    ]);
    assert.equal(first.imported, 2);
    assert.deepEqual(first.config.providers.local?.models, [
      { id: "existing", name: "Keep Existing" },
      { id: "added-1", name: "Added One", contextWindow: 16_000 },
      { id: "added-2", name: "Added Two" },
    ]);
    assert.equal(
      (await importCustomModels(file, "local", [{ id: "existing" }, { id: "added-1" }])).imported,
      0,
    );
  });
});
