import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, sep } from "node:path";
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
import { AgentDoc, UsageDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { AuthStorage } from "@eevee/agent/models";
import type { ConfigBundle, NetworkProxy } from "@eevee/protocol";
import { API_PREFIX, type ProjectId, WORKER_PROFILE_DESCRIPTIONS } from "@eevee/protocol";
import type { LoginStreamEvent } from "@eevee/protocol/client";
import { Engine } from "../src/engine.ts";
import { engineKnobs, KV_SETTINGS } from "../src/engine-config.ts";
import { bindProcessNetworkProxy } from "../src/network-proxy.ts";
import { EngineStore } from "../src/store.ts";
import {
  apiError,
  createRouterWork,
  FakeMcpServer,
  MODEL_ID,
  mcpTool,
  seedWorkerProfile,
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
      async ({ client, url, engine }) => {
        const wrongMethod = await fetch(`${url}${API_PREFIX}/providers`, { method: "PUT" });
        assert.equal(wrongMethod.status, 405);
        assert.equal(wrongMethod.headers.get("allow"), "GET, POST");

        const provider = async (id: string) =>
          (await client.listProviders()).providers.find((p) => p.id === id);
        const oauthEntry = await provider("oauth-test");
        assert.ok(oauthEntry);
        assert.equal(oauthEntry.configured, false);
        assert.equal(oauthEntry.authMethods.oauth, true);
        assert.equal(oauthEntry.modelCount, 1);
        assert.equal((await client.listModels({ available: true })).models.length, 0);

        await client.setProviderApiKey("refreshable", { key: "sk-refresh" });
        const router = { provider: "refreshable", modelId: "dynamic-1" };
        await client.patchSettings({ models: { router } });
        const { id } = await engine.projects.create({ workspaces: [dir] });
        using lease = await engine.acquireProject(id);
        const project = lease.handle;
        const budget = async () =>
          (await project.harness.snapshot(AgentDoc, project.root.id, BACKGROUND_CONTEXT))
            ?.compaction;
        assert.equal(await budget(), undefined);
        const refreshRes = await client.refreshModels({ providers: ["refreshable"], force: true });
        assert.equal(refreshedOnce, true);
        await project.configApplied();
        assert.ok(await budget());
        assert.deepEqual(refreshRes.errors, {});
        assert.equal(
          (await client.listModels({ provider: "refreshable", available: true })).models[0]?.id,
          "dynamic-1",
        );

        const session = await client.startProviderLogin("oauth-test", { type: "oauth" });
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
        const oauthAfter = await provider("oauth-test");
        assert.equal(oauthAfter?.configured, true);
        assert.equal(oauthAfter?.authType, "oauth");
        const storedCred = await credentials.read("oauth-test");
        assert.equal(storedCred?.type, "oauth");
        if (storedCred?.type === "oauth") assert.equal(storedCred.access, "access-code-42");

        const cancelSession = await client.startProviderLogin("oauth-test", { type: "api_key" });
        const cancelEvents: LoginStreamEvent[] = [];
        const streamDone = (async () => {
          for await (const evt of client.streamLoginSession(
            "oauth-test",
            cancelSession.sessionId,
          )) {
            cancelEvents.push(evt);
          }
        })();
        await waitFor(
          () => cancelEvents.some((evt) => evt.type === "prompt"),
          "cancel login prompt",
        );
        const isAuthInProgress = apiError(409, "auth_in_progress");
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
        await client.logoutProvider("oauth-test");
        assert.equal((await provider("oauth-test"))?.configured, false);
      },
      { dir, dataDir: home, models, credentials },
    );
  });
});

test("settings, worker model bindings, project updates, and instructions take effect live on the next LLM request", async () => {
  await withTempDir(async (dir) => {
    const ws1 = join(dir, "ws1");
    const ws2 = join(dir, "ws2");
    await Promise.all([ws1, ws2].map((ws) => mkdir(ws, { recursive: true })));
    await writeFile(join(ws1, "AGENTS.md"), "WS1_ONLY_CONTEXT_MARKER\n", "utf8");
    await writeFile(join(ws2, "AGENTS.md"), "WS2_LIVE_CONTEXT_MARKER\n", "utf8");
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
        await client.createProject({
          workspaces: [ws1],
          title: "Alpha",
          sharedInstructions: "Shared directive v1",
        })
      ).project.id;
      const sendAndWait = async (text: string) => {
        using lease = await engine.acquireProject(projectId);
        const { handle } = lease;
        await client.sendRouterMessage(projectId, { text });
        await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      };

      using lease = await engine.acquireProject(projectId);
      const { handle } = lease;
      const empty = await client.getProjectUsage(projectId);
      assert.deepEqual(empty.daily, []);
      assert.deepEqual(empty.byRole.router, { totalTokens: 0, cost: 0 });
      await sendAndWait("turn 1");
      const { workDir } = (await client.getProject(projectId)).project;
      assert.equal((await handle.root.agent(BACKGROUND_CONTEXT)).cwd, workDir);
      assert.ok(seenPrompts[0]?.includes("Shared directive v1"));
      assert.ok(seenPrompts[0]?.includes("Project: Alpha"));
      assert.ok(seenPrompts[0]?.includes("WS1_ONLY_CONTEXT_MARKER"));

      const usage = await client.getProjectUsage(projectId);
      const routerKey = `faux/${MODEL_ID}`;
      assert.ok((usage.usage.models[routerKey]?.totalTokens ?? 0) > 0);
      assert.equal(usage.byRole.router.totalTokens, usage.usage.models[routerKey]?.totalTokens);
      assert.deepEqual(usage.byRole.worker, { totalTokens: 0, cost: 0 });
      assert.equal(usage.daily[0]?.totalTokens, usage.byRole.router.totalTokens);

      await client.updateProject(projectId, { sharedInstructions: "Shared directive v2" });

      await client.patchSettings({
        models: { workers: { Quick: { provider: "faux", modelId: "faux-2" } } },
      });

      const updatedProj = await client.updateProject(projectId, {
        title: "Beta",
        workspaces: { revision: 1, roots: [{ path: ws2 }] },
      });
      assert.equal(updatedProj.project.title, "Beta");
      assert.equal(updatedProj.project.sharedInstructions, "Shared directive v2");
      assert.equal((await handle.root.agent(BACKGROUND_CONTEXT)).cwd, workDir);

      await client.patchSettings({
        backgroundAfterMs: 5,
        models: { router: { provider: "faux", modelId: "faux-2" } },
      });

      await sendAndWait("turn 2");
      assert.ok(seenPrompts[1]?.includes("Shared directive v2"));
      assert.equal(seenPrompts[1]?.includes("Shared directive v1"), false);
      assert.ok(seenPrompts[1]?.includes("Project: Beta"));
      assert.ok(seenPrompts[1]?.includes(`- Quick: ${WORKER_PROFILE_DESCRIPTIONS.Quick}`));
      assert.ok(seenPrompts[1]?.includes("WS2_LIVE_CONTEXT_MARKER"));
      assert.equal(seenPrompts[1]?.includes("WS1_ONLY_CONTEXT_MARKER"), false);
      assert.equal(seenModels[1], "faux-2");

      const cleared = await client.updateProject(projectId, { sharedInstructions: null });
      assert.equal(cleared.project.sharedInstructions, undefined);
      await sendAndWait("turn 3");
      assert.equal(seenPrompts[2]?.includes("Shared directive v2"), false);
      assert.ok(seenPrompts[2]?.includes("WS2_LIVE_CONTEXT_MARKER"));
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

      await client.patchSettings({
        tools: {
          router: { ls: false, grep: false },
          worker: { bash: false, powershell: true },
        },
      });
      using lease = await engine.acquireProject(projectId);
      const { handle } = lease;
      const toolNames = async () =>
        (await handle.root.agent(BACKGROUND_CONTEXT)).tools.map((tool) => tool.name);
      const initialNames = await toolNames();
      assert.ok(initialNames.includes("ls"));
      assert.equal(initialNames.includes("grep"), false);

      await client.updateProject(projectId, {
        tools: { router: { read: false, ls: false }, worker: { grep: true } },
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
      await engine.withProject(projectId, async (handle) => {
        await client.sendRouterMessage(projectId, { text: "hi" });
        await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      });
      assert.equal(engine.isProjectOpen(projectId), true);
      const projectDataDir = join(home, "projects", projectId);
      assert.equal(existsSync(projectDataDir), true);

      const deleted = await client.deleteProject(projectId);
      assert.equal(deleted.ok, true);
      assert.equal(engine.isProjectOpen(projectId), false);
      assert.equal(existsSync(projectDataDir), false);
      assert.equal(await readFile(keepFile, "utf8"), "user code stays untouched");
      await assert.rejects(client.getProject(projectId), apiError(404));
      await assert.rejects(client.deleteProject(projectId), apiError(404));
    }
  });
});

test("the Router model in settings overrides the default until it is cleared", async () => {
  await withTempDir(async (dir) => {
    const store = EngineStore.open(join(dir, "engine.db"));
    try {
      const fallback = { provider: "faux", modelId: MODEL_ID };
      const router = { provider: "faux", modelId: "custom-router" };
      const knobs = engineKnobs(store, {
        defaultModelSlots: { router: fallback, workers: { Balanced: fallback } },
      });
      assert.deepEqual(knobs.current().modelSlots, {
        router: fallback,
        workers: { Balanced: fallback },
      });
      store.setKv(KV_SETTINGS, { models: { router, workers: { Balanced: router } } });
      assert.deepEqual(knobs.current().modelSlots, {
        router,
        workers: { Balanced: router },
      });
      store.setKv(KV_SETTINGS, {});
      assert.deepEqual(knobs.current().modelSlots, {
        router: fallback,
        workers: { Balanced: fallback },
      });
    } finally {
      store.close();
    }
  });
});

test("worker model patches merge per tier, clear tiers independently, and reject unknown keys", async () => {
  const router = { provider: "faux", modelId: "router-model" };
  const quick = { provider: "faux", modelId: "quick-model" };
  const balanced = { provider: "faux", modelId: "balanced-model", thinkingLevel: "low" as const };
  const precise = { provider: "faux", modelId: "precise-model" };

  await withTestEngine(async ({ client, url }) => {
    assert.deepEqual((await client.patchSettings({ models: { router } })).models, { router });
    assert.deepEqual(
      (await client.patchSettings({ models: { workers: { Balanced: balanced } } })).models,
      { router, workers: { Balanced: balanced } },
    );
    assert.deepEqual(
      (await client.patchSettings({ models: { workers: { Quick: quick } } })).models,
      { router, workers: { Quick: quick, Balanced: balanced } },
    );
    const clearedBalanced = await client.patchSettings({
      models: { workers: { Balanced: null } },
    });
    assert.deepEqual(clearedBalanced.models, { router, workers: { Quick: quick } });

    for (const bad of [
      { workers: { Turbo: quick } },
      { workers: { quick } },
      { profiles: { Quick: quick } },
    ]) {
      const res = await fetch(`${url}${API_PREFIX}/settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ models: bad }),
      });
      assert.equal(res.status, 400);
    }
    assert.deepEqual((await client.getSettings()).models, { router, workers: { Quick: quick } });

    assert.deepEqual(
      (await client.patchSettings({ models: { workers: { Precise: precise } } })).models,
      { router, workers: { Quick: quick, Precise: precise } },
    );
    assert.deepEqual((await client.patchSettings({ models: { workers: null } })).models, {
      router,
    });

    await client.patchSettings({ models: { workers: { Quick: quick } } });
    assert.deepEqual(
      (await client.patchSettings({ models: { workers: { Quick: null } } })).models,
      { router },
    );

    await client.patchSettings({ models: { workers: { Balanced: balanced } } });
    assert.equal((await client.patchSettings({ models: null })).models, undefined);
    assert.deepEqual(await client.getSettings(), {});

    assert.equal((await fetch(`${url}${API_PREFIX}/models/profiles`)).status, 404);
    assert.equal(
      (
        await fetch(`${url}${API_PREFIX}/models/profiles`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ profiles: [] }),
        })
      ).status,
      404,
    );
  });
});

test("readiness and dispatch work with only one worker tier configured", async () => {
  const model = { provider: "faux", modelId: MODEL_ID };
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const initial = await client.ready();
      assert.equal(initial.ready, false);
      assert.deepEqual(
        initial.issues.map(({ area, code, params }) => [area, code, params?.role]),
        [["worker_model", "model_unconfigured", "Worker"]],
      );

      await client.patchSettings({ models: { workers: { Quick: model } } });
      assert.deepEqual(await client.ready(), { ready: true, issues: [] });

      const { project } = await client.createProject({ workspaces: [dir], title: "OneTier" });
      using work = await createRouterWork(engine, project.id);
      const ticket = await work.create({ content: "# Quick only\n" });
      const started = await work.send(
        ticket.id,
        { kind: "start", title: "Quick job", profile: "Quick" },
        "Do quick work",
      );
      assert.equal(started.ticket.workers[0]?.profile, "Quick");
      await waitFor(
        async () =>
          (await client.getTicket(project.id, ticket.id)).ticket.workers.some(
            (worker) => worker.reply !== undefined,
          ),
        "Quick worker reply",
      );

      await assert.rejects(
        work.send(
          ticket.id,
          { kind: "start", title: "Unconfigured Balanced", profile: "Balanced" },
          "Should not start",
        ),
        /Worker profile "Balanced" has no model/,
      );
    },
    {
      defaultModelSlots: { router: model },
      responseFactory: () => fauxAssistantMessage("done"),
    },
  );
});

test("project usage accepts image tokens as part of output, not extra spend", async () => {
  await withTestEngine(async ({ engine, client, dir }) => {
    const { id } = await engine.projects.create({ workspaces: [dir] });
    using lease = await engine.acquireProject(id);
    const project = lease.handle;
    await project.harness.commit(async (tx) => {
      const ledger = await tx.doc(UsageDoc, project.root.id);
      ledger.models["test/multimodal"] = {
        input: 10,
        output: 20,
        imageOutput: 15,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 30,
        cost: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0, total: 1 },
      };
    }, BACKGROUND_CONTEXT);
    const report = await client.getProjectUsage(id);
    assert.equal(report.usage.models["test/multimodal"]?.imageOutput, 15);
    assert.deepEqual(report.byRole.router, { totalTokens: 30, cost: 1 });
  });
});

test("Worker usage is merged into project totals and attributed to its own role", async () => {
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const projectId = (await client.createProject({ title: "Worker usage", workspaces: [dir] }))
        .project.id;
      using work = await createRouterWork(engine, projectId);
      const ticket = await work.create({ content: `# Usage work\n` });
      await work.send(
        ticket.id,
        { kind: "start", profile: "Balanced", title: "Usage work" },
        "Usage work",
      );
      await waitFor(
        async () => (await client.getProjectUsage(projectId)).byRole.router.totalTokens > 0,
        "Router to process the Worker report",
      );
      const ticketTotals = (await client.getProjectTicketUsage(projectId)).tickets[ticket.id];
      assert.ok(ticketTotals && ticketTotals.totalTokens > 0);
      const report = await client.getProjectUsage(projectId);
      assert.deepEqual(report.byRole.worker, {
        totalTokens: ticketTotals.totalTokens,
        cost: ticketTotals.cost,
      });
      assert.deepEqual(report.byRole.compaction, { totalTokens: 0, cost: 0 });
      assert.equal(
        report.usage.models[`faux/${MODEL_ID}`]?.totalTokens,
        ticketTotals.totalTokens + report.byRole.router.totalTokens,
      );
    },
    { responseFactory: () => fauxAssistantMessage("done") },
  );
});

test("project instructions stay separate in one workspace across restart and global config restore", async () => {
  await withTempDir(async (dir) => {
    const options = { dir, userHomeDir: null };
    const workspace = join(dir, "workspace");
    await mkdir(workspace);
    const workspaces = [workspace];
    const { a, b, backup } = await withTestEngine(async ({ client }) => {
      const { project: a } = await client.createProject({
        workspaces,
        sharedInstructions: "RULE_A",
      });
      const { project: b } = await client.createProject({
        workspaces,
        sharedInstructions: "RULE_B",
      });
      await client.putSettings({ backgroundAfterMs: 250 });
      const backup = await client.exportConfig();
      assert.doesNotMatch(JSON.stringify(backup), /RULE_A|RULE_B/);
      assert.doesNotMatch(
        JSON.stringify(await client.exportConfig({ includeSecrets: true })),
        /RULE_A|RULE_B/,
      );
      await client.updateProject(a.id, { sharedInstructions: null });
      assert.equal((await client.getProject(b.id)).project.sharedInstructions, "RULE_B");
      await client.putSettings({ backgroundAfterMs: 500 });
      return { a, b, backup };
    }, options);

    await withTestEngine(async ({ client }) => {
      await client.importConfig(backup);
      assert.equal((await client.getSettings()).backgroundAfterMs, 250);
      assert.equal((await client.getProject(a.id)).project.sharedInstructions, undefined);
      assert.equal((await client.getProject(b.id)).project.sharedInstructions, "RULE_B");
    }, options);
  });
});

test("config export omits auth.json secrets and round-trips into a fresh home", async () => {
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
    let exportedBundle: ConfigBundle;

    await withTestEngine(
      async ({ client }) => {
        await client.putSettings({
          backgroundAfterMs: 12_000,
          models: {
            router: { provider: "custom", modelId: "custom-1" },
            workers: {
              Precise: { provider: "custom", modelId: "custom-1", thinkingLevel: "medium" },
            },
          },
          tools: {
            router: { ls: false, grep: true },
            worker: { bash: false, powershell: true },
          },
        });
        await client.mcp().putConfig({
          servers: { tools: { command: "tools-mcp", exposure: "direct" } },
        });
        const bundle = await client.exportConfig();
        assert.equal(JSON.stringify(bundle).includes("SUPER_SECRET_DO_NOT_EXPORT"), false);
        exportedBundle = bundle;
      },
      { dir, dataDir: homeA, createMcpTransport: factory },
    );

    await withTestEngine(
      async ({ client, engine }) => {
        await client.importConfig(exportedBundle);
        assert.deepEqual(await client.exportConfig(), exportedBundle);
        assert.ok(engine.modelRuntime.resolveModel({ provider: "custom", modelId: "custom-1" }));
        assert.equal(
          (await client.mcp().getState()).status.find((s) => s.name === "tools")?.status,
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
      const { project: before } = await client.getProject(p2);
      const [first] = before.workspaces;
      assert.ok(first);
      const { project: updated } = await client.updateProject(p2, {
        workspaces: {
          revision: before.workspaceRevision,
          roots: [{ key: first.key, path: `${ws2}${sep}` }, { path: ws1 }],
        },
      });
      assert.deepEqual(
        updated.workspaces.map((w) => w.path),
        [ws2, ws1],
      );
      assert.deepEqual(updated.workspaces[0], first);
      await waitFor(
        () => events.some((evt) => evt.type === "updated" && evt.projectId === p2),
        "update event for p2",
      );
      using work = await createRouterWork(engine, p1);
      const ticket = await work.create({ content: `# Job\n` });
      await work.send(ticket.id, { kind: "start", title: "Do job", profile: "Balanced" }, "Do job");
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
        async () =>
          (await client.getTicket(p1, ticket.id)).ticket.workers.some(
            (worker) => worker.reply !== undefined,
          ),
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

test("Engine.recoverProjects opens projects with unfinished work with bounded concurrency and aggregates failures", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const seedHome = async (home: string) => {
      const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
      faux.setResponses(Array.from({ length: 20 }, () => () => fauxAssistantMessage("done")));
      const models = createModels();
      models.setProvider(faux.provider);
      const slot = { provider: faux.provider.id, modelId: MODEL_ID };
      seedWorkerProfile(home, slot);
      const setup = await Engine.open({
        dataDir: home,
        userHomeDir: null,
        models,
        defaultModelSlots: { router: slot },
        maxActiveWorkers: 0,
      });
      const ids: ProjectId[] = [];
      for (let i = 0; i < 4; i++) {
        const id = (await setup.projects.create({ workspaces: [ws], title: `Proj${i}` })).id;
        using work = await createRouterWork(setup, id);
        const ticket = await work.create({ content: `# Queued ${i}\n` });
        await work.send(
          ticket.id,
          { kind: "start", profile: "Balanced", title: `Worker${i}` },
          "queued work",
        );
        ids.push(id);
      }
      const idleId = (await setup.projects.create({ workspaces: [ws], title: "Idle" })).id;
      {
        using idle = await setup.acquireProject(idleId);
        await idle.handle.questions.create({ items: [{ question: "Idle?" }] });
        await idle.handle.settled();
      }
      await setup.close();
      return { ids, idleId, models, slot };
    };

    const homeA = join(dir, "homeA");
    const seededA = await seedHome(homeA);
    let inFlight = 0;
    let maxInFlight = 0;
    const concurrentEngine = await Engine.open({
      dataDir: homeA,
      userHomeDir: null,
      models: seededA.models,
      defaultModelSlots: { router: seededA.slot },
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
      assert.ok(seededA.ids.every((id) => concurrentEngine.isProjectOpen(id)));
      assert.equal(concurrentEngine.isProjectOpen(seededA.idleId), false);
    } finally {
      await concurrentEngine.close();
    }

    const homeB = join(dir, "homeB");
    const seededB = await seedHome(homeB);
    const failingEngine = await Engine.open({
      dataDir: homeB,
      userHomeDir: null,
      models: seededB.models,
      defaultModelSlots: { router: seededB.slot },
      openProjectStorage: async (sessionDbPath, project) => {
        if (project.id === seededB.ids[1] || project.id === seededB.ids[3])
          throw new Error(`boom-${project.id}`);
        return openNodeSqliteStorage(sessionDbPath);
      },
    });
    try {
      await assert.rejects(
        failingEngine.recoverProjects(),
        (err: unknown) => err instanceof AggregateError && err.errors.length === 2,
      );
      assert.deepEqual(
        seededB.ids.map((id) => failingEngine.isProjectOpen(id)),
        [true, false, true, false],
      );
      assert.equal(failingEngine.isProjectOpen(seededB.idleId), false);
    } finally {
      await failingEngine.close();
    }
  });
});

test("proxy setting reaches the engine process and stdio MCP servers, and is undone on clear and close", async () => {
  const seenEnvs: Record<string, string | undefined>[] = [];
  const envServer = new FakeMcpServer([mcpTool("ping", "Ping tool")]);
  const proxyUrl = "http://user:secret@127.0.0.1:7890";
  const terminalProxy = process.env.HTTPS_PROXY;
  await withTestEngine(
    async ({ client }) => {
      await client.mcp().upsertServer("envcheck", {
        config: { command: "envcheck-cmd", exposure: "direct" },
      });
      for (const url of ["socks5://127.0.0.1:1080", "127.0.0.1:7890", "http://127.0.0.1:7890/x"]) {
        await assert.rejects(
          client.patchSettings({ proxy: { url } }),
          apiError(400, "invalid_proxy"),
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

test("transient project config apply failure retries and converges without another mutation", async () => {
  await withTestEngine(
    async ({ engine, client, dir }) => {
      const { id } = await engine.projects.create({ workspaces: [dir] });
      using lease = await engine.acquireProject(id);
      const { handle } = lease;
      const status = async () =>
        (await client.getDiagnostics()).projects.find((p) => p.id === id)?.configStatus;
      const nextRouter = { provider: "faux", modelId: "faux-2" };

      const configure = handle.root.configure.bind(handle.root);
      handle.root.configure = async (change, context) => {
        if (change.model?.modelId === nextRouter.modelId)
          throw new Error("transient configure failure");
        return configure(change, context);
      };

      await assert.rejects(
        engine.settings.put({ models: { router: nextRouter } }),
        /transient configure failure/,
      );
      assert.deepEqual(engine.settings.get().models?.router, nextRouter);
      assert.equal((await handle.root.agent(BACKGROUND_CONTEXT)).model?.modelId, MODEL_ID);
      const pending = await status();
      assert.ok(pending?.failed && pending.desiredGeneration > pending.appliedGeneration);

      handle.root.configure = configure;
      await waitFor(
        () => handle.configStatus.appliedGeneration === pending.desiredGeneration,
        "saved router config applied without a second write",
        2_000,
      );
      assert.deepEqual((await handle.root.agent(BACKGROUND_CONTEXT)).model, nextRouter);
      assert.equal((await status())?.failed, false);
    },
    { modelIds: [MODEL_ID, "faux-2"], userHomeDir: null },
  );
});
