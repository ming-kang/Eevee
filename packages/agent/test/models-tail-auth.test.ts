import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { ModelRuntime } from "../src/models/index.ts";
import { withTempDir } from "./harness.ts";

test("getProbeAuth rebuilds draft auth from unwrapped credentials and config headers", async () => {
  await withTempDir(async (dir) => {
    await writeFile(
      join(dir, "models.json"),
      JSON.stringify({
        providers: {
          anthropic: {
            apiKey: "saved-models-key",
            headers: { "X-Saved": "old", "X-Keep": "keep" },
            authHeader: true,
          },
          local: {
            baseUrl: "http://127.0.0.1:1/v1",
            api: "openai-completions",
            apiKey: "local-saved-key",
            headers: { "X-Local": "saved" },
            models: [{ id: "m" }],
          },
        },
      }),
    );
    const runtime = await ModelRuntime.open({
      dir,
      env: { OPENAI_API_KEY: "env-openai-key" },
    });

    const replaced = await runtime.getProbeAuth("anthropic", {
      headers: { "X-Draft": "new" },
    });
    assert.deepEqual(replaced.headers, {
      "X-Draft": "new",
      Authorization: "Bearer saved-models-key",
    });
    assert.equal(replaced.apiKey, undefined);

    const disabledAuthHeader = await runtime.getProbeAuth("anthropic", {
      headers: {},
      authHeader: false,
    });
    assert.equal(
      disabledAuthHeader.headers === undefined || !("X-Saved" in disabledAuthHeader.headers),
      true,
    );
    assert.equal(disabledAuthHeader.apiKey, "saved-models-key");

    const explicitDraft = await runtime.getProbeAuth("anthropic", {
      apiKey: "draft-key",
      headers: { "X-Saved": "draft" },
      authHeader: false,
    });
    assert.deepEqual(explicitDraft, { apiKey: "draft-key", headers: { "X-Saved": "draft" } });

    const localDraft = await runtime.getProbeAuth("local", { apiKey: "local-draft" });
    assert.equal(localDraft.apiKey, "local-draft");
    assert.deepEqual(localDraft.headers, { "X-Local": "saved" });

    const builtinEnv = await runtime.getProbeAuth("openai", {});
    assert.equal(builtinEnv.apiKey, "env-openai-key");

    await runtime.credentials.modify("anthropic", async () => ({
      type: "api_key",
      key: "stored-key",
    }));
    const stored = await runtime.getProbeAuth("anthropic", { headers: { "X-Probe": "1" } });
    assert.equal(stored.apiKey, undefined);
    assert.deepEqual(stored.headers, { "X-Probe": "1", Authorization: "Bearer stored-key" });

    const summary = await runtime.getAuthSummary("anthropic");
    assert.equal(summary.hasStored, true);
    assert.equal(summary.source, "auth.json");
    assert.equal((await runtime.getAuthSummary("openai")).hasStored, false);
  });
});
