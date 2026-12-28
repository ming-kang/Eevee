import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import type { TransportSpec } from "@eevee/mcp";
import type { ProjectId } from "@eevee/protocol";
import { REDACTED_SECRET } from "@eevee/protocol";
import { EeveeApiError, isApiError } from "@eevee/protocol/client";
import { Engine } from "../src/engine.ts";
import { readEngineSettings } from "../src/engine-config.ts";
import { getMcpServersRecord, KV_MCP_SERVERS } from "../src/mcp-config.ts";
import { ENGINE_VERSION } from "../src/runtime.ts";
import { EngineStore } from "../src/store.ts";
import {
  apiError,
  createRouterWork,
  FakeMcpServer,
  lastMessage,
  mcpTool,
  messageText,
  startTestEngine,
  type TestEngineContext,
  waitFor,
  withTempDir,
  withTestEngine,
} from "./helpers.ts";

function transportFactory(servers: ReadonlyMap<string, FakeMcpServer>) {
  return ({ entry }: TransportSpec) => {
    const server = servers.get(entry.name);
    if (server === undefined) throw new Error(`Unexpected server ${entry.name}`);
    return server.createTransport();
  };
}

const serverRegistry = new Map<string, FakeMcpServer>();
const sharedSeenEnvs: Record<string, string | undefined>[] = [];
let sharedCtx: TestEngineContext | undefined;
async function sharedEngine(): Promise<TestEngineContext> {
  sharedCtx ??= await startTestEngine({
    userHomeDir: null,
    env: { BASE_KEY: "base" },
    createMcpTransport: (spec: TransportSpec) => {
      sharedSeenEnvs.push({ ...spec.env });
      const srv = serverRegistry.get(spec.entry.name);
      if (srv === undefined) throw new Error(`Unexpected server ${spec.entry.name}`);
      return srv.createTransport();
    },
  });
  return sharedCtx;
}
after(async () => {
  await sharedCtx?.close();
});

test("Skills discovery, global & project policy overrides, config export/import, and /skill:<name> expansion", async () => {
  await withTempDir(async (dir) => {
    const userHome = join(dir, "user-home");
    const ws = join(dir, "workspace");
    const skill = async (base: string, name: string, body: string) => {
      await mkdir(join(base, ".agents", "skills", name), { recursive: true });
      await writeFile(join(base, ".agents", "skills", name, "SKILL.md"), body, "utf8");
    };
    await skill(
      userHome,
      "global-manual",
      "---\nname: global-manual\ndescription: Global manual skill\ndisable-model-invocation: true\n---\nGlobal manual instructions.\n",
    );
    await skill(
      userHome,
      "shared-skill",
      "---\nname: shared-skill\ndescription: Shared skill\n---\nShared skill body line.\n",
    );
    await skill(
      ws,
      "ws-skill",
      "---\nname: ws-skill\ndescription: Workspace skill\n---\nWorkspace skill body line.\n",
    );
    await skill(
      ws,
      "broken-skill",
      "---\nname: broken-skill\n---\nMissing description triggers error diagnostic.\n",
    );

    const seenPrompts: string[] = [];
    const seenUserMessages: string[] = [];
    const brain: FauxResponseFactory = (context) => {
      seenPrompts.push(getCurrentSystemPrompt(context.messages));
      const last = lastMessage(context);
      if (last?.role === "user") seenUserMessages.push(messageText(last));
      return fauxAssistantMessage("ack");
    };

    await withTestEngine(
      async ({ client, engine }) => {
        const projectId = (await client.createProject({ workspaces: [ws], title: "SkillsDemo" }))
          .project.id;

        const globalSkills = await client.skills().list();
        assert.deepEqual(
          globalSkills.skills.map((s) => [s.name, s.source, s.defaultMode, s.effectiveMode]),
          [
            ["global-manual", "global", "user", "user"],
            ["shared-skill", "global", "model", "model"],
          ],
        );
        assert.equal(globalSkills.projectPolicy, undefined);

        const projSkills = await client.skills(projectId).list();
        assert.ok(projSkills.skills.some((s) => s.name === "ws-skill" && s.source === "workspace"));
        assert.ok(
          projSkills.diagnostics.some((d) => d.type === "error" && d.skillName === "broken-skill"),
        );

        const afterGlobal = await client.skills().putPolicy({
          policy: { "shared-skill": "disabled", "global-manual": "model" },
        });
        assert.deepEqual(afterGlobal.globalPolicy, {
          "shared-skill": "disabled",
          "global-manual": "model",
        });
        assert.equal(
          afterGlobal.skills.find((s) => s.name === "shared-skill")?.effectiveMode,
          "disabled",
        );
        const exportedBundle = await client.exportConfig();
        assert.deepEqual(exportedBundle.skillsPolicy, {
          "shared-skill": "disabled",
          "global-manual": "model",
        });

        const afterProj = await client.skills(projectId).putPolicy({
          policy: { "shared-skill": "model", "ws-skill": "disabled" },
        });
        const sharedEntry = afterProj.skills.find((s) => s.name === "shared-skill");
        assert.equal(sharedEntry?.globalOverride, "disabled");
        assert.equal(sharedEntry?.projectOverride, "model");
        assert.equal(sharedEntry?.effectiveMode, "model");

        await assert.rejects(
          client.sendRouterMessage(projectId, { text: "/skill:ws-skill do work" }),
          (err: unknown) =>
            err instanceof EeveeApiError &&
            err.status === 400 &&
            err.error.code === "skill_disabled" &&
            err.message.includes("ws-skill"),
        );
        assert.equal(seenUserMessages.length, 0);

        using lease = await engine.acquireProject(projectId);
        const { handle } = lease;
        await client.sendRouterMessage(projectId, { text: "/skill:shared-skill analyze this" });
        await handle.root.waitForIdle(BACKGROUND_CONTEXT);
        assert.ok(seenUserMessages[0]?.includes('<skill name="shared-skill"'));
        assert.ok(seenUserMessages[0]?.includes("Shared skill body line."));
        assert.ok(seenUserMessages[0]?.endsWith("analyze this"));
        const prompt = seenPrompts[0] ?? "";
        assert.ok(prompt.includes("<name>global-manual</name>"));
        assert.ok(prompt.includes("<name>shared-skill</name>"));
        assert.equal(prompt.includes("<name>ws-skill</name>"), false);

        const clearedProj = await client.skills(projectId).putPolicy({ policy: null });
        assert.equal(clearedProj.projectPolicy, undefined);
        assert.equal(
          clearedProj.skills.find((s) => s.name === "shared-skill")?.effectiveMode,
          "disabled",
        );
        await assert.rejects(
          client.sendRouterMessage(projectId, { text: "/skill:shared-skill retry" }),
          apiError(400, "skill_disabled"),
        );
        await client.skills().putPolicy({ policy: {} });
        assert.equal((await client.exportConfig()).skillsPolicy, undefined);
      },
      { dir, dataDir: join(dir, "home-a"), userHomeDir: userHome, responseFactory: brain },
    );
  });
});

test("non-blocking Engine.open with slow MCP server, role filtering, and MCP logs endpoint", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const store = EngineStore.open(join(home, "engine.sqlite"));
    store.setKv(KV_MCP_SERVERS, {
      slow: { command: "slow-cmd", exposure: "direct" },
      routeronly: {
        command: "router-cmd",
        exposure: "direct",
        roles: { router: true, worker: false },
      },
      workeronly: {
        command: "worker-cmd",
        exposure: "direct",
        roles: { router: false, worker: true },
      },
      disabledsrv: { command: "disabled-cmd", enabled: false },
    });
    store.close();

    const slow = new FakeMcpServer([mcpTool("hang", "Never connects")]);
    slow.hangInitialize = true;
    const routerOnly = new FakeMcpServer([mcpTool("r_ping", "Router ping")]);
    const workerOnly = new FakeMcpServer([mcpTool("w_ping", "Worker ping")]);
    let routerTools: string[] = [];
    let workerTools: string[] = [];
    const brain: FauxResponseFactory = (context) => {
      const tools = getCurrentTools(context.messages).map((t) => t.name);
      if (getCurrentSystemPrompt(context.messages).includes("<worker-role>")) {
        workerTools = tools;
        return fauxAssistantMessage("worker-done");
      }
      routerTools = tools;
      return fauxAssistantMessage("router-done");
    };

    const openStartedAt = Date.now();
    await withTestEngine(
      async ({ client, engine }) => {
        assert.ok(Date.now() - openStartedAt < 2000, "Engine.open blocked");
        await waitFor(async () => {
          const state = await client.mcp().getState();
          return (
            state.status.find((s) => s.name === "routeronly")?.status === "connected" &&
            state.status.find((s) => s.name === "workeronly")?.status === "connected"
          );
        }, "fast sibling MCP servers connected while slow stays connecting");
        const state = await client.mcp().getState();
        assert.equal(state.status.find((s) => s.name === "slow")?.status, "connecting");
        assert.deepEqual(routerOnly.clientInfo, { name: "eevee", version: ENGINE_VERSION });
        assert.deepEqual(state.status.find((s) => s.name === "routeronly")?.roles, {
          router: true,
          worker: false,
        });

        routerOnly.pushLog("info", "router-logger", "hello from router MCP");
        await waitFor(async () =>
          (await client.mcp().getLogs("routeronly")).lines.some((line) =>
            line.includes("router-logger: hello from router MCP"),
          ),
        );
        const logsResp = await client.mcp().getLogs("routeronly");
        assert.equal(logsResp.server, "routeronly");
        assert.ok(logsResp.logPath?.endsWith("mcp.log"));
        await assert.rejects(client.mcp().getLogs("nonexistent"), apiError(404));

        const projectId = (await client.createProject({ workspaces: [ws], title: "Roles" })).project
          .id;
        using lease = await engine.acquireProject(projectId);
        const { handle } = lease;
        await client.sendRouterMessage(projectId, { text: "inspect" });
        await handle.root.waitForIdle(BACKGROUND_CONTEXT);
        using work = await createRouterWork(engine, projectId);
        const ticket = await work.create({ content: `# Inspect MCP tools\n` });
        await work.send(
          ticket.id,
          { kind: "start", profile: "Balanced", title: "Inspect" },
          "inspect",
        );
        await waitFor(() => workerTools.length > 0, "worker run observed tools");
        assert.equal(routerTools.includes("mcp__routeronly__r_ping"), true);
        assert.equal(routerTools.includes("mcp__workeronly__w_ping"), false);
        assert.equal(workerTools.includes("mcp__workeronly__w_ping"), true);
        assert.equal(workerTools.includes("mcp__routeronly__r_ping"), false);
      },
      {
        dir,
        dataDir: home,
        userHomeDir: null,
        responseFactory: brain,
        createMcpTransport: transportFactory(
          new Map([
            ["slow", slow],
            ["routeronly", routerOnly],
            ["workeronly", workerOnly],
          ]),
        ),
      },
    );
  });
});

test("project-level MCP overrides, project-only server with multi-workspace roots, and reopen persistence", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws1 = join(dir, "ws-one");
    const ws2 = join(dir, "ws-two");
    const ws3 = join(dir, "ws-three");
    await Promise.all([ws1, ws2, ws3].map((ws) => mkdir(ws, { recursive: true })));
    const sharedSrv = new FakeMcpServer([mcpTool("shared_tool", "Shared tool")]);
    const toDisableSrv = new FakeMcpServer([mcpTool("disabled_tool", "To disable")]);
    const projOnlySrv = new FakeMcpServer([mcpTool("local_tool", "Project local tool")]);
    const factory = transportFactory(
      new Map([
        ["shared", sharedSrv],
        ["todisable", toDisableSrv],
        ["projonly", projOnlySrv],
      ]),
    );
    let projectId: ProjectId;

    await withTestEngine(
      async ({ client, engine }) => {
        await client.mcp().putConfig({
          servers: {
            shared: { command: "shared-cmd", exposure: "direct" },
            todisable: { command: "todisable-cmd", exposure: "direct" },
          },
        });
        projectId = (await client.createProject({ workspaces: [ws1, ws2], title: "ProjMcp" }))
          .project.id;
        using lease = await engine.acquireProject(projectId);
        const { handle } = lease;
        const agentTools = async () =>
          (await handle.root.agent(BACKGROUND_CONTEXT)).tools.map((t) => t.name);
        await waitFor(
          async () => (await agentTools()).includes("mcp__shared__shared_tool"),
          "shared tool active",
        );
        const openCountBefore = sharedSrv.openCount;

        const projState = await client.mcp(projectId).putConfig({
          servers: {
            todisable: { enabled: false },
            shared: { roles: { router: false, worker: true } },
            projonly: { command: "projonly-cmd", exposure: "direct" },
          },
        });
        assert.equal(sharedSrv.openCount, openCountBefore, "roles-only override keeps connection");
        assert.equal(projState.status.find((s) => s.name === "todisable")?.scope, "override");
        assert.equal(projState.status.find((s) => s.name === "todisable")?.status, "disabled");
        assert.equal(projState.status.find((s) => s.name === "projonly")?.scope, "project");
        assert.equal(projState.status.find((s) => s.name === "projonly")?.status, "connected");

        const afterTools = await agentTools();
        assert.equal(afterTools.includes("mcp__projonly__local_tool"), true);
        assert.equal(afterTools.includes("mcp__todisable__disabled_tool"), false);
        assert.equal(afterTools.includes("mcp__shared__shared_tool"), false);

        const rootsFor = (...workspaces: string[]) => ({
          roots: workspaces.map((ws) => ({ uri: pathToFileURL(ws).href, name: basename(ws) })),
        });
        assert.deepEqual(await projOnlySrv.requestRoots(), rootsFor(ws1, ws2));
        const opensBeforeRoots = projOnlySrv.openCount;
        const { project } = await client.getProject(projectId);
        const [first] = project.workspaces;
        assert.ok(first);
        await client.updateProject(projectId, {
          workspaces: {
            revision: project.workspaceRevision,
            roots: [{ key: first.key, path: ws1 }, { path: ws3 }],
          },
        });
        await waitFor(() => projOnlySrv.rootsChangedCount === 1, "project roots list_changed");
        assert.equal(projOnlySrv.openCount, opensBeforeRoots);
        assert.deepEqual(await projOnlySrv.requestRoots(), rootsFor(ws1, ws3));
      },
      { dir, dataDir: home, userHomeDir: null, createMcpTransport: factory },
    );

    const prevOpens = projOnlySrv.openCount;
    await withTestEngine(
      async ({ client, engine }) => {
        const reopenedState = await client.mcp(projectId).getState();
        assert.ok(Object.hasOwn(reopenedState.projectServers, "projonly"));
        using lease = await engine.acquireProject(projectId);
        const { handle } = lease;
        await waitFor(() => projOnlySrv.openCount > prevOpens, "reopened project server");
        await waitFor(
          async () =>
            (await handle.root.agent(BACKGROUND_CONTEXT)).tools.some(
              (t) => t.name === "mcp__projonly__local_tool",
            ),
          "persisted projonly tool active after reopen",
        );
        const afterClear = await client.mcp(projectId).deleteServer("projonly");
        assert.equal(Object.hasOwn(afterClear.projectServers, "projonly"), false);
      },
      { dir, dataDir: home, userHomeDir: null, createMcpTransport: factory },
    );
  });
});

test("global MCP config changes propagate live to multiple open projects and support reconnect", async () => {
  await withTempDir(async (dir) => {
    const ws1 = join(dir, "ws1");
    const ws2 = join(dir, "ws2");
    await Promise.all([ws1, ws2].map((ws) => mkdir(ws, { recursive: true })));
    const alphaServer = new FakeMcpServer([mcpTool("ping", "Ping tool")]);
    const flakyServer = new FakeMcpServer([mcpTool("lookup", "Lookup tool")]);
    flakyServer.failInitialize = true;
    const observedTools: string[][] = [];
    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      observedTools.push(getCurrentTools(context.messages).map((t) => t.name));
      if (last?.role === "user" && messageText(last).includes("call-alpha")) {
        return fauxAssistantMessage([fauxToolCall("mcp__alpha__ping", { value: "hello" })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "toolResult" && last.toolName === "mcp__alpha__ping") {
        return fauxAssistantMessage(`got:${messageText(last)}`);
      }
      return fauxAssistantMessage("ok");
    };
    serverRegistry.set("alpha", alphaServer);
    serverRegistry.set("flaky", flakyServer);
    const sharedCtx = await sharedEngine();
    sharedCtx.faux?.setResponses(Array.from({ length: 30 }, () => brain));
    const { client, engine } = sharedCtx;
    {
      const sendAndWait = async (projectId: ProjectId, text: string) => {
        using lease = await engine.acquireProject(projectId);
        const { handle } = lease;
        await client.sendRouterMessage(projectId, { text });
        await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      };
      const p1 = (await client.createProject({ workspaces: [ws1], title: "P1" })).project.id;
      const p2 = (await client.createProject({ workspaces: [ws2], title: "P2" })).project.id;
      await sendAndWait(p1, "warmup-1");
      await sendAndWait(p2, "warmup-2");

      await assert.rejects(
        client.mcp().putConfig({
          servers: { "foo-bar": { command: "one" }, foo_bar: { command: "two" } },
        }),
        apiError(400, "mcp_config_invalid"),
      );
      await assert.rejects(
        client.mcp().upsertServer("my server", { config: { command: "one" } }),
        apiError(400, "mcp_server_name_invalid"),
      );
      assert.deepEqual((await client.mcp().getState()).servers, {});

      const added = await client.mcp().upsertServer("alpha", {
        config: { command: "alpha-cmd", exposure: "direct" },
      });
      assert.equal(added.status[0]?.status, "connected");
      await client.mcp().upsertServer("foo-bar", { config: { command: "one", enabled: false } });
      for (const upsert of [
        client.mcp().upsertServer("foo_bar", { config: { command: "two" } }),
        client.mcp(p1).upsertServer("foo_bar", { config: { command: "two" } }),
      ]) {
        await assert.rejects(upsert, (error) => {
          assert.ok(isApiError(error, "mcp_server_name_conflict"));
          assert.deepEqual(error.error.params, { server: "foo_bar", other: "foo-bar" });
          return true;
        });
      }
      await client.mcp().deleteServer("foo-bar");
      await sendAndWait(p1, "call-alpha-p1");
      await sendAndWait(p2, "call-alpha-p2");
      assert.equal(alphaServer.calls.length, 2);

      await client.mcp().upsertServer("flaky", {
        config: { command: "flaky-cmd", exposure: "direct" },
      });
      assert.equal(
        (await client.mcp().getState()).status.find((s) => s.name === "flaky")?.status,
        "failed",
      );
      await assert.rejects(client.mcp().reconnect({ server: "unknown-srv" }), apiError(404));
      flakyServer.failInitialize = false;
      const reconnected = await client.mcp().reconnect({ server: "flaky" });
      assert.equal(reconnected.status.find((s) => s.name === "flaky")?.status, "connected");

      await client.mcp().deleteServer("alpha");
      await sendAndWait(p1, "after-delete");
      assert.equal(observedTools.at(-1)?.includes("mcp__alpha__ping"), false);
    }
  });
});

test("project.env reaches project stdio MCP servers and restarts them on project update", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "workspace");
    await mkdir(ws, { recursive: true });
    const seenEnvs = sharedSeenEnvs;
    const envServer = new FakeMcpServer([mcpTool("ping", "Ping tool")]);
    serverRegistry.set("envcheck", envServer);
    const sharedCtx = await sharedEngine();
    const { client, engine } = sharedCtx;
    {
      await client.mcp().upsertServer("envcheck", {
        config: { command: "envcheck-cmd", exposure: "direct" },
      });
      seenEnvs.length = 0;
      const projectId = (
        await client.createProject({
          workspaces: [ws],
          title: "EnvProj",
          env: { PROJ_TOKEN: "v1" },
        })
      ).project.id;
      (await engine.acquireProject(projectId)).release();
      await waitFor(() => seenEnvs.some((e) => e.PROJ_TOKEN === "v1"), "initial project.env MCP");
      assert.equal(seenEnvs.at(-1)?.BASE_KEY, "base");

      envServer.initializeDelayMs = 200;
      await client.updateProject(projectId, { env: { PROJ_TOKEN: "v2" } });
      assert.equal(seenEnvs.at(-1)?.PROJ_TOKEN, "v2");
      assert.equal(
        (await client.mcp(projectId).getState()).status.find((s) => s.name === "envcheck")?.status,
        "connected",
      );
    }
  });
});

test("concurrent project MCP mutations serialize per project without leaking transports", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const srvA = new FakeMcpServer([mcpTool("tool_a", "Tool A")]);
    srvA.openDelayMs = 30;
    const srvB = new FakeMcpServer([mcpTool("tool_b", "Tool B")]);
    srvB.openDelayMs = 30;
    serverRegistry.set("srva", srvA);
    serverRegistry.set("srvb", srvB);
    const sharedCtx = await sharedEngine();
    const { client, engine } = sharedCtx;
    {
      const projectId = (await client.createProject({ workspaces: [ws], title: "ConcurrentMcp" }))
        .project.id;
      using lease = await engine.acquireProject(projectId);
      const { handle } = lease;
      await Promise.all([
        client.mcp(projectId).upsertServer("srva", {
          config: { command: "a-cmd", exposure: "direct" },
        }),
        client.mcp(projectId).upsertServer("srvb", {
          config: { command: "b-cmd", exposure: "direct" },
        }),
      ]);
      assert.equal(srvA.openCount, 1);
      assert.equal(srvB.openCount, 1);
      assert.equal(srvA.closeCount, 0);
      const names = (await handle.root.agent(BACKGROUND_CONTEXT)).tools.map((t) => t.name);
      assert.ok(names.includes("mcp__srva__tool_a"));
      assert.ok(names.includes("mcp__srvb__tool_b"));

      await client.mcp(projectId).deleteServer("srvb");
      await Promise.all([
        client.mcp(projectId).upsertServer("srvb", {
          config: { command: "b-cmd", exposure: "direct" },
        }),
        client.mcp(projectId).deleteServer("srva"),
      ]);
      await client.mcp(projectId).deleteServer("srvb");
    }
    assert.equal(srvA.openCount, srvA.closeCount, "all srvA transports must be closed");
    assert.equal(srvB.openCount, srvB.closeCount, "all srvB transports must be closed");
  });
});

test("global MCP delete and putConfig prune orphan project partial overrides and preserve project-only servers", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const servers = new Map([
      ["s1", new FakeMcpServer([mcpTool("t1", "Tool 1")])],
      ["s2", new FakeMcpServer([mcpTool("t2", "Tool 2")])],
      ["s3", new FakeMcpServer([mcpTool("t3", "Tool 3")])],
      ["projfull", new FakeMcpServer([mcpTool("pf", "Project full")])],
    ]);
    for (const [name, srv] of servers) serverRegistry.set(name, srv);
    const sharedCtx = await sharedEngine();
    const { client, engine } = sharedCtx;
    {
      await client.mcp().putConfig({
        servers: {
          s1: { command: "s1-cmd", exposure: "direct" },
          s2: { command: "s2-cmd", exposure: "direct" },
        },
      });
      const projectId = (await client.createProject({ workspaces: [ws], title: "OrphanPrune" }))
        .project.id;
      using lease = await engine.acquireProject(projectId);
      const { handle } = lease;
      await client.mcp(projectId).putConfig({
        servers: {
          s1: { enabled: false },
          projfull: { command: "pf-cmd", exposure: "direct" },
        },
      });
      await client.mcp().deleteServer("s1");
      const afterDelete = await client.mcp(projectId).getState();
      assert.equal(Object.hasOwn(afterDelete.projectServers, "s1"), false);
      assert.equal(Object.hasOwn(afterDelete.projectServers, "projfull"), true);

      await client.mcp(projectId).upsertServer("s2", { config: { enabled: false } });
      await client.mcp(projectId).deleteServer("projfull");
      await client.mcp().putConfig({ servers: { s3: { command: "s3-cmd", exposure: "direct" } } });
      assert.deepEqual((await client.mcp(projectId).getState()).projectServers, {});

      await waitFor(async () => {
        const names = (await handle.root.agent(BACKGROUND_CONTEXT)).tools.map((t) => t.name);
        return names.includes("mcp__s3__t3") && !names.includes("mcp__s2__t2");
      }, "open project picks up global s3 after last override pruned");
    }
  });
});

test("concurrent global MCP mutations serialize cleanly without diverging SQLite and the live view", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const servers = new Map<string, FakeMcpServer>();
    for (const name of ["s1", "s2", "s3", "s4"]) {
      const srv = new FakeMcpServer([mcpTool(`t-${name}`, "Tool")]);
      srv.openDelayMs = 20;
      servers.set(name, srv);
    }
    const engine = await Engine.open({
      dataDir: home,
      userHomeDir: null,
      createMcpTransport: transportFactory(servers),
    });
    try {
      const names = () =>
        engine.mcpRuntime.global
          .status()
          .map((snap) => snap.name)
          .sort();
      await Promise.all(
        ["s1", "s2", "s3"].map((name) =>
          engine
            .mcp()
            .upsertServer(name, { config: { command: `cmd-${name}`, exposure: "direct" } }),
        ),
      );
      assert.deepEqual(Object.keys(getMcpServersRecord(engine.store)).sort(), ["s1", "s2", "s3"]);
      assert.deepEqual(names(), ["s1", "s2", "s3"]);

      const results = await Promise.allSettled([
        engine.mcp().deleteServer("s2"),
        engine.mcp().upsertServer("s4", { config: { command: "cmd-4", exposure: "direct" } }),
        engine
          .mcp()
          .upsertServer("bad", { config: { command: "cmd-bad", exposure: "bogus" as never } }),
      ]);
      assert.deepEqual(
        results.map((r) => r.status),
        ["fulfilled", "fulfilled", "rejected"],
      );
      assert.deepEqual(Object.keys(getMcpServersRecord(engine.store)).sort(), ["s1", "s3", "s4"]);
      assert.deepEqual(names(), ["s1", "s3", "s4"]);
    } finally {
      await engine.close();
    }
  });
});

test("importConfig keeps the imported config when a live project fails to apply it", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const servers = new Map([
      ["g1", new FakeMcpServer([mcpTool("t1", "Tool 1")])],
      ["g2", new FakeMcpServer([mcpTool("t2", "Tool 2")])],
      ["projonly", new FakeMcpServer([mcpTool("tp", "Project Tool")])],
    ]);
    const engine = await Engine.open({
      dataDir: join(dir, "home"),
      userHomeDir: null,
      createMcpTransport: transportFactory(servers),
    });
    try {
      await engine.mcp().putConfig({ servers: { g1: { command: "g1-cmd", exposure: "direct" } } });
      const project = await engine.projects.create({ workspaces: [ws], title: "ImportApply" });
      await engine.mcp(project.id).putConfig({
        servers: {
          g1: { enabled: false },
          projonly: { command: "proj-cmd", exposure: "direct" },
        },
      });
      using lease = await engine.acquireProject(project.id);
      const { handle } = lease;
      const originalConfigApplied = handle.configApplied.bind(handle);
      handle.configApplied = async () => {
        handle.configApplied = originalConfigApplied;
        throw new Error("simulated import apply failure");
      };
      await assert.rejects(
        engine.settings.importConfig({
          version: 1,
          settings: { backgroundAfterMs: 9 },
          mcpServers: { g2: { command: "g2-cmd", exposure: "direct" } },
        }),
        { code: "config_pending", cause: new Error("simulated import apply failure") },
      );
      assert.deepEqual(readEngineSettings(engine.store), { backgroundAfterMs: 9 });
      assert.deepEqual(getMcpServersRecord(engine.store), {
        g2: { command: "g2-cmd", exposure: "direct" },
      });
      assert.deepEqual(engine.store.getProjectMcpServers(project.id), {
        projonly: { command: "proj-cmd", exposure: "direct" },
      });
    } finally {
      await engine.close();
    }
  });
});

test("global MCP mutations serialize with overlapping project MCP mutations", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home-serial-mcp");
    const ws = join(dir, "ws");
    await mkdir(home, { recursive: true });
    await mkdir(ws, { recursive: true });
    const servers = new Map([
      ["g1", new FakeMcpServer([mcpTool("t1", "Tool 1")])],
      ["projonly", new FakeMcpServer([mcpTool("tp", "Project Tool")])],
      ["projnew", new FakeMcpServer([mcpTool("tn", "New Project Tool")])],
    ]);
    const engine = await Engine.open({
      dataDir: home,
      userHomeDir: null,
      createMcpTransport: transportFactory(servers),
    });
    try {
      await engine.mcp().putConfig({
        servers: { g1: { command: "g1-cmd", exposure: "direct" } },
      });
      const project = await engine.projects.create({ workspaces: [ws], title: "SerialMcp" });
      await engine.mcp(project.id).putConfig({
        servers: {
          g1: { enabled: false },
          projonly: { command: "proj-cmd", exposure: "direct" },
        },
      });
      using lease = await engine.acquireProject(project.id);
      const { handle } = lease;
      const originalConfigApplied = handle.configApplied.bind(handle);

      const deleteGate = Promise.withResolvers<void>();
      const deleteEntered = Promise.withResolvers<void>();
      let gateDelete = true;
      handle.configApplied = async () => {
        if (gateDelete) {
          gateDelete = false;
          deleteEntered.resolve();
          await deleteGate.promise;
        }
        return originalConfigApplied();
      };

      const deleteGlobalPromise = engine.mcp().deleteServer("g1");
      await Promise.race([deleteEntered.promise, deleteGlobalPromise]);

      const upsertRemovedOverridePromise = engine
        .mcp(project.id)
        .upsertServer("g1", { config: { enabled: true } });
      const upsertProjectServerPromise = engine.mcp(project.id).upsertServer("projnew", {
        config: { command: "new-cmd", exposure: "direct" },
      });
      deleteGate.resolve();

      await deleteGlobalPromise;
      await assert.rejects(upsertRemovedOverridePromise, { code: "mcp_config_invalid" });
      const afterUpsert = await upsertProjectServerPromise;
      assert.deepEqual(afterUpsert.projectServers, {
        projonly: { command: "proj-cmd", exposure: "direct" },
        projnew: { command: "new-cmd", exposure: "direct" },
      });
    } finally {
      await engine.close();
    }
  });
});

test("MCP state redacts secrets by default, restores redacted writes, and PUT/upsert preserves untouched secrets", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "ws");
    await mkdir(join(ws, ".agents", "skills", "alpha"), { recursive: true });
    await mkdir(join(ws, ".agents", "skills", "beta"), { recursive: true });
    await writeFile(
      join(ws, ".agents", "skills", "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Alpha skill\n---\nAlpha body\n",
      "utf8",
    );
    await writeFile(
      join(ws, ".agents", "skills", "beta", "SKILL.md"),
      "---\nname: beta\ndescription: Beta skill\n---\nBeta body\n",
      "utf8",
    );
    const fakeMcp = new FakeMcpServer([mcpTool("ping", "Ping")]);
    for (const name of ["localstdio", "remotehttp", "stdio1", "http1"])
      serverRegistry.set(name, fakeMcp);
    const sharedCtx = await sharedEngine();
    const { client, engine } = sharedCtx;
    const home = sharedCtx.home;
    {
      const projectId = (await client.createProject({ workspaces: [ws], title: "RedactMcp" }))
        .project.id;

      const globalState = await client.mcp().putConfig({
        servers: {
          localstdio: {
            command: "stdio-mcp",
            env: { API_TOKEN: "stdio-secret-1", REF_KEY: "$FROM_ENV" },
          },
          remotehttp: {
            type: "http",
            url: "http://127.0.0.1:9111/mcp",
            headers: {
              Authorization: "Bearer global-http-secret",
              "X-Public": "plain-header",
            },
          },
        },
      });
      const stdioOut = globalState.servers.localstdio;
      assert.ok(stdioOut && "env" in stdioOut);
      assert.equal(stdioOut.env?.API_TOKEN, REDACTED_SECRET);
      assert.equal(stdioOut.env?.REF_KEY, "$FROM_ENV");
      const httpOut = globalState.servers.remotehttp;
      assert.ok(httpOut && "url" in httpOut);
      assert.equal(httpOut.headers?.Authorization, REDACTED_SECRET);
      assert.equal(httpOut.headers?.["X-Public"], "plain-header");
      assert.equal(JSON.stringify(globalState).includes("global-http-secret"), false);

      await client.mcp().putConfig({
        servers: {
          localstdio: {
            command: "stdio-mcp",
            env: { API_TOKEN: REDACTED_SECRET, REF_KEY: "$FROM_ENV", UNBACKED: REDACTED_SECRET },
          },
          remotehttp: {
            type: "http",
            url: "http://127.0.0.1:9111/mcp",
            headers: { authorization: REDACTED_SECRET, "X-Public": "updated-plain" },
          },
        },
      });
      const rawGlobal = getMcpServersRecord(engine.store);
      assert.deepEqual((rawGlobal.localstdio as { env?: Record<string, string> }).env, {
        API_TOKEN: "stdio-secret-1",
        REF_KEY: "$FROM_ENV",
      });
      assert.deepEqual((rawGlobal.remotehttp as { headers?: Record<string, string> }).headers, {
        authorization: "Bearer global-http-secret",
        "X-Public": "updated-plain",
      });

      const redactedBundle = await client.exportConfig();
      assert.equal(JSON.stringify(redactedBundle).includes("global-http-secret"), false);
      assert.equal(
        JSON.stringify(await client.exportConfig({ includeSecrets: true })).includes(
          "global-http-secret",
        ),
        true,
      );
      await client.importConfig(redactedBundle);
      assert.equal(
        (getMcpServersRecord(engine.store).localstdio as { env?: Record<string, string> }).env
          ?.API_TOKEN,
        "stdio-secret-1",
      );

      assert.equal(
        JSON.stringify(await client.mcp(projectId).getState()).includes("global-http-secret"),
        false,
      );
      await client.mcp(projectId).upsertServer("remotehttp", {
        config: {
          type: "http",
          url: "http://127.0.0.1:9111/mcp",
          headers: { Authorization: "Bearer proj-only-secret" },
        },
      });
      await client.mcp(projectId).upsertServer("remotehttp", {
        config: {
          type: "http",
          url: "http://127.0.0.1:9111/mcp",
          headers: { Authorization: REDACTED_SECRET, "X-Extra": "ok" },
        },
      });
      assert.deepEqual(
        (
          engine.store.getProjectMcpServers(projectId)?.remotehttp as
            | { headers?: Record<string, string> }
            | undefined
        )?.headers,
        { Authorization: "Bearer proj-only-secret", "X-Extra": "ok" },
      );

      await client.mcp().putConfig({
        servers: {
          stdio1: {
            command: "stdio-bin",
            description: "Original stdio",
            env: { SECRET_A: "val-a", KEEP_B: "val-b" },
            toolExposure: { ping: "direct", oldTool: "hidden" },
            roles: { router: true, worker: false },
          },
          http1: {
            type: "http",
            url: "http://127.0.0.1:9199/mcp",
            headers: { Authorization: "Bearer top-secret", "X-Keep": "keep" },
          },
        },
      });
      const upsertedStdio = await client.mcp().upsertServer("stdio1", {
        config: {
          command: "stdio-bin",
          description: "Updated stdio",
          env: { SECRET_A: REDACTED_SECRET, KEEP_B: "val-b", NEW_C: "val-c" },
          toolExposure: { ping: "direct" },
          roles: { router: true },
        },
      });
      assert.equal(upsertedStdio.servers.stdio1?.description, "Updated stdio");
      assert.equal(JSON.stringify(upsertedStdio).includes("val-a"), false);
      const rawStdio = getMcpServersRecord(engine.store).stdio1;
      assert.ok(rawStdio && "env" in rawStdio);
      assert.deepEqual(rawStdio.env, { SECRET_A: "val-a", KEEP_B: "val-b", NEW_C: "val-c" });
      assert.deepEqual(rawStdio.toolExposure, { ping: "direct" });
      assert.deepEqual(rawStdio.roles, { router: true });

      await client.mcp().upsertServer("http1", {
        config: {
          type: "http",
          url: "http://127.0.0.1:9199/mcp",
          headers: { "X-Keep": "keep", "X-Added": "yes", authorization: REDACTED_SECRET },
        },
      });
      const rawHttp = getMcpServersRecord(engine.store).http1;
      assert.ok(rawHttp && "url" in rawHttp);
      assert.deepEqual(rawHttp.headers, {
        "X-Keep": "keep",
        "X-Added": "yes",
        authorization: "Bearer top-secret",
      });

      await client.mcp(projectId).upsertServer("http1", { config: { enabled: false } });
      assert.deepEqual(engine.store.getProjectMcpServers(projectId)?.http1, { enabled: false });
      await client.mcp(projectId).upsertServer("http1", {
        config: {
          type: "http",
          url: "http://127.0.0.1:9199/mcp",
          headers: { Authorization: REDACTED_SECRET, "X-Proj": "p1" },
        },
      });
      const projHttp = engine.store.getProjectMcpServers(projectId)?.http1;
      assert.ok(projHttp && "headers" in projHttp);
      assert.equal(projHttp.headers?.Authorization, "Bearer top-secret");
      await client.mcp(projectId).upsertServer("http1", {
        config: {
          type: "http",
          url: "http://127.0.0.1:9199/mcp",
          headers: { Authorization: REDACTED_SECRET, "X-Second": "p2" },
        },
      });
      const projHttp2 = engine.store.getProjectMcpServers(projectId)?.http1;
      assert.ok(projHttp2 && "headers" in projHttp2);
      assert.deepEqual(projHttp2.headers, {
        Authorization: "Bearer top-secret",
        "X-Second": "p2",
      });

      assert.equal(
        (await client.mcp(projectId).getLogs("stdio1")).logPath,
        join(home, "projects", projectId, "logs", "mcp.log"),
      );
      assert.equal(
        (await client.mcp(projectId).getLogs("http1")).logPath,
        join(home, "logs", "mcp.log"),
      );

      const updatedSkills = await client.skills().putPolicy({
        policy: { alpha: "disabled", beta: "user" },
      });
      assert.deepEqual(updatedSkills.globalPolicy, { alpha: "disabled", beta: "user" });
      const updatedProjectSkills = await client.skills(projectId).putPolicy({
        policy: { alpha: "model", beta: "disabled" },
      });
      assert.deepEqual(updatedProjectSkills.projectPolicy, { alpha: "model", beta: "disabled" });
      assert.equal(
        updatedProjectSkills.skills.find((s) => s.name === "beta")?.effectiveMode,
        "disabled",
      );
    }
  });
});
