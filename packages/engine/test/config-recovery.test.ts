import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { ConfigBundle } from "@eevee/protocol";
import { Engine } from "../src/engine.ts";
import { interruptEngine, withTempDir } from "./helpers.ts";

const bundle: ConfigBundle = {
  version: 1,
  settings: { models: { router: { provider: "imported", modelId: "imp-model" } } },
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
};

function interruptImport(home: string) {
  const module = new URL("../src/engine.ts", import.meta.url);
  interruptEngine(
    home,
    `
      import { Engine } from ${JSON.stringify(module.href)};
      const engine = await Engine.open({ userHomeDir: null });
      await engine.settings.put({ backgroundAfterMs: 10 });
      const set = engine.store.setKv.bind(engine.store);
      engine.store.setKv = (key, value) => {
        if (key === "settings") process.exit(42);
        set(key, value);
      };
      await engine.settings.importConfig(${JSON.stringify(bundle)});
    `,
  );
}

test("startup finishes an interrupted import once, only if models.json still matches", async () => {
  await withTempDir(async (dir) => {
    for (const edited of [false, true]) {
      const home = join(dir, edited ? "edited" : "unchanged");
      interruptImport(home);
      const file = join(home, "models.json");
      assert.match(await readFile(file, "utf8"), /imp-model/);
      if (edited) await writeFile(file, JSON.stringify({ providers: {} }));

      const options = { env: { EEVEE_HOME: home }, userHomeDir: null };
      const recovered = await Engine.open(options);
      try {
        assert.deepEqual(
          recovered.settings.get(),
          edited ? { backgroundAfterMs: 10 } : bundle.settings,
        );
        assert.equal(Boolean(recovered.models().getModel("imported", "imp-model")), !edited);
        await recovered.settings.put({ backgroundAfterMs: 99 });
      } finally {
        await recovered.close();
      }
      const restarted = await Engine.open(options);
      try {
        assert.deepEqual(restarted.settings.get(), { backgroundAfterMs: 99 });
        if (!edited) {
          await restarted.providers.createModel("imported", { id: "after-crash" });
          assert.match(await readFile(file, "utf8"), /after-crash/);
        }
      } finally {
        await restarted.close();
      }
    }
  });
});
