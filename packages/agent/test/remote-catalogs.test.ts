import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { type Api, type Model, PI_AI_VERSION } from "@earendil-works/pi-ai";
import {
  getBuiltinModelDataGeneratedAt,
  getBuiltinModels,
} from "@earendil-works/pi-ai/providers/all";
import { ModelRuntime, upsertModelOverride } from "../src/models/index.ts";
import { withTempDir } from "./harness.ts";

const DAY_MS = 24 * 60 * 60_000;
const shippedAt = getBuiltinModelDataGeneratedAt() ?? 0;
const [shipped] = getBuiltinModels("anthropic") as Model<Api>[];
assert.ok(shipped);
const env = { ANTHROPIC_API_KEY: "sk-test" };

function catalogResponse(models: readonly unknown[], publishedAt = shippedAt + DAY_MS): Response {
  return Response.json(models, {
    headers: { etag: '"v1"', "last-modified": new Date(publishedAt).toUTCString() },
  });
}

function fakePiDev(respond: () => Response | Promise<Response>) {
  const requests: { url: URL; headers: Headers }[] = [];
  const pi = {
    requests,
    respond,
    fetch: (async (input, init) => {
      requests.push({ url: new URL(String(input)), headers: new Headers(init?.headers) });
      return pi.respond();
    }) as typeof globalThis.fetch,
  };
  return pi;
}

test("configured built-in providers pick up new and updated models from pi.dev beneath models.json", async () => {
  await withTempDir(async (dir) => {
    await writeFile(
      join(dir, "models.json"),
      JSON.stringify({
        providers: {
          anthropic: {
            baseUrl: "https://proxy.test",
            modelOverrides: { "claude-next": { name: "My Claude" } },
          },
          local: {
            baseUrl: "http://127.0.0.1:1/v1",
            api: "openai-completions",
            apiKey: "local-key",
            models: [{ id: "m" }],
          },
        },
      }),
    );
    const pi = fakePiDev(() =>
      catalogResponse([
        { ...shipped, contextWindow: 123_456 },
        { ...shipped, id: "claude-next", name: "Claude Next" },
        { ...shipped, id: "from-the-future", type: "hologram" },
        { id: "incomplete" },
      ]),
    );
    const runtime = await ModelRuntime.open({ dir, env, fetch: pi.fetch });
    assert.equal(pi.requests.length, 0);
    const { errors } = await runtime.models().refresh();
    assert.equal(errors.size, 0);

    assert.deepEqual(
      pi.requests.map(({ url }) => url.pathname),
      ["/api/models/providers/anthropic"],
    );
    assert.equal(pi.requests[0]?.url.searchParams.get("pi-version"), PI_AI_VERSION);

    const next = runtime.resolveModel({ provider: "anthropic", modelId: "claude-next" });
    assert.equal(next?.name, "My Claude");
    assert.equal(next?.baseUrl, "https://proxy.test");
    assert.equal(
      runtime.resolveModel({ provider: "anthropic", modelId: shipped.id })?.contextWindow,
      123_456,
    );
    assert.equal(
      runtime.models().getModels("anthropic").length,
      getBuiltinModels("anthropic").length + 1,
    );
    assert.equal(
      runtime.builtinModel({ provider: "anthropic", modelId: "claude-next" })?.name,
      "Claude Next",
    );
  });
});

test("the saved catalog works offline, is revalidated after an hour, and survives a failed check", async () => {
  await withTempDir(async (dir) => {
    const pi = fakePiDev(() => catalogResponse([{ ...shipped, id: "claude-next" }]));
    const open = () => ModelRuntime.open({ dir, env, fetch: pi.fetch });
    const hasNext = (runtime: ModelRuntime) =>
      runtime.resolveModel({ provider: "anthropic", modelId: "claude-next" }) !== undefined;
    await (await open()).models().refresh();

    const runtime = await open();
    assert.equal(hasNext(runtime), true);
    await runtime.models().refresh();
    assert.equal(pi.requests.length, 1);

    const saved = await runtime.modelsStore.read("anthropic");
    assert.ok(saved);
    await runtime.modelsStore.write("anthropic", {
      ...saved,
      checkedAt: Date.now() - 30 * 60_000,
    });
    await runtime.models().refresh();
    assert.equal(pi.requests.length, 1);

    const checkedAt = Date.now() - 2 * 60 * 60_000;
    await runtime.modelsStore.write("anthropic", { ...saved, checkedAt });

    pi.respond = () => new Response("", { status: 503 });
    const failed = await runtime.models().refresh();
    assert.match(String(failed.errors.get("anthropic")), /HTTP 503/);
    assert.equal(hasNext(runtime), true);

    pi.respond = () => new Response(null, { status: 304 });
    assert.equal((await runtime.models().refresh()).errors.size, 0);
    assert.equal(pi.requests.at(-1)?.headers.get("if-none-match"), '"v1"');
    assert.equal(hasNext(runtime), true);
    assert.ok(((await runtime.modelsStore.read("anthropic"))?.checkedAt ?? 0) > checkedAt);
    await runtime.models().refresh();
    assert.equal(pi.requests.length, 3);
    await runtime.models().refresh({ force: true });
    assert.equal(pi.requests.length, 4);
  });
});

test("a catalog older than the installed Pi data is ignored", async () => {
  await withTempDir(async (dir) => {
    const pi = fakePiDev(() =>
      catalogResponse([{ ...shipped, name: "Stale" }], shippedAt - DAY_MS),
    );
    const runtime = await ModelRuntime.open({ dir, env, fetch: pi.fetch });
    await runtime.models().refresh();
    assert.equal(pi.requests.length, 1);
    assert.equal(
      runtime.resolveModel({ provider: "anthropic", modelId: shipped.id })?.name,
      shipped.name,
    );
  });
});

test("a catalog that arrives after a config edit still reaches the rebuilt models", async () => {
  await withTempDir(async (dir) => {
    const requested = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    const pi = fakePiDev(() => {
      requested.resolve();
      return response.promise;
    });
    const runtime = await ModelRuntime.open({ dir, env, fetch: pi.fetch });
    const refreshing = runtime.models().refresh();
    await requested.promise;
    await runtime.editConfig(upsertModelOverride("anthropic", shipped.id, { name: "Renamed" }));
    response.resolve(catalogResponse([{ ...shipped, id: "claude-next" }]));
    await refreshing;
    const name = (modelId: string) =>
      runtime.resolveModel({ provider: "anthropic", modelId })?.name;
    assert.equal(name(shipped.id), "Renamed");
    assert.equal(name("claude-next"), shipped.name);
  });
});

test("a pi.dev model on another API does not invalidate a provider's saved authHeader", async () => {
  await withTempDir(async (dir) => {
    await writeFile(
      join(dir, "models.json"),
      JSON.stringify({ providers: { anthropic: { authHeader: true } } }),
    );
    const pi = fakePiDev(() =>
      catalogResponse([{ ...shipped, id: "claude-next", api: "google-generative-ai" }]),
    );
    const runtime = await ModelRuntime.open({ dir, env, fetch: pi.fetch });
    await runtime.models().refresh();
    await runtime.reload();
    assert.deepEqual(runtime.configDiagnostics(), []);
    await runtime.editConfig(upsertModelOverride("anthropic", shipped.id, { name: "Renamed" }));
    assert.equal(runtime.config().providers.anthropic?.authHeader, true);
  });
});
