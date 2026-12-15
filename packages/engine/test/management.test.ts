import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  createProvider,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  getCurrentSystemPrompt,
  type Provider,
} from "@earendil-works/pi-ai";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { AuthStorage } from "@eevee/agent/models";
import { DreamerUsageDoc } from "@eevee/core";
import {
  ConfigBundleSchema,
  DeleteProjectResponseSchema,
  EngineSettingsSchema,
  GetProjectResponseSchema,
  ListProvidersResponseSchema,
  ModelProfilesDocumentSchema,
  type NetworkProxy,
  OkResponseSchema,
  ProjectMemoryResponseSchema,
  parseWithSchema,
  StartLoginResponseSchema,
} from "@eevee/protocol";
import { EeveeApiError, type LoginStreamEvent } from "@eevee/protocol/client";
import { engineKnobs, KV_SETTINGS } from "../src/engine-config.ts";
import { Engine } from "../src/index.ts";
import { bindProcessNetworkProxy } from "../src/network-proxy.ts";
import { EngineStore } from "../src/store.ts";
import {
  FakeMcpServer,
  MODEL_ID,
  mcpTool,
  startTestEngine,
  type TestEngineContext,
  waitFor,
  withTempDir,
  withTestEngine,
} from "./helpers.ts";

let sharedCtx: TestEngineContext | undefined;
async function sharedEngine(): Promise<TestEngineContext> {
  sharedCtx ??= await startTestEngine({ modelIds: [MODEL_ID, "faux-2"] });
  return sharedCtx;
}
after(async () => {
  await sharedCtx?.close();
});

function createOAuthTestProvider(id: string, faux: ReturnType<typeof fauxProvider>): Provider {
  const [fauxModel] = faux.provider.getModels();
  assert.ok(fauxModel);
  return createProvider({
    id,
    name: "OAuth Test Provider",
    baseUrl: "https://oauth-test.example.com",
    models: [{ ...fauxModel, id: "oauth-model-1", provider: id }],
    api: faux.provider,
    auth: {
      apiKey: {
        name: "OAuth Test API Key",
        login: async (interaction) => ({
          type: "api_key",
          key: await interaction.prompt({ type: "secret", message: "Paste API key" }),
        }),
        resolve: async ({ credential }) =>
          credential?.key ? { auth: { apiKey: credential.key }, source: "stored key" } : undefined,
      },
      oauth: {
        name: "Test OAuth",
        loginLabel: "Sign in with Test OAuth",
        login: async (interaction) => {
          interaction.notify({
            type: "auth_url",
            url: "https://oauth-test.example.com/authorize",
            instructions: "Open URL and paste code",
          });
          const code = await interaction.prompt({
            type: "manual_code",
            message: "Enter authorization code",
          });
          return {
            type: "oauth",
            access: `access-${code}`,
            refresh: `refresh-${code}`,
            expires: Date.now() + 3_600_000,
          };
        },
        refresh: async (credential) => ({ ...credential, expires: Date.now() + 3_600_000 }),
        toAuth: async (credential) => ({ apiKey: credential.access }),
      },
    },
  });
}

test("providers list, API key login/logout, interactive OAuth, cancel, and the auth concurrency lock", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const credentials = new AuthStorage(join(home, "auth.json"));
    const models = createModels({ credentials });
    models.setProvider(createOAuthTestProvider("oauth-test", faux));
    let refreshedOnce = false;
    models.setProvider(
      createProvider({
        id: "refreshable",
        name: "Refreshable",
        models: [],
        fetchModels: async () => {
          refreshedOnce = true;
          const [fauxModel] = faux.provider.getModels();
          assert.ok(fauxModel);
          return [{ ...fauxModel, id: "dynamic-1", name: "Dynamic 1", provider: "refreshable" }];
        },
        api: faux.provider,
        auth: {
          apiKey: {
            name: "Refreshable Key",
            resolve: async ({ credential }) =>
              credential?.key
                ? { auth: { apiKey: credential.key }, source: "auth.json" }
                : undefined,
          },
        },
      }),
    );

    await withTestEngine(
      async ({ client, url }) => {
        const wrongMethod = await fetch(`${url}/api/providers`, { method: "PUT" });
        assert.equal(wrongMethod.status, 405);
        assert.equal(wrongMethod.headers.get("allow"), "GET, POST");

        const initial = await client.listProviders();
        parseWithSchema(ListProvidersResponseSchema, initial);
        const oauthEntry = initial.providers.find((p) => p.id === "oauth-test");
        assert.ok(oauthEntry);
        assert.equal(oauthEntry.configured, false);
        assert.equal(oauthEntry.authMethods.oauth, true);
        assert.equal(oauthEntry.modelCount, 1);
        assert.equal((await client.listModels({ available: true })).models.length, 0);

        parseWithSchema(
          OkResponseSchema,
          await client.setProviderApiKey("refreshable", { key: "sk-refresh" }),
        );
        const refreshRes = await client.refreshModels({ providers: ["refreshable"], force: true });
        assert.equal(refreshedOnce, true);
        assert.deepEqual(refreshRes.errors, {});
        assert.equal(
          (await client.listModels({ provider: "refreshable", available: true })).models[0]?.id,
          "dynamic-1",
        );

        const session = await client.startProviderLogin("oauth-test", { type: "oauth" });
        parseWithSchema(StartLoginResponseSchema, session);
        const seenEvents: LoginStreamEvent[] = [];
        for await (const evt of client.streamLoginSession("oauth-test", session.sessionId)) {
          seenEvents.push(evt);
          if (evt.type === "prompt") {
            await client.submitLoginInput("oauth-test", session.sessionId, {
              promptId: evt.prompt.promptId,
              value: "code-42",
            });
          }
        }
        assert.deepEqual(
          seenEvents.map((e) => e.type),
          ["auth", "prompt", "complete"],
        );
        const oauthAfter = (await client.listProviders()).providers.find(
          (p) => p.id === "oauth-test",
        );
        assert.equal(oauthAfter?.configured, true);
        assert.equal(oauthAfter?.authType, "oauth");
        const storedCred = await credentials.read("oauth-test");
        assert.equal(storedCred?.type, "oauth");
        if (storedCred?.type === "oauth") assert.equal(storedCred.access, "access-code-42");

        const cancelSession = await client.startProviderLogin("oauth-test", { type: "api_key" });
        let sawPrompt = () => {};
        const promptReady = new Promise<void>((resolve) => {
          sawPrompt = resolve;
        });
        const cancelEvents: LoginStreamEvent[] = [];
        const streamDone = (async () => {
          for await (const evt of client.streamLoginSession(
            "oauth-test",
            cancelSession.sessionId,
          )) {
            cancelEvents.push(evt);
            if (evt.type === "prompt") sawPrompt();
          }
        })();
        await promptReady;
        const isAuthInProgress = (err: unknown): boolean =>
          err instanceof EeveeApiError &&
          err.status === 409 &&
          err.error.code === "auth_in_progress";
        await assert.rejects(
          client.startProviderLogin("oauth-test", { type: "oauth" }),
          isAuthInProgress,
        );
        await assert.rejects(
          client.setProviderApiKey("oauth-test", { key: "k-blocked" }),
          isAuthInProgress,
        );
        await assert.rejects(client.logoutProvider("oauth-test"), isAuthInProgress);
        assert.deepEqual(await client.setProviderApiKey("refreshable", { key: "k-other" }), {
          ok: true,
        });
        await client.cancelLoginSession("oauth-test", cancelSession.sessionId);
        await streamDone;
        const lastCancel = cancelEvents.at(-1);
        assert.equal(lastCancel?.type, "error");
        if (lastCancel?.type === "error") assert.equal(lastCancel.error.code, "login_cancelled");

        assert.deepEqual(await client.setProviderApiKey("oauth-test", { key: "k-after" }), {
          ok: true,
        });
        parseWithSchema(OkResponseSchema, await client.logoutProvider("oauth-test"));
        assert.equal(
          (await client.listProviders()).providers.find((p) => p.id === "oauth-test")?.configured,
          false,
        );
      },
      { dir, dataDir: home, models, credentials },
    );
  });
});

test("settings, model profiles, project update, and memory take effect live on the next LLM request", async () => {
  await withTempDir(async (dir) => {
    const ws1 = join(dir, "ws1");
    const ws2 = join(dir, "ws2");
    await Promise.all([ws1, ws2].map((ws) => mkdir(ws, { recursive: true })));
    const seenPrompts: string[] = [];
    const seenModels: string[] = [];
    const brain: FauxResponseFactory = (context, _opts, _state, model) => {
      seenPrompts.push(getCurrentSystemPrompt(context.messages));
      seenModels.push(model.id);
      return fauxAssistantMessage("ack");
    };
    const sharedCtx = await sharedEngine();
    sharedCtx.faux?.setResponses(Array.from({ length: 30 }, () => brain));
    const { client, engine } = sharedCtx;
    {
      const projectId = (
        await client.createProject({ workspaces: [ws1], title: "Alpha", memory: "Memory v1" })
      ).project.id;
      const sendAndWait = async (text: string) => {
        const handle = await engine.openProject(projectId);
        await client.sendRouterMessage(projectId, { text });
        await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      };

      await sendAndWait("turn 1");
      assert.ok(seenPrompts[0]?.includes("Memory v1"));
      assert.ok(seenPrompts[0]?.includes("Project: Alpha"));

      const usage = await client.getProjectUsage(projectId);
      const routerKey = `faux/${MODEL_ID}`;
      assert.ok((usage.usage.models[routerKey]?.totalTokens ?? 0) > 0);
      assert.equal(usage.byRole?.router.totalTokens, usage.usage.models[routerKey]?.totalTokens);
      assert.deepEqual(usage.byRole?.worker, { totalTokens: 0, cost: 0 });
      const daily = await client.getProjectDailyUsage(projectId);
      assert.deepEqual(daily.daily, usage.daily);
      assert.equal(daily.daily[0]?.totalTokens, usage.byRole?.router.totalTokens);

      const memUpdate = await client.putProjectMemory(projectId, { memory: "Memory v2 strict" });
      parseWithSchema(ProjectMemoryResponseSchema, memUpdate);
      assert.equal(memUpdate.memory, "Memory v2 strict");

      const profilesUpdate = await client.putModelProfiles({
        profiles: [
          {
            id: "fast-worker",
            model: { provider: "faux", modelId: "faux-2" },
            description: "Quick edits",
          },
        ],
        notes: "Prefer fast-worker for simple tasks.",
      });
      parseWithSchema(ModelProfilesDocumentSchema, profilesUpdate);

      const updatedProj = await client.updateProject(projectId, {
        title: "Beta",
        workspaces: [ws2],
      });
      parseWithSchema(GetProjectResponseSchema, updatedProj);
      assert.equal(updatedProj.project.title, "Beta");

      const settingsUpdate = await client.patchSettings({
        backgroundAfterMs: 5,
        models: { router: { provider: "faux", modelId: "faux-2" } },
      });
      parseWithSchema(EngineSettingsSchema, settingsUpdate);

      await sendAndWait("turn 2");
      assert.ok(seenPrompts[1]?.includes("Memory v2 strict"));
      assert.ok(seenPrompts[1]?.includes("Project: Beta"));
      assert.ok(seenPrompts[1]?.includes("- fast-worker: Quick edits"));
      assert.ok(seenPrompts[1]?.includes("Prefer fast-worker for simple tasks."));
      assert.equal(seenModels[1], "faux-2");

      const cleared = await client.putProjectMemory(projectId, { memory: null });
      assert.equal(cleared.memory, null);
      await sendAndWait("turn 3");
      assert.equal(seenPrompts[2]?.includes("Memory v2 strict"), false);
    }
  });
});

test("tool settings merge with project overrides and propagate live", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const sharedCtx = await sharedEngine();
    const { client, engine } = sharedCtx;
    {
      const created = await client.createProject({
        workspaces: [ws],
        title: "Tool policy",
        tools: { router: { ls: true } },
      });
      const projectId = created.project.id;
      assert.deepEqual(created.project.tools, { router: { ls: true } });

      await client.patchSettings({
        tools: {
          router: { ls: false, grep: false },
          worker: { bash: false, powershell: true },
        },
      });
      const handle = await engine.openProject(projectId);
      const toolNames = async () =>
        (await handle.root.agent(BACKGROUND_CONTEXT)).tools.map((tool) => tool.name);
      const initialNames = await toolNames();
      assert.ok(initialNames.includes("ls"));
      assert.equal(initialNames.includes("grep"), false);

      const overridden = await client.updateProject(projectId, {
        tools: { router: { read: false, ls: false }, worker: { grep: true } },
      });
      assert.deepEqual(overridden.project.tools, {
        router: { read: false, ls: false },
        worker: { grep: true },
      });
      const only = await handle.root.agent(BACKGROUND_CONTEXT);
      for (const name of ["read", "ls", "grep"]) {
        assert.equal(
          only.callable.some((tool) => tool.name === name),
          false,
          name,
        );
      }

      const globallyUpdated = await client.patchSettings({ tools: { router: { grep: true } } });
      assert.deepEqual(globallyUpdated.tools, {
        router: { ls: false, grep: true },
        worker: { bash: false, powershell: true },
      });
      assert.ok(
        (await handle.root.agent(BACKGROUND_CONTEXT)).callable.some((t) => t.name === "grep"),
      );

      const cleared = await client.updateProject(projectId, { tools: null });
      assert.equal(cleared.project.tools, undefined);
      const inheritedNames = await toolNames();
      assert.ok(inheritedNames.includes("read"));
      assert.ok(inheritedNames.includes("grep"));
      assert.equal(inheritedNames.includes("ls"), false);
      assert.deepEqual((await client.exportConfig()).settings.tools, globallyUpdated.tools);
    }
  });
});

test("project deletion closes open handle, removes its storage directory, and leaves workspace files untouched", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "workspace");
    await mkdir(ws, { recursive: true });
    const keepFile = join(ws, "important.txt");
    await writeFile(keepFile, "user code stays untouched", "utf8");
    const sharedCtx = await sharedEngine();
    sharedCtx.faux?.setResponses(
      Array.from({ length: 5 }, () => () => fauxAssistantMessage("saved")),
    );
    const { client, engine, home } = sharedCtx;
    {
      const projectId = (await client.createProject({ workspaces: [ws], title: "Temp" })).project
        .id;
      const handle = await engine.openProject(projectId);
      await client.sendRouterMessage(projectId, { text: "hi" });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);

      const storageId = engine.store.getProjectStorageId(projectId);
      assert.ok(storageId);
      const projectDataDir = join(home, "projects", storageId);
      assert.equal(existsSync(projectDataDir), true);

      const deleted = await client.deleteProject(projectId);
      parseWithSchema(DeleteProjectResponseSchema, deleted);
      assert.equal(deleted.ok, true);
      assert.equal(engine.isProjectOpen(projectId), false);
      assert.equal(existsSync(projectDataDir), false);
      assert.equal(await readFile(keepFile, "utf8"), "user code stays untouched");
      await assert.rejects(
        client.getProject(projectId),
        (err: unknown) => err instanceof EeveeApiError && err.status === 404,
      );
      await assert.rejects(
        client.deleteProject(projectId),
        (err: unknown) => err instanceof EeveeApiError && err.status === 404,
      );
    }
  });
});

test("saved settings and backups preserve an optional Dreamer model until it is removed", async () => {
  await withTestEngine(async ({ client, engine }) => {
    const router = { provider: "faux", modelId: MODEL_ID };
    const worker = { provider: "faux", modelId: "other" };
    const dreamer = { provider: "faux", modelId: "dream" };
    const settings = { models: { router, worker, dreamer }, maxActiveWorkers: 3 };
    engine.store.setKv(KV_SETTINGS, settings);
    assert.deepEqual(await client.getSettings(), settings);
    const backup = await client.exportConfig();
    assert.deepEqual(backup.settings, settings);
    const restored = await client.importConfig({ ...backup, settings });
    assert.deepEqual(restored.settings, settings);
    assert.deepEqual((await client.patchSettings({ models: { dreamer: null } })).models, {
      router,
      worker,
    });
  });
});

test("stored Worker retention ratios are discarded without blocking projects or dropping settings", async () => {
  await withTestEngine(async ({ client, engine, dir }) => {
    const settings = {
      maxActiveWorkers: 2,
      workerContextTokens: 12_000,
      routerInstructions: "Keep this setting",
    };
    engine.store.setKv(KV_SETTINGS, { ...settings, workerKeepRecentRatio: 0.2 });
    assert.deepEqual(await client.getSettings(), settings);
    const projectId = (await client.createProject({ title: "Legacy", workspaces: [dir] })).project
      .id;
    await engine.openProject(projectId);
    assert.deepEqual(await client.patchSettings({ backgroundAfterMs: 25 }), {
      ...settings,
      backgroundAfterMs: 25,
    });
  });
});

test("Dreamer model resolution requires a setting instead of inheriting main model defaults", async () => {
  await withTempDir(async (dir) => {
    const store = EngineStore.open(join(dir, "engine.db"));
    try {
      const router = { provider: "faux", modelId: MODEL_ID };
      const worker = { provider: "faux", modelId: "worker" };
      const models = createModels();
      const knobs = engineKnobs(store, { defaultModelSlots: { router, worker } }, () => models);
      assert.deepEqual(knobs.current().modelSlots, { router, worker });
      const dreamer = { provider: "faux", modelId: "dream" };
      store.setKv(KV_SETTINGS, { models: { dreamer } });
      assert.deepEqual(knobs.current().modelSlots, { router, worker, dreamer });
    } finally {
      store.close();
    }
  });
});

test("Dreamer usage is merged into project totals and attributed to its own role", async () => {
  await withTestEngine(async ({ client, engine, dir }) => {
    const projectId = (await client.createProject({ title: "Dreamer usage", workspaces: [dir] }))
      .project.id;
    const handle = await engine.openProject(projectId);
    const usage = {
      ...fauxAssistantMessage("dream").usage,
      input: 7,
      output: 5,
      cacheRead: 3,
      cacheWrite: 2,
      totalTokens: 17,
      cost: { input: 0.05, output: 0.04, cacheRead: 0.02, cacheWrite: 0.01, total: 0.12 },
    };
    await handle.harness.commit(async (tx) => {
      const doc = await tx.doc(DreamerUsageDoc);
      doc.models["faux/dream"] = usage;
    }, BACKGROUND_CONTEXT);
    const report = await client.getProjectUsage(projectId);
    assert.equal(report.usage.models["faux/dream"]?.totalTokens, 17);
    assert.equal(report.usage.models["faux/dream"]?.cost.total, 0.12);
    assert.deepEqual(report.byRole?.dreamer, { totalTokens: 17, cost: 0.12 });
    assert.deepEqual(report.byRole?.router, { totalTokens: 0, cost: 0 });
    assert.deepEqual(report.byRole?.worker, { totalTokens: 0, cost: 0 });
    assert.deepEqual(report.byRole?.compaction, { totalTokens: 0, cost: 0 });
  });
});

test("config export omits auth.json secrets, rejects invalid imports upfront, and round-trips into a fresh home", async () => {
  await withTempDir(async (dir) => {
    const homeA = join(dir, "home-a");
    const homeB = join(dir, "home-b");
    await Promise.all([homeA, homeB].map((home) => mkdir(home, { recursive: true })));
    await writeFile(
      join(homeA, "models.json"),
      JSON.stringify(
        {
          providers: {
            custom: {
              baseUrl: "http://127.0.0.1:9001/v1",
              api: "openai-completions",
              models: [{ id: "custom-1" }],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    await writeFile(
      join(homeA, "auth.json"),
      JSON.stringify({ custom: { type: "api_key", key: "SUPER_SECRET_DO_NOT_EXPORT" } }),
      "utf8",
    );
    const server = new FakeMcpServer([mcpTool("ping", "Ping")]);
    const factory = () => server.createTransport();
    let exportedBundle: unknown;

    await withTestEngine(
      async ({ client }) => {
        await client.putSettings({
          backgroundAfterMs: 12_000,
          routerContextTokens: 90_000,
          models: { router: { provider: "custom", modelId: "custom-1" } },
          tools: {
            router: { ls: false, grep: true },
            worker: { bash: false, powershell: true },
          },
        });
        await client.putModelProfiles({
          profiles: [
            {
              id: "coder",
              model: { provider: "custom", modelId: "custom-1", thinkingLevel: "medium" },
              description: "Primary coder",
            },
          ],
          notes: "Use coder profile.",
        });
        await client.putMcpConfig({
          servers: { tools: { command: "tools-mcp", exposure: "direct" } },
        });
        const bundle = await client.exportConfig();
        parseWithSchema(ConfigBundleSchema, bundle);
        assert.equal(JSON.stringify(bundle).includes("SUPER_SECRET_DO_NOT_EXPORT"), false);
        exportedBundle = bundle;
      },
      { dir, dataDir: homeA, createMcpTransport: factory },
    );

    await withTestEngine(
      async ({ client, engine }) => {
        await assert.rejects(
          client.importConfig({
            version: 1,
            settings: { backgroundAfterMs: 99 },
            modelProfiles: { profiles: [] },
            mcpServers: {},
            modelsConfig: {
              providers: {
                broken: {
                  baseUrl: "http://127.0.0.1:1/v1",
                  api: "unknown-api",
                  models: [{ id: "x" }],
                },
              },
            },
          }),
          (err: unknown) => err instanceof EeveeApiError && err.status === 400,
        );
        assert.deepEqual(await client.getSettings(), {});
        const parsedBundle = parseWithSchema(ConfigBundleSchema, exportedBundle);
        assert.deepEqual(await client.importConfig(parsedBundle), parsedBundle);
        assert.deepEqual(await client.exportConfig(), parsedBundle);
        assert.ok(engine.modelRuntime.resolveModel({ provider: "custom", modelId: "custom-1" }));
        assert.equal(
          (await client.getMcpState()).status.find((s) => s.name === "tools")?.status,
          "connected",
        );
        if (process.platform !== "win32") {
          assert.equal((await stat(join(homeB, "models.json"))).mode & 0o777, 0o600);
        }
      },
      { dir, dataDir: homeB, createMcpTransport: factory },
    );
  });
});

test("updateProject workspaces reconfigures an already-open project cwd and AGENTS.md discovery", async () => {
  await withTempDir(async (dir) => {
    const ws1 = join(dir, "ws1");
    const ws2 = join(dir, "ws2");
    await Promise.all([ws1, ws2].map((ws) => mkdir(ws, { recursive: true })));
    await writeFile(join(ws1, "AGENTS.md"), "WS1_ONLY_CONTEXT_MARKER\n", "utf8");
    await writeFile(join(ws2, "AGENTS.md"), "WS2_LIVE_CONTEXT_MARKER\n", "utf8");
    const seenPrompts: string[] = [];
    const brain: FauxResponseFactory = (context) => {
      seenPrompts.push(getCurrentSystemPrompt(context.messages));
      return fauxAssistantMessage("ack");
    };
    const sharedCtx = await sharedEngine();
    sharedCtx.faux?.setResponses(Array.from({ length: 30 }, () => brain));
    const { client, engine } = sharedCtx;
    {
      const projectId = (await client.createProject({ workspaces: [ws1], title: "LiveWS" })).project
        .id;
      const handle = await engine.openProject(projectId);
      await client.sendRouterMessage(projectId, { text: "turn 1" });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      assert.equal((await handle.root.agent(BACKGROUND_CONTEXT)).cwd, ws1);
      assert.ok(seenPrompts[0]?.includes("WS1_ONLY_CONTEXT_MARKER"));

      await client.updateProject(projectId, { workspaces: [ws2] });
      assert.equal(engine.isProjectOpen(projectId), true);
      assert.equal((await handle.root.agent(BACKGROUND_CONTEXT)).cwd, ws2);
      await client.sendRouterMessage(projectId, { text: "turn 2" });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      assert.ok(seenPrompts[1]?.includes("WS2_LIVE_CONTEXT_MARKER"));
      assert.equal(seenPrompts[1]?.includes("WS1_ONLY_CONTEXT_MARKER"), false);
    }
  });
});

test("GET /projects/summary/stream multiplexes snapshots, creations, live updates, deletions, and shutdown", async () => {
  await withTempDir(async (dir) => {
    const ws1 = join(dir, "ws1");
    const ws2 = join(dir, "ws2");
    await Promise.all([ws1, ws2].map((ws) => mkdir(ws, { recursive: true })));
    const sharedCtx = await sharedEngine();
    sharedCtx.faux?.setResponses(
      Array.from({ length: 30 }, () => () => fauxAssistantMessage("ack")),
    );
    const { client, engine } = sharedCtx;
    {
      const p1 = (await client.createProject({ workspaces: [ws1], title: "SummaryOne" })).project
        .id;
      const events: import("@eevee/protocol/client").ProjectSummariesStreamEvent[] = [];
      const abort = new AbortController();
      const streamLoop = (async () => {
        for await (const evt of client.streamProjectSummaries({ signal: abort.signal })) {
          events.push(evt);
        }
      })();
      await waitFor(() => events.length >= 1, "initial summaries snapshot");
      assert.equal(events[0]?.type, "snapshot");
      if (events[0]?.type === "snapshot") assert.ok(Object.hasOwn(events[0].summaries, p1));

      const p2 = (await client.createProject({ workspaces: [ws2], title: "SummaryTwo" })).project
        .id;
      await waitFor(
        () => events.some((evt) => evt.type === "summary" && evt.projectId === p2),
        "summary event for p2",
      );
      const { ticket } = await client.createTicket(p1, { title: "Job" });
      await client.sendTicket(p1, ticket.id, {
        content: "Do job",
        target: { kind: "new", title: "Do job", assignment: "Do job" },
      });
      await waitFor(
        () =>
          events.some(
            (evt) =>
              evt.type === "summary" &&
              evt.projectId === p1 &&
              evt.summary.runningTicketCount === 1,
          ),
        "live summary update for p1 running Ticket",
      );
      await waitFor(
        async () => (await client.getTicket(p1, ticket.id)).ticket.status === "review",
        "Ticket reached review",
      );
      await client.deleteProject(p2);
      await waitFor(
        () => events.some((evt) => evt.type === "removed" && evt.projectId === p2),
        "removed event for p2",
      );
      abort.abort();
      await streamLoop.catch(() => undefined);
      assert.equal(engine.isProjectOpen(p1), true);
    }
  });
});

test("Engine.recoverProjects opens projects with bounded concurrency and aggregates failures", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const setup = await Engine.open({ dataDir: home, userHomeDir: null });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      ids.push((await setup.projects.create({ workspaces: [ws], title: `Proj${i}` })).id);
    }
    await setup.close();

    let inFlight = 0;
    let maxInFlight = 0;
    const concurrentEngine = await Engine.open({
      dataDir: home,
      userHomeDir: null,
      openProjectStorage: async (sessionDbPath) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 30));
        try {
          return await openNodeSqliteStorage(sessionDbPath);
        } finally {
          inFlight -= 1;
        }
      },
    });
    try {
      await concurrentEngine.recoverProjects();
      assert.ok(maxInFlight > 1 && maxInFlight <= 4, `maxInFlight=${maxInFlight}`);
      assert.ok(ids.every((id) => concurrentEngine.isProjectOpen(id)));
    } finally {
      await concurrentEngine.close();
    }

    const failingEngine = await Engine.open({
      dataDir: home,
      userHomeDir: null,
      openProjectStorage: async (sessionDbPath, project) => {
        if (project.id === ids[1] || project.id === ids[3]) throw new Error(`boom-${project.id}`);
        return openNodeSqliteStorage(sessionDbPath);
      },
    });
    try {
      await assert.rejects(
        failingEngine.recoverProjects(),
        (err: unknown) => err instanceof AggregateError && err.errors.length === 2,
      );
      assert.equal(failingEngine.isProjectOpen(ids[0] ?? ""), true);
      assert.equal(failingEngine.isProjectOpen(ids[1] ?? ""), false);
    } finally {
      await failingEngine.close();
    }
  });
});

test("proxy setting reaches the engine process and stdio MCP servers, and is undone on clear and close", async () => {
  await withTempDir(async (dir) => {
    const seenEnvs: Record<string, string | undefined>[] = [];
    const envServer = new FakeMcpServer([mcpTool("ping", "Ping tool")]);
    const proxyUrl = "http://user:secret@127.0.0.1:7890";
    const terminalProxy = process.env.HTTPS_PROXY;
    await withTestEngine(
      async ({ client }) => {
        await client.upsertMcpServer("envcheck", {
          config: { command: "envcheck-cmd", exposure: "direct" },
        });
        for (const url of [
          "socks5://127.0.0.1:1080",
          "127.0.0.1:7890",
          "http://127.0.0.1:7890/x",
        ]) {
          await assert.rejects(
            client.patchSettings({ proxy: { url } }),
            (err: unknown) =>
              err instanceof EeveeApiError &&
              err.status === 400 &&
              err.error.code === "invalid_proxy",
          );
        }
        const saved = await client.patchSettings({
          proxy: { url: ` ${proxyUrl} `, noProxy: " corp.example, 10.0.0.1 " },
        });
        assert.deepEqual(saved.proxy, { url: proxyUrl, noProxy: "corp.example,10.0.0.1" });
        assert.equal(process.env.HTTPS_PROXY, proxyUrl);
        assert.equal(seenEnvs.at(-1)?.HTTPS_PROXY, proxyUrl);
        assert.equal(seenEnvs.at(-1)?.NO_PROXY, "localhost,127.0.0.1,::1,corp.example,10.0.0.1");

        const exported = await client.exportConfig();
        assert.equal(exported.settings.proxy?.url, "[REDACTED]");
        await client.importConfig(exported);
        assert.equal((await client.getSettings()).proxy?.url, proxyUrl);

        await client.patchSettings({ proxy: null });
        assert.equal(process.env.HTTPS_PROXY, terminalProxy);
        assert.equal(seenEnvs.at(-1)?.HTTPS_PROXY, undefined);
        await client.patchSettings({ proxy: { url: proxyUrl } });
        assert.equal(process.env.HTTPS_PROXY, proxyUrl);
      },
      {
        dir,
        userHomeDir: null,
        env: { BASE_KEY: "base" },
        createMcpTransport: (spec) => {
          seenEnvs.push({ ...spec.env });
          return envServer.createTransport();
        },
      },
    );
    assert.equal(process.env.HTTPS_PROXY, terminalProxy);
  });
});

test("process network proxy routes fetch and child env through the proxy, then restores both", async () => {
  const requests: string[] = [];
  const proxyServer = createServer((req, res) => {
    requests.push(req.url ?? "");
    res.end("via-proxy");
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  const proxyUrl = `http://127.0.0.1:${(proxyServer.address() as AddressInfo).port}`;
  const env: NodeJS.ProcessEnv = { http_proxy: "http://terminal.invalid:1", PATH: "bin" };
  let configured: NetworkProxy | undefined = { url: proxyUrl, noProxy: "corp.example" };
  const binding = bindProcessNetworkProxy(() => configured, env);
  try {
    const response = await fetch("http://upstream.invalid/v1/models");
    assert.equal(await response.text(), "via-proxy");
    assert.deepEqual(requests, ["http://upstream.invalid/v1/models"]);
    const noProxy = "localhost,127.0.0.1,::1,corp.example";
    assert.deepEqual(env, {
      PATH: "bin",
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      NO_PROXY: noProxy,
      http_proxy: proxyUrl,
      https_proxy: proxyUrl,
      no_proxy: noProxy,
    });
    assert.equal(binding.environment().HTTPS_PROXY, proxyUrl);

    configured = undefined;
    binding.refresh();
    assert.deepEqual(env, { http_proxy: "http://terminal.invalid:1", PATH: "bin" });
    assert.deepEqual(binding.environment(), {});
    await fetch("http://upstream.invalid/v1/models", { signal: AbortSignal.timeout(5_000) }).catch(
      () => undefined,
    );
    assert.equal(requests.length, 1);
  } finally {
    binding.dispose();
    proxyServer.close();
  }
});
