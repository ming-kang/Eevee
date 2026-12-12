import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  contentText,
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Message,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  LATEST_PROTOCOL_VERSION,
  type Tool as McpTool,
  type McpTransport,
  PipeTransport,
} from "@earendil-works/pi-mcp";
import type { TransportSpec } from "@eevee/mcp";
import {
  ConfigBundleSchema,
  McpLogsResponseSchema,
  McpStateResponseSchema,
  type PatchMcpServerRequest,
  type PatchSkillsPolicyRequest,
  ProjectMcpStateResponseSchema,
  parseWithSchema,
  REDACTED_SECRET,
  SkillsListResponseSchema,
} from "@eevee/protocol";
import { EeveeApiError, EeveeClient, HttpTransport } from "@eevee/protocol/client";
import {
  readEngineSettings,
  readGlobalSkillsPolicy,
  readModelProfiles,
} from "../src/engine-config.ts";
import {
  ENGINE_VERSION,
  Engine,
  EngineError,
  EngineStore,
  startForegroundEngine,
} from "../src/index.ts";
import { getMcpServersRecord, KV_MCP_SERVERS } from "../src/mcp-config.ts";

const MODEL_ID = "faux-1";

function messageText(message: Message): string {
  if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") {
    return contentText(message.content);
  }
  return "";
}

function lastMessage(context: TranscriptContext): Message | undefined {
  return context.messages.findLast((message) => message.role !== "system");
}

async function waitFor(
  check: () => Promise<boolean> | boolean,
  description: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "eevee-engine-skills-mcp-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

class FakeMcpServer {
  tools: McpTool[];
  hangInitialize = false;
  openDelayMs = 0;
  openCount = 0;
  closeCount = 0;
  rootsChangedCount = 0;
  clientInfo: unknown;
  readonly calls: { name: string; args: Record<string, unknown> }[] = [];
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();
  private link?: {
    readonly onStdout: (bytes: Uint8Array) => void;
    readonly finish: () => void;
    buffer: string;
    closed: boolean;
    nextReqId: number;
    pendingRequests: Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>;
  };

  constructor(tools: McpTool[] = []) {
    this.tools = [...tools];
  }

  createTransport(): McpTransport {
    return new PipeTransport({
      closeTimeoutMs: 20,
      open: async (handlers) => {
        if (this.openDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.openDelayMs));
        }
        this.openCount += 1;
        let finish = () => {};
        const exited = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const link = {
          onStdout: handlers.onStdout,
          finish,
          buffer: "",
          closed: false,
          nextReqId: 100,
          pendingRequests: new Map<
            number,
            { resolve: (val: unknown) => void; reject: (err: Error) => void }
          >(),
        };
        this.link = link;
        const close = () => {
          if (link.closed) return;
          link.closed = true;
          this.closeCount += 1;
          for (const pending of link.pendingRequests.values()) {
            pending.reject(new Error("closed"));
          }
          link.pendingRequests.clear();
          if (this.link === link) this.link = undefined;
          queueMicrotask(link.finish);
        };
        return {
          write: (data) => {
            if (link.closed) return;
            link.buffer +=
              typeof data === "string" ? data : this.decoder.decode(data, { stream: true });
            for (;;) {
              const nl = link.buffer.indexOf("\n");
              if (nl < 0) return;
              const raw = link.buffer.slice(0, nl).trim();
              link.buffer = link.buffer.slice(nl + 1);
              if (raw) this.handleMessage(link, JSON.parse(raw) as Record<string, unknown>);
            }
          },
          closeStdin: close,
          close,
          exited,
        };
      },
    });
  }

  pushLog(level: string, logger: string, data: unknown): void {
    if (this.link && !this.link.closed) {
      this.send(this.link, {
        jsonrpc: "2.0",
        method: "notifications/message",
        params: { level, logger, data },
      });
    }
  }

  async requestRoots(): Promise<{ roots: { uri: string; name?: string }[] }> {
    const link = this.link;
    if (!link || link.closed) throw new Error("Not connected");
    const id = link.nextReqId++;
    return new Promise((resolve, reject) => {
      link.pendingRequests.set(id, {
        resolve: resolve as (val: unknown) => void,
        reject,
      });
      this.send(link, { jsonrpc: "2.0", id, method: "roots/list" });
    });
  }

  private send(link: NonNullable<FakeMcpServer["link"]>, msg: Record<string, unknown>): void {
    if (!link.closed) link.onStdout(this.encoder.encode(`${JSON.stringify(msg)}\n`));
  }

  private handleMessage(
    link: NonNullable<FakeMcpServer["link"]>,
    msg: Record<string, unknown>,
  ): void {
    if (!("method" in msg) && "id" in msg && typeof msg.id === "number") {
      const pending = link.pendingRequests.get(msg.id);
      if (pending) {
        link.pendingRequests.delete(msg.id);
        if ("error" in msg) pending.reject(new Error(JSON.stringify(msg.error)));
        else pending.resolve(msg.result);
      }
      return;
    }
    if (!("id" in msg)) {
      if (msg.method === "notifications/roots/list_changed") {
        this.rootsChangedCount += 1;
      }
      return;
    }
    const id = msg.id;
    const method = msg.method;
    if (method === "initialize") {
      this.clientInfo = (msg.params as { clientInfo?: unknown } | undefined)?.clientInfo;
      if (this.hangInitialize) return;
      this.send(link, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: true }, logging: {} },
          serverInfo: { name: "fake-mcp", version: "1.0.0" },
        },
      });
      return;
    }
    if (method === "tools/list") {
      this.send(link, { jsonrpc: "2.0", id, result: { tools: this.tools } });
      return;
    }
    if (method === "tools/call") {
      const params = (msg.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
      const name = params.name ?? "";
      const args = params.arguments ?? {};
      this.calls.push({ name, args });
      this.send(link, {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: `called:${name}` }] },
      });
      return;
    }
    this.send(link, {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` },
    });
  }
}

function mcpTool(name: string, description: string): McpTool {
  return {
    name,
    description,
    inputSchema: { type: "object", properties: {} },
  };
}

function _readHttpBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function _sendHttpJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

test("Skills discovery, global & project policy overrides, config export/import, and /skill:<name> expansion", async () => {
  await withTempDir(async (dir) => {
    const homeA = join(dir, "home-a");
    const homeB = join(dir, "home-b");
    const userHome = join(dir, "user-home");
    const ws = join(dir, "workspace");

    await mkdir(join(userHome, ".agents", "skills", "global-manual"), { recursive: true });
    await mkdir(join(userHome, ".agents", "skills", "shared-skill"), { recursive: true });
    await mkdir(join(ws, ".agents", "skills", "ws-skill"), { recursive: true });
    await mkdir(join(ws, ".agents", "skills", "broken-skill"), { recursive: true });

    await writeFile(
      join(userHome, ".agents", "skills", "global-manual", "SKILL.md"),
      "---\nname: global-manual\ndescription: Global manual skill\ndisable-model-invocation: true\n---\nGlobal manual instructions.\n",
      "utf8",
    );
    await writeFile(
      join(userHome, ".agents", "skills", "shared-skill", "SKILL.md"),
      "---\nname: shared-skill\ndescription: Shared skill\n---\nShared skill body line.\n",
      "utf8",
    );
    await writeFile(
      join(ws, ".agents", "skills", "ws-skill", "SKILL.md"),
      "---\nname: ws-skill\ndescription: Workspace skill\n---\nWorkspace skill body line.\n",
      "utf8",
    );
    await writeFile(
      join(ws, ".agents", "skills", "broken-skill", "SKILL.md"),
      "---\nname: broken-skill\n---\nMissing description triggers error diagnostic.\n",
      "utf8",
    );

    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    const seenPrompts: string[] = [];
    const seenUserMessages: string[] = [];
    faux.setResponses(
      Array.from({ length: 10 }, () => (context: TranscriptContext) => {
        seenPrompts.push(getCurrentSystemPrompt(context.messages));
        const last = lastMessage(context);
        if (last?.role === "user") seenUserMessages.push(messageText(last));
        return fauxAssistantMessage("ack");
      }),
    );

    const engineA = await startForegroundEngine({
      dataDir: homeA,
      port: 0,
      userHomeDir: userHome,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });

    let exportedBundle: unknown;
    try {
      const client = new EeveeClient({ baseUrl: engineA.url });
      const projectId = (await client.createProject({ workspaces: [ws], title: "SkillsDemo" }))
        .project.id;

      const globalSkills = await client.listSkills();
      parseWithSchema(SkillsListResponseSchema, globalSkills);
      assert.deepEqual(
        globalSkills.skills.map((s) => [s.name, s.source, s.defaultMode, s.effectiveMode]),
        [
          ["global-manual", "global", "user", "user"],
          ["shared-skill", "global", "model", "model"],
        ],
      );
      assert.equal(globalSkills.projectPolicy, undefined);

      const projSkills = await client.skills(projectId).list();
      parseWithSchema(SkillsListResponseSchema, projSkills);
      assert.ok(projSkills.skills.some((s) => s.name === "ws-skill" && s.source === "workspace"));
      assert.ok(
        projSkills.diagnostics.some((d) => d.type === "error" && d.skillName === "broken-skill"),
      );

      const afterGlobal = await client.putSkillsPolicy({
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

      const bundle = await client.exportConfig();
      parseWithSchema(ConfigBundleSchema, bundle);
      assert.deepEqual(bundle.skillsPolicy, {
        "shared-skill": "disabled",
        "global-manual": "model",
      });
      exportedBundle = bundle;

      const afterProj = await client.skills(projectId).putPolicy({
        policy: { "shared-skill": "model", "ws-skill": "disabled" },
      });
      assert.deepEqual(afterProj.projectPolicy, {
        "shared-skill": "model",
        "ws-skill": "disabled",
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

      const handle = await engineA.engine.openProject(projectId);
      const sent = await client.sendRouterMessage(projectId, {
        text: "/skill:shared-skill analyze this",
      });
      assert.deepEqual(sent, { ok: true });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);

      assert.equal(seenUserMessages.length, 1);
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
      assert.equal(clearedProj.skills.find((s) => s.name === "ws-skill")?.effectiveMode, "model");

      await assert.rejects(
        client.sendRouterMessage(projectId, { text: "/skill:shared-skill retry" }),
        (err: unknown) => err instanceof EeveeApiError && err.error.code === "skill_disabled",
      );

      const clearedGlobal = await client.putSkillsPolicy({ policy: {} });
      assert.deepEqual(clearedGlobal.globalPolicy, {});
      assert.equal((await client.exportConfig()).skillsPolicy, undefined);
    } finally {
      await engineA.close();
    }

    const engineB = await startForegroundEngine({
      dataDir: homeB,
      port: 0,
      userHomeDir: userHome,
      models,
    });
    try {
      const clientB = new EeveeClient({ baseUrl: engineB.url });
      const bundle = parseWithSchema(ConfigBundleSchema, exportedBundle);
      await clientB.importConfig(bundle);
      const skillsB = await clientB.listSkills();
      assert.deepEqual(skillsB.globalPolicy, {
        "shared-skill": "disabled",
        "global-manual": "model",
      });
    } finally {
      await engineB.close();
    }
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

    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    let routerTools: string[] = [];
    let workerTools: string[] = [];
    const brain: FauxResponseFactory = (context) => {
      const sys = getCurrentSystemPrompt(context.messages);
      const tools = getCurrentTools(context.messages).map((t) => t.name);
      if (sys.includes("You are the Worker for one Ticket.")) {
        workerTools = tools;
        return fauxAssistantMessage("worker-done");
      }
      routerTools = tools;
      return fauxAssistantMessage("router-done");
    };
    faux.setResponses(Array.from({ length: 12 }, () => brain));

    const openStartedAt = Date.now();
    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      userHomeDir: null,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
      createMcpTransport: ({ entry }: TransportSpec) => {
        if (entry.name === "slow") return slow.createTransport();
        if (entry.name === "routeronly") return routerOnly.createTransport();
        if (entry.name === "workeronly") return workerOnly.createTransport();
        throw new Error(`Unexpected server ${entry.name}`);
      },
    });
    const openElapsedMs = Date.now() - openStartedAt;

    try {
      assert.ok(openElapsedMs < 2000, `Engine.open blocked for ${openElapsedMs}ms`);

      const client = new EeveeClient({ baseUrl: foreground.url });
      await waitFor(async () => {
        const state = await client.getMcpState();
        return (
          state.status.find((s) => s.name === "routeronly")?.status === "connected" &&
          state.status.find((s) => s.name === "workeronly")?.status === "connected"
        );
      }, "fast sibling MCP servers connected while slow stays connecting");

      const state = await client.getMcpState();
      parseWithSchema(McpStateResponseSchema, state);
      assert.equal(state.status.find((s) => s.name === "slow")?.status, "connecting");
      assert.equal(state.status.find((s) => s.name === "disabledsrv")?.status, "disabled");
      assert.deepEqual(state.status.find((s) => s.name === "routeronly")?.roles, {
        router: true,
        worker: false,
      });
      assert.deepEqual(state.status.find((s) => s.name === "workeronly")?.roles, {
        router: false,
        worker: true,
      });

      routerOnly.pushLog("info", "router-logger", "hello from router MCP");
      await waitFor(async () => {
        const logs = await client.getMcpLogs("routeronly");
        return logs.lines.some((line) => line.includes("router-logger: hello from router MCP"));
      }, "routeronly MCP log entry");
      const logsResp = await client.getMcpLogs("routeronly");
      parseWithSchema(McpLogsResponseSchema, logsResp);
      assert.equal(logsResp.server, "routeronly");
      assert.ok(logsResp.logPath?.endsWith("mcp.log"));

      await assert.rejects(
        client.getMcpLogs("nonexistent"),
        (err: unknown) => err instanceof EeveeApiError && err.status === 404,
      );

      const projectId = (await client.createProject({ workspaces: [ws], title: "Roles" })).project
        .id;
      const handle = await foreground.engine.openProject(projectId);
      assert.deepEqual(await client.sendRouterMessage(projectId, { text: "inspect" }), {
        ok: true,
      });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      const { ticket } = await client.createTicket(projectId, { title: "Inspect MCP tools" });
      await client.sendTicket(projectId, ticket.id, { content: "inspect" });
      await waitFor(() => workerTools.length > 0, "worker run observed tools");

      assert.equal(routerTools.includes("mcp__routeronly__r_ping"), true);
      assert.equal(routerTools.includes("mcp__workeronly__w_ping"), false);
      assert.equal(workerTools.includes("mcp__workeronly__w_ping"), true);
      assert.equal(workerTools.includes("mcp__routeronly__r_ping"), false);
    } finally {
      await foreground.close();
    }
  });
});

test("project-level MCP overrides, project-only server with multi-workspace roots, and reopen persistence", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws1 = join(dir, "ws-one");
    const ws2 = join(dir, "ws-two");
    const ws3 = join(dir, "ws-three");
    await Promise.all([
      mkdir(ws1, { recursive: true }),
      mkdir(ws2, { recursive: true }),
      mkdir(ws3, { recursive: true }),
    ]);

    const sharedSrv = new FakeMcpServer([mcpTool("shared_tool", "Shared tool")]);
    const toDisableSrv = new FakeMcpServer([mcpTool("disabled_tool", "To disable")]);
    const projOnlySrv = new FakeMcpServer([mcpTool("local_tool", "Project local tool")]);

    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    const mcpFactory = ({ entry }: TransportSpec) => {
      if (entry.name === "shared") return sharedSrv.createTransport();
      if (entry.name === "todisable") return toDisableSrv.createTransport();
      if (entry.name === "projonly") return projOnlySrv.createTransport();
      throw new Error(`Unexpected server ${entry.name}`);
    };

    let foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      userHomeDir: null,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
      createMcpTransport: mcpFactory,
    });

    let projectId: string;
    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      await client.putMcpConfig({
        servers: {
          shared: { command: "shared-cmd", exposure: "direct" },
          todisable: { command: "todisable-cmd", exposure: "direct" },
        },
      });

      projectId = (await client.createProject({ workspaces: [ws1, ws2], title: "ProjMcp" })).project
        .id;
      const handle = await foreground.engine.openProject(projectId);

      const openCountBefore = sharedSrv.openCount;
      const initialTools = (await handle.root.agent(BACKGROUND_CONTEXT)).tools.map((t) => t.name);
      assert.equal(initialTools.includes("mcp__shared__shared_tool"), true);
      assert.equal(initialTools.includes("mcp__todisable__disabled_tool"), true);

      await assert.rejects(
        client.mcp(projectId).upsertServer("ghost", { config: { enabled: false } }),
        (err: unknown) => err instanceof EeveeApiError && err.status === 400,
      );

      const projState = await client.mcp(projectId).putConfig({
        servers: {
          todisable: { enabled: false },
          shared: { roles: { router: false, worker: true } },
          projonly: { command: "projonly-cmd", exposure: "direct" },
        },
      });
      parseWithSchema(ProjectMcpStateResponseSchema, projState);
      assert.equal(
        sharedSrv.openCount,
        openCountBefore,
        "roles-only override keeps the connection",
      );
      assert.equal(projState.status.find((s) => s.name === "todisable")?.scope, "override");
      assert.equal(projState.status.find((s) => s.name === "todisable")?.status, "disabled");
      assert.equal(projState.status.find((s) => s.name === "shared")?.scope, "override");
      assert.equal(projState.status.find((s) => s.name === "projonly")?.scope, "project");
      assert.equal(projState.status.find((s) => s.name === "projonly")?.status, "connected");

      const afterTools = (await handle.root.agent(BACKGROUND_CONTEXT)).tools.map((t) => t.name);
      assert.equal(afterTools.includes("mcp__projonly__local_tool"), true);
      assert.equal(afterTools.includes("mcp__todisable__disabled_tool"), false);
      assert.equal(afterTools.includes("mcp__shared__shared_tool"), false);

      const roots1 = await projOnlySrv.requestRoots();
      assert.deepEqual(roots1.roots, [
        { uri: pathToFileURL(ws1).href, name: basename(ws1) },
        { uri: pathToFileURL(ws2).href, name: basename(ws2) },
      ]);

      const opensBeforeRoots = projOnlySrv.openCount;
      await client.updateProject(projectId, { workspaces: [ws1, ws3] });
      await waitFor(() => projOnlySrv.rootsChangedCount === 1, "project roots list_changed");
      assert.equal(projOnlySrv.openCount, opensBeforeRoots);
      const roots2 = await projOnlySrv.requestRoots();
      assert.deepEqual(roots2.roots, [
        { uri: pathToFileURL(ws1).href, name: basename(ws1) },
        { uri: pathToFileURL(ws3).href, name: basename(ws3) },
      ]);

      projOnlySrv.pushLog("warn", "proj-logger", "project specific log line");
      await waitFor(async () => {
        const logs = await client.mcp(projectId).getLogs("projonly");
        return logs.lines.some((line) => line.includes("proj-logger: project specific log line"));
      }, "project MCP logs");
    } finally {
      await foreground.close();
    }

    const prevOpens = projOnlySrv.openCount;
    foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      userHomeDir: null,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
      },
      createMcpTransport: mcpFactory,
    });
    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const reopenedState = await client.mcp(projectId).getState();
      assert.ok(Object.hasOwn(reopenedState.projectServers, "projonly"));
      assert.ok(Object.hasOwn(reopenedState.projectServers, "todisable"));

      const reopenedHandle = await foreground.engine.openProject(projectId);
      await waitFor(() => projOnlySrv.openCount > prevOpens, "reopened project server connected");
      await waitFor(async () => {
        const names = (await reopenedHandle.root.agent(BACKGROUND_CONTEXT)).tools.map(
          (t) => t.name,
        );
        return names.includes("mcp__projonly__local_tool");
      }, "persisted projonly tool active after Engine reopen");

      await client.mcp(projectId).deleteServer("todisable");
      await client.mcp(projectId).deleteServer("shared");
      const afterClear = await client.mcp(projectId).deleteServer("projonly");
      assert.deepEqual(afterClear.projectServers, {});
      assert.equal(
        afterClear.status.some((s) => s.name === "projonly"),
        false,
      );

      await waitFor(async () => {
        const names = (await reopenedHandle.root.agent(BACKGROUND_CONTEXT)).tools.map(
          (t) => t.name,
        );
        return (
          names.includes("mcp__shared__shared_tool") &&
          names.includes("mcp__todisable__disabled_tool") &&
          !names.includes("mcp__projonly__local_tool")
        );
      }, "switched back to global MCP config");
    } finally {
      await foreground.close();
    }
  });
});

test("Engine.open starts background connections without blocking on slow server directly", async () => {
  await withTempDir(async (dir) => {
    const store = EngineStore.open(join(dir, "engine.sqlite"));
    store.setKv(KV_MCP_SERVERS, {
      slow: { command: "slow-cmd" },
    });
    store.close();

    const slow = new FakeMcpServer([mcpTool("never", "Never ready")]);
    slow.hangInitialize = true;

    const start = Date.now();
    const engine = await Engine.open({
      dataDir: dir,
      userHomeDir: null,
      createMcpTransport: () => slow.createTransport(),
    });
    try {
      assert.ok(Date.now() - start < 1000, "Engine.open must not await slow MCP initialize");
      assert.equal(engine.mcp().getState().status[0]?.status, "connecting");
    } finally {
      await engine.close();
    }
  });
});

test("Engine MCP clients introduce themselves with the Engine version", async () => {
  await withTempDir(async (dir) => {
    const store = EngineStore.open(join(dir, "engine.sqlite"));
    store.setKv(KV_MCP_SERVERS, { docs: { command: "docs-cmd" } });
    store.close();

    const server = new FakeMcpServer();
    const engine = await Engine.open({
      dataDir: dir,
      userHomeDir: null,
      createMcpTransport: () => server.createTransport(),
    });
    try {
      await waitFor(() => server.clientInfo !== undefined, "MCP initialize");
      assert.deepEqual(server.clientInfo, { name: "eevee", version: ENGINE_VERSION });
    } finally {
      await engine.close();
    }
  });
});

test("concurrent project MCP mutations serialize per project without leaking transports", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });

    const srvA = new FakeMcpServer([mcpTool("tool_a", "Tool A")]);
    srvA.openDelayMs = 30;
    const srvB = new FakeMcpServer([mcpTool("tool_b", "Tool B")]);
    srvB.openDelayMs = 30;

    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      userHomeDir: null,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
      },
      createMcpTransport: ({ entry }: TransportSpec) => {
        if (entry.name === "srva") return srvA.createTransport();
        if (entry.name === "srvb") return srvB.createTransport();
        throw new Error(`Unexpected server ${entry.name}`);
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const projectId = (await client.createProject({ workspaces: [ws], title: "ConcurrentMcp" }))
        .project.id;
      const handle = await foreground.engine.openProject(projectId);

      await Promise.all([
        client.mcp(projectId).upsertServer("srva", {
          config: { command: "a-cmd", exposure: "direct" },
        }),
        client.mcp(projectId).upsertServer("srvb", {
          config: { command: "b-cmd", exposure: "direct" },
        }),
      ]);

      assert.equal(srvA.openCount, 1, "srvA should open only once");
      assert.equal(srvB.openCount, 1, "srvB should open only once");
      assert.equal(srvA.closeCount, 0, "srvA should remain open");
      assert.equal(srvB.closeCount, 0, "srvB should remain open");

      const agentTools = (await handle.root.agent(BACKGROUND_CONTEXT)).tools.map((t) => t.name);
      assert.equal(agentTools.includes("mcp__srva__tool_a"), true);
      assert.equal(agentTools.includes("mcp__srvb__tool_b"), true);

      await client.mcp(projectId).deleteServer("srvb");
      await Promise.all([
        client.mcp(projectId).upsertServer("srvb", {
          config: { command: "b-cmd", exposure: "direct" },
        }),
        client.mcp(projectId).deleteServer("srva"),
      ]);
      await client.mcp(projectId).putConfig({ servers: {} });
      await Promise.all([
        client.mcp(projectId).upsertServer("srva", {
          config: { command: "a-cmd", exposure: "direct" },
        }),
        client
          .mcp(projectId)
          .deleteServer("srva")
          .catch(() => undefined),
      ]);
    } finally {
      await foreground.close();
    }

    assert.equal(srvA.openCount, srvA.closeCount, "all srvA transports must be closed");
    assert.equal(srvB.openCount, srvB.closeCount, "all srvB transports must be closed");
  });
});

test("global MCP delete, putMcpConfig, and importConfig prune orphan project partial overrides and preserve project-only servers", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });

    const s1 = new FakeMcpServer([mcpTool("t1", "Tool 1")]);
    const s2 = new FakeMcpServer([mcpTool("t2", "Tool 2")]);
    const s3 = new FakeMcpServer([mcpTool("t3", "Tool 3")]);
    const projFull = new FakeMcpServer([mcpTool("pf", "Project full")]);

    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      userHomeDir: null,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
      },
      createMcpTransport: ({ entry }: TransportSpec) => {
        if (entry.name === "s1") return s1.createTransport();
        if (entry.name === "s2") return s2.createTransport();
        if (entry.name === "s3") return s3.createTransport();
        if (entry.name === "projfull") return projFull.createTransport();
        throw new Error(`Unexpected server ${entry.name}`);
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      await client.putMcpConfig({
        servers: {
          s1: { command: "s1-cmd", exposure: "direct" },
          s2: { command: "s2-cmd", exposure: "direct" },
        },
      });

      const projectId = (await client.createProject({ workspaces: [ws], title: "OrphanPrune" }))
        .project.id;
      const handle = await foreground.engine.openProject(projectId);

      await client.mcp(projectId).putConfig({
        servers: {
          s1: { enabled: false },
          projfull: { command: "pf-cmd", exposure: "direct" },
        },
      });

      await client.deleteMcpServer("s1");
      const stateAfterDelete = await client.mcp(projectId).getState();
      assert.equal(Object.hasOwn(stateAfterDelete.projectServers, "s1"), false);
      assert.equal(Object.hasOwn(stateAfterDelete.projectServers, "projfull"), true);

      await client.mcp(projectId).upsertServer("s2", { config: { enabled: false } });
      await client.mcp(projectId).deleteServer("projfull");

      const s2ClosesBefore = s2.closeCount;
      await client.putMcpConfig({
        servers: {
          s3: { command: "s3-cmd", exposure: "direct" },
        },
      });
      const stateAfterPut = await client.mcp(projectId).getState();
      assert.deepEqual(stateAfterPut.projectServers, {});
      assert.ok(
        s2.closeCount > s2ClosesBefore,
        "project s2 connection closed on last override prune",
      );

      await waitFor(async () => {
        const names = (await handle.root.agent(BACKGROUND_CONTEXT)).tools.map((t) => t.name);
        return names.includes("mcp__s3__t3") && !names.includes("mcp__s2__t2");
      }, "open project picks up global s3 after last override pruned");

      await client.mcp(projectId).upsertServer("s3", {
        config: { roles: { router: false } },
      });

      const bundle = await client.exportConfig();
      await client.importConfig({ ...bundle, mcpServers: {} });
      assert.deepEqual((await client.mcp(projectId).getState()).projectServers, {});
    } finally {
      await foreground.close();
    }
  });
});

test("deleting a global MCP server prunes project overrides and drops it from live views", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });

    const g1 = new FakeMcpServer([mcpTool("t1", "Tool 1")]);
    const projOnly = new FakeMcpServer([mcpTool("tp", "Project Tool")]);

    const engine = await Engine.open({
      dataDir: home,
      userHomeDir: null,
      createMcpTransport: ({ entry }: TransportSpec) => {
        if (entry.name === "g1") return g1.createTransport();
        if (entry.name === "projonly") return projOnly.createTransport();
        throw new Error(`Unexpected server ${entry.name}`);
      },
    });

    try {
      await engine.mcp().putConfig({
        servers: { g1: { command: "g1-cmd", exposure: "direct" } },
      });
      const project = await engine.projects.create({ workspaces: [ws], title: "RollbackTest" });
      await engine.mcp(project.id).putConfig({
        servers: {
          g1: { enabled: false },
          projonly: { command: "proj-cmd", exposure: "direct" },
        },
      });

      await engine.openProject(project.id);
      await waitFor(() => projOnly.openCount === 1, "project-only server connects");
      assert.equal(g1.openCount, 1);

      await engine.mcp().deleteServer("g1");

      assert.deepEqual(getMcpServersRecord(engine.store), {});
      assert.deepEqual(engine.store.getProjectMcpServers(project.id), {
        projonly: { command: "proj-cmd", exposure: "direct" },
      });
      assert.deepEqual(engine.mcpRuntime.global.status(), []);
      assert.deepEqual(
        engine
          .mcp(project.id)
          .getState()
          .status.map((snap) => snap.name),
        ["projonly"],
      );
      await waitFor(() => g1.closeCount === 1, "global g1 connection closes");
      assert.equal(projOnly.closeCount, 0);
    } finally {
      await engine.close();
    }
  });
});

test("concurrent global MCP mutations serialize cleanly without diverging SQLite and the live view", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");

    const servers = new Map<string, FakeMcpServer>([
      ["s1", new FakeMcpServer([mcpTool("t1", "Tool 1")])],
      ["s2", new FakeMcpServer([mcpTool("t2", "Tool 2")])],
      ["s3", new FakeMcpServer([mcpTool("t3", "Tool 3")])],
      ["s4", new FakeMcpServer([mcpTool("t4", "Tool 4")])],
      ["bad_fail", new FakeMcpServer([mcpTool("tb", "Tool Bad")])],
    ]);
    for (const srv of servers.values()) {
      srv.openDelayMs = 20;
    }

    const engine = await Engine.open({
      dataDir: home,
      userHomeDir: null,
      createMcpTransport: ({ entry }: TransportSpec) => {
        const srv = servers.get(entry.name);
        if (srv === undefined) throw new Error(`Unexpected server ${entry.name}`);
        return srv.createTransport();
      },
    });

    try {
      await Promise.all([
        engine.mcp().upsertServer("s1", { config: { command: "cmd-1", exposure: "direct" } }),
        engine.mcp().upsertServer("s2", { config: { command: "cmd-2", exposure: "direct" } }),
        engine.mcp().upsertServer("s3", { config: { command: "cmd-3", exposure: "direct" } }),
      ]);

      assert.deepEqual(Object.keys(getMcpServersRecord(engine.store)).sort(), ["s1", "s2", "s3"]);
      assert.deepEqual(
        engine.mcpRuntime.global
          .status()
          .map((snap) => snap.name)
          .sort(),
        ["s1", "s2", "s3"],
      );

      const results = await Promise.allSettled([
        engine.mcp().deleteServer("s2"),
        engine.mcp().upsertServer("s4", { config: { command: "cmd-4", exposure: "direct" } }),
        engine
          .mcp()
          .upsertServer("bad_fail", { config: { command: "cmd-bad", exposure: "bogus" as never } }),
      ]);
      assert.equal(results[0].status, "fulfilled");
      assert.equal(results[1].status, "fulfilled");
      assert.equal(results[2].status, "rejected");

      assert.deepEqual(Object.keys(getMcpServersRecord(engine.store)).sort(), ["s1", "s3", "s4"]);
      assert.deepEqual(
        engine.mcpRuntime.global
          .status()
          .map((snap) => snap.name)
          .sort(),
        ["s1", "s3", "s4"],
      );
    } finally {
      await engine.close();
    }
  });
});

test("importConfig rolls back SQLite KV, pruned project overrides, models.json, and modelRuntime when applying config fails", async () => {
  await withTempDir(async (dir) => {
    const homeWithModels = join(dir, "home-with-models");
    const homeWithoutModels = join(dir, "home-without-models");
    const ws = join(dir, "ws");
    await mkdir(homeWithModels, { recursive: true });
    await mkdir(ws, { recursive: true });

    const initialModelsRaw = `${JSON.stringify(
      {
        providers: {
          "orig-p": {
            baseUrl: "http://127.0.0.1:1/v1",
            api: "openai-responses",
            apiKey: "orig-key",
            models: [{ id: "orig-1", name: "Original Model" }],
          },
        },
      },
      null,
      2,
    )}\n`;
    await writeFile(join(homeWithModels, "models.json"), initialModelsRaw, "utf8");

    const g1 = new FakeMcpServer([mcpTool("t1", "Tool 1")]);
    const projOnly = new FakeMcpServer([mcpTool("tp", "Project Tool")]);
    const g1Url = "http://127.0.0.1:9999/mcp";

    const engineA = await Engine.open({
      dataDir: homeWithModels,
      userHomeDir: null,
      createMcpTransport: ({ entry }: TransportSpec) => {
        if (entry.name === "g1") return g1.createTransport();
        if (entry.name === "projonly") return projOnly.createTransport();
        throw new Error(`Unexpected server ${entry.name}`);
      },
    });

    try {
      await engineA.settings.put({ backgroundAfterMs: 4 });
      await engineA.settings.putModelProfiles({
        profiles: [
          {
            id: "orig",
            model: { provider: "orig-p", modelId: "orig-1" },
            description: "Original profile",
          },
        ],
      });
      await engineA.skills.putPolicy({ policy: { myskill: "disabled" } });
      await engineA.mcp().putConfig({
        servers: { g1: { type: "http", url: g1Url, exposure: "direct" } },
      });

      const project = await engineA.projects.create({ workspaces: [ws], title: "ImportRollback" });
      await engineA.mcp(project.id).putConfig({
        servers: {
          g1: { enabled: false },
          projonly: { command: "proj-cmd", exposure: "direct" },
        },
      });

      const handle = await engineA.openProject(project.id);
      const originalConfigApplied = handle.configApplied.bind(handle);
      let failOnce = true;
      handle.configApplied = async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error("simulated import apply failure");
        }
        return originalConfigApplied();
      };

      await assert.rejects(
        engineA.settings.importConfig({
          version: 1,
          settings: { backgroundAfterMs: 9 },
          modelProfiles: { profiles: [] },
          mcpServers: { g2: { command: "g2-cmd", exposure: "direct" } },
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
        }),
        /simulated import apply failure/,
      );

      assert.deepEqual(readEngineSettings(engineA.store), { backgroundAfterMs: 4 });
      assert.deepEqual(readModelProfiles(engineA.store), {
        profiles: [
          {
            id: "orig",
            model: { provider: "orig-p", modelId: "orig-1" },
            description: "Original profile",
          },
        ],
      });
      assert.deepEqual(readGlobalSkillsPolicy(engineA.store), { myskill: "disabled" });
      assert.deepEqual(getMcpServersRecord(engineA.store), {
        g1: { type: "http", url: g1Url, exposure: "direct" },
      });
      assert.deepEqual(engineA.store.getProjectMcpServers(project.id), {
        g1: { enabled: false },
        projonly: { command: "proj-cmd", exposure: "direct" },
      });
      assert.equal(await readFile(join(homeWithModels, "models.json"), "utf8"), initialModelsRaw);
      assert.ok(engineA.modelRuntime.resolveModel({ provider: "orig-p", modelId: "orig-1" }));
      assert.equal(
        engineA.modelRuntime.resolveModel({ provider: "imported", modelId: "imp-1" }),
        undefined,
      );
    } finally {
      await engineA.close();
    }

    const engineB = await Engine.open({ dataDir: homeWithoutModels, userHomeDir: null });
    try {
      const freshProject = await engineB.projects.create({ workspaces: [ws], title: "Fresh" });
      const freshHandle = await engineB.openProject(freshProject.id);
      freshHandle.configApplied = async () => {
        throw new Error("simulated fresh import failure");
      };

      await assert.rejects(
        engineB.settings.importConfig({
          version: 1,
          settings: { backgroundAfterMs: 7 },
          modelProfiles: { profiles: [] },
          mcpServers: {},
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
        }),
        /simulated fresh import failure/,
      );

      await assert.rejects(stat(join(homeWithoutModels, "models.json")), { code: "ENOENT" });
      assert.deepEqual(engineB.modelRuntime.config(), { providers: {} });
      assert.deepEqual(readEngineSettings(engineB.store), {});
    } finally {
      await engineB.close();
    }
  });
});

test("MCP state redacts secrets by default and non-destructively restores redacted writes across global, project, and config export/import", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });

    const stdioServer = new FakeMcpServer([mcpTool("ping", "Ping")]);
    const httpServer = new FakeMcpServer([mcpTool("fetch", "Fetch")]);

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      userHomeDir: null,
      createMcpTransport: ({ entry }: TransportSpec) => {
        if ("command" in entry.config) return stdioServer.createTransport();
        return httpServer.createTransport();
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const projectId = (await client.createProject({ workspaces: [ws], title: "RedactMcp" }))
        .project.id;

      const globalState = await client.putMcpConfig({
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
      assert.equal(JSON.stringify(globalState).includes("stdio-secret-1"), false);
      assert.equal(JSON.stringify(globalState).includes("global-http-secret"), false);

      await client.upsertMcpServer("remotehttp", {
        config: {
          type: "http",
          url: "http://127.0.0.1:9111/mcp",
          headers: {
            authorization: REDACTED_SECRET,
            "X-Public": "updated-plain",
            "X-Unbacked-Key": REDACTED_SECRET,
          },
        },
      });
      await client.putMcpConfig({
        servers: {
          localstdio: {
            command: "stdio-mcp",
            env: { API_TOKEN: REDACTED_SECRET, REF_KEY: "$FROM_ENV", UNBACKED: REDACTED_SECRET },
          },
          remotehttp: {
            type: "http",
            url: "http://127.0.0.1:9111/mcp",
            headers: {
              authorization: REDACTED_SECRET,
              "X-Public": "updated-plain",
            },
          },
        },
      });

      const rawGlobal = getMcpServersRecord(foreground.engine.store);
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
      assert.equal(JSON.stringify(redactedBundle).includes("stdio-secret-1"), false);
      const fullBundle = await client.exportConfig({ includeSecrets: true });
      assert.equal(JSON.stringify(fullBundle).includes("global-http-secret"), true);
      assert.equal(JSON.stringify(fullBundle).includes("stdio-secret-1"), true);

      await client.importConfig(redactedBundle);
      const rawAfterImport = getMcpServersRecord(foreground.engine.store);
      assert.equal(
        (rawAfterImport.localstdio as { env?: Record<string, string> }).env?.API_TOKEN,
        "stdio-secret-1",
      );

      const projInherited = await client.mcp(projectId).getState();
      assert.equal(JSON.stringify(projInherited).includes("global-http-secret"), false);
      assert.equal(JSON.stringify(projInherited).includes("stdio-secret-1"), false);

      const projForked = await client.mcp(projectId).upsertServer("remotehttp", {
        config: {
          type: "http",
          url: "http://127.0.0.1:9111/mcp",
          headers: { Authorization: REDACTED_SECRET, "X-Scope": "proj" },
        },
      });
      assert.equal(JSON.stringify(projForked).includes("global-http-secret"), false);
      const storedProj1 = foreground.engine.store.getProjectMcpServers(projectId);
      assert.equal(
        (storedProj1?.remotehttp as { headers?: Record<string, string> } | undefined)?.headers
          ?.Authorization,
        "Bearer global-http-secret",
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
      const storedProj2 = foreground.engine.store.getProjectMcpServers(projectId);
      assert.deepEqual(
        (storedProj2?.remotehttp as { headers?: Record<string, string> } | undefined)?.headers,
        {
          Authorization: "Bearer proj-only-secret",
          "X-Extra": "ok",
        },
      );
    } finally {
      await foreground.close();
    }
  });
});

test("PATCH /mcp/servers/:name (global + project) preserves untouched/redacted secrets and PATCH /skills/policy updates entries atomically", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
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
    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      userHomeDir: null,
      createMcpTransport: () => fakeMcp.createTransport(),
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const transport = new HttpTransport({ baseUrl: foreground.url });
      const patchMcp = (name: string, input: PatchMcpServerRequest, project?: string) =>
        project === undefined
          ? transport.patch(`/mcp/servers/${name}`, McpStateResponseSchema, input)
          : transport.patch(
              `/projects/${project}/mcp/servers/${name}`,
              ProjectMcpStateResponseSchema,
              input,
            );
      const patchSkills = (input: PatchSkillsPolicyRequest, project?: string) =>
        transport.patch(
          project === undefined ? "/skills/policy" : `/projects/${project}/skills/policy`,
          SkillsListResponseSchema,
          input,
        );
      const projectId = (await client.createProject({ workspaces: [ws], title: "PatchOps" }))
        .project.id;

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

      const patchedStdio = await transport.patch("/mcp/servers/stdio1", McpStateResponseSchema, {
        description: null,
        env: { SECRET_A: REDACTED_SECRET, NEW_C: "val-c" },
        toolExposure: { oldTool: null, ping: "direct" },
        roles: { worker: null },
      });
      assert.equal(patchedStdio.servers.stdio1?.description, undefined);
      assert.equal(JSON.stringify(patchedStdio).includes("val-a"), false);

      const rawStdio = getMcpServersRecord(foreground.engine.store).stdio1;
      assert.ok(rawStdio && "env" in rawStdio);
      assert.deepEqual(rawStdio.env, { SECRET_A: "val-a", KEEP_B: "val-b", NEW_C: "val-c" });
      assert.deepEqual(rawStdio.toolExposure, { ping: "direct" });
      assert.deepEqual(rawStdio.roles, { router: true });

      await patchMcp("http1", {
        headers: { "X-Added": "yes", authorization: REDACTED_SECRET },
      });
      const rawHttp = getMcpServersRecord(foreground.engine.store).http1;
      assert.ok(rawHttp && "url" in rawHttp);
      assert.deepEqual(rawHttp.headers, {
        "X-Keep": "keep",
        "X-Added": "yes",
        authorization: "Bearer top-secret",
      });

      await patchMcp("brandnew", {
        command: "brand-cmd",
        env: { TOKEN: "fresh-secret" },
      });
      assert.equal(
        (getMcpServersRecord(foreground.engine.store).brandnew as { env?: Record<string, string> })
          ?.env?.TOKEN,
        "fresh-secret",
      );

      await patchMcp(
        "http1",
        {
          enabled: false,
        },
        projectId,
      );
      assert.deepEqual(foreground.engine.store.getProjectMcpServers(projectId)?.http1, {
        enabled: false,
      });

      await patchMcp(
        "http1",
        {
          type: "http",
          url: "http://127.0.0.1:9199/mcp",
          headers: { Authorization: REDACTED_SECRET, "X-Proj": "p1" },
        },
        projectId,
      );
      const projHttp = foreground.engine.store.getProjectMcpServers(projectId)?.http1;
      assert.ok(projHttp && "headers" in projHttp);
      assert.equal(projHttp.headers?.Authorization, "Bearer top-secret");
      assert.equal(projHttp.headers?.["X-Proj"], "p1");

      await patchMcp(
        "http1",
        {
          headers: { "X-Proj": null, "X-Second": "p2" },
        },
        projectId,
      );
      const projHttp2 = foreground.engine.store.getProjectMcpServers(projectId)?.http1;
      assert.ok(projHttp2 && "headers" in projHttp2);
      assert.deepEqual(projHttp2.headers, {
        Authorization: "Bearer top-secret",
        "X-Second": "p2",
      });

      const g1 = await patchSkills({ entries: { alpha: "disabled", beta: "user" } });
      assert.deepEqual(g1.globalPolicy, { alpha: "disabled", beta: "user" });

      const g2 = await patchSkills({ entries: { alpha: null } });
      assert.deepEqual(g2.globalPolicy, { beta: "user" });

      const p1 = await patchSkills({ entries: { alpha: "model", beta: "disabled" } }, projectId);
      assert.deepEqual(p1.projectPolicy, { alpha: "model", beta: "disabled" });
      assert.equal(p1.skills.find((s) => s.name === "beta")?.effectiveMode, "disabled");

      const p2 = await patchSkills({ entries: { alpha: null, beta: null } }, projectId);
      assert.equal(p2.projectPolicy, undefined);
      assert.equal(p2.skills.find((s) => s.name === "beta")?.effectiveMode, "user");
    } finally {
      await foreground.close();
    }
  });
});

test("getProjectMcpLogs uses the project log for stdio servers and the global log for HTTP servers", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });

    const fakeMcp = new FakeMcpServer([mcpTool("ping", "Ping")]);
    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      userHomeDir: null,
      createMcpTransport: () => fakeMcp.createTransport(),
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      await client.mcp().upsertServer("local", {
        config: { command: "local-cmd", exposure: "direct" },
      });
      await client.mcp().upsertServer("remote", {
        config: { type: "http", url: "http://127.0.0.1:9/mcp", exposure: "direct" },
      });
      const project = (await client.createProject({ workspaces: [ws], title: "Logs" })).project;

      const globalLogs = await client.mcp().getLogs("local");
      assert.equal(globalLogs.logPath, join(home, "logs", "mcp.log"));
      const stdioLogs = await client.mcp(project.id).getLogs("local");
      const storageId = foreground.engine.store.getProjectStorageId(project.id);
      assert.ok(storageId);
      assert.equal(stdioLogs.logPath, join(home, "projects", storageId, "logs", "mcp.log"));
      const httpLogs = await client.mcp(project.id).getLogs("remote");
      assert.equal(httpLogs.logPath, globalLogs.logPath);
    } finally {
      await foreground.close();
    }
  });
});

test("importEngineConfig recovers atomically on invalid modelsConfig and modelRuntime.reload failure without mutating SQLite", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(home, { recursive: true });
    await mkdir(ws, { recursive: true });

    const initialModelsRaw = JSON.stringify(
      {
        providers: {
          orig: {
            baseUrl: "http://127.0.0.1:4101/v1",
            api: "openai-completions",
            apiKey: "orig-key",
            models: [{ id: "orig-m1" }],
          },
        },
      },
      null,
      2,
    );
    await writeFile(join(home, "models.json"), initialModelsRaw, "utf8");

    const g1Url = "http://127.0.0.1:9455/mcp";
    const fakeMcp = new FakeMcpServer([mcpTool("ping", "Ping")]);
    const engine = await Engine.open({
      dataDir: home,
      userHomeDir: null,
      createMcpTransport: () => fakeMcp.createTransport(),
    });

    try {
      await engine.settings.put({ backgroundAfterMs: 5 });
      await engine.skills.putPolicy({ policy: { keptSkill: "user" } });
      await engine.mcp().putConfig({
        servers: { g1: { type: "http", url: g1Url, exposure: "direct" } },
      });

      await assert.rejects(
        engine.settings.importConfig({
          version: 1,
          settings: { backgroundAfterMs: 12 },
          modelProfiles: { profiles: [] },
          mcpServers: {},
          modelsConfig: {
            providers: {
              bad: {
                baseUrl: "http://127.0.0.1:4102/v1",
                api: "not-a-real-api",
                models: [{ id: "bad-1" }],
              },
            },
          },
        }),
        (err: unknown) => err instanceof EngineError && err.code === "invalid_models_config",
      );

      assert.deepEqual(readEngineSettings(engine.store), { backgroundAfterMs: 5 });
      assert.deepEqual(readGlobalSkillsPolicy(engine.store), { keptSkill: "user" });
      assert.deepEqual(getMcpServersRecord(engine.store), {
        g1: { type: "http", url: g1Url, exposure: "direct" },
      });
      assert.equal(await readFile(join(home, "models.json"), "utf8"), initialModelsRaw);

      const originalRuntimeReload = engine.modelRuntime.reload.bind(engine.modelRuntime);
      let failOnce = true;
      engine.modelRuntime.reload = async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error("simulated runtime reload boom");
        }
        return originalRuntimeReload();
      };

      await assert.rejects(
        engine.settings.importConfig({
          version: 1,
          settings: { backgroundAfterMs: 11 },
          modelProfiles: { profiles: [] },
          mcpServers: {},
          modelsConfig: {
            providers: {
              nextp: {
                baseUrl: "http://127.0.0.1:4103/v1",
                api: "openai-completions",
                apiKey: "next-key",
                models: [{ id: "next-1" }],
              },
            },
          },
        }),
        /simulated runtime reload boom/,
      );

      assert.deepEqual(readEngineSettings(engine.store), { backgroundAfterMs: 5 });
      assert.deepEqual(readGlobalSkillsPolicy(engine.store), { keptSkill: "user" });
      assert.deepEqual(getMcpServersRecord(engine.store), {
        g1: { type: "http", url: g1Url, exposure: "direct" },
      });
      assert.equal(await readFile(join(home, "models.json"), "utf8"), initialModelsRaw);
      assert.ok(engine.modelRuntime.resolveModel({ provider: "orig", modelId: "orig-m1" }));
      assert.equal(
        engine.modelRuntime.resolveModel({ provider: "nextp", modelId: "next-1" }),
        undefined,
      );
    } finally {
      await engine.close();
    }
  });
});
