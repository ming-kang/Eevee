import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  contentText,
  createModels,
  createProvider,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Message,
  type Provider,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { CompactionEntry, configure, defineDoc, UserEntry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  LATEST_PROTOCOL_VERSION,
  type Tool as McpTool,
  type McpTransport,
  PipeTransport,
} from "@earendil-works/pi-mcp";
import { int, obj } from "@earendil-works/pi-schema";
import { AuthStorage } from "@eevee/agent/models";
import type { TransportSpec } from "@eevee/mcp";
import { MemoryMetaDoc, type MemoryMetaState } from "@eevee/memory";
import {
  ApiErrorSchema,
  ConfigBundleSchema,
  DeleteProjectResponseSchema,
  EngineSettingsSchema,
  GetProjectResponseSchema,
  ListModelsResponseSchema,
  ListProvidersResponseSchema,
  McpStateResponseSchema,
  ModelProfilesDocumentSchema,
  OkResponseSchema,
  ProjectMemoryResponseSchema,
  ProjectUsageResponseSchema,
  parseWithSchema,
  ReconnectMcpResponseSchema,
  RefreshModelsResponseSchema,
  StartLoginResponseSchema,
} from "@eevee/protocol";
import {
  EeveeApiError,
  EeveeClient,
  type LoginStreamEvent,
  type ProjectSummariesStreamEvent,
} from "@eevee/protocol/client";
import {
  KV_SETTINGS,
  KV_SKILLS_POLICY,
  readEngineSettings,
  readGlobalSkillsPolicy,
} from "../src/engine-config.ts";
import { Engine, EngineStore, StoreValidationError, startForegroundEngine } from "../src/index.ts";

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
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "eevee-engine-4c-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

type PipeLink = {
  readonly onStdout: (bytes: Uint8Array) => void;
  readonly exited: Promise<void>;
  readonly finish: () => void;
  buffer: string;
  closed: boolean;
};

class FakeMcpServer {
  tools: McpTool[];
  failInitialize = false;
  initializeDelayMs = 0;
  readonly calls: { name: string; args: Record<string, unknown> }[] = [];
  private link?: PipeLink;
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();

  constructor(tools: McpTool[] = []) {
    this.tools = [...tools];
  }

  createTransport(): McpTransport {
    return new PipeTransport({
      closeTimeoutMs: 20,
      open: async (handlers) => {
        const link = this.attach(handlers.onStdout);
        return {
          write: (data) => this.receive(link, data),
          closeStdin: () => this.finish(link),
          close: () => this.finish(link),
          exited: link.exited,
        };
      },
    });
  }

  private attach(onStdout: (bytes: Uint8Array) => void): PipeLink {
    let finish = () => {};
    const exited = new Promise<void>((resolve) => {
      finish = () => resolve();
    });
    const link: PipeLink = { onStdout, exited, finish, buffer: "", closed: false };
    this.link = link;
    return link;
  }

  private finish(link: PipeLink): void {
    if (link.closed) return;
    link.closed = true;
    if (this.link === link) this.link = undefined;
    queueMicrotask(link.finish);
  }

  private send(link: PipeLink, message: Record<string, unknown>): void {
    if (link.closed) return;
    link.onStdout(this.encoder.encode(`${JSON.stringify(message)}\n`));
  }

  private receive(link: PipeLink, data: Uint8Array | string): void {
    if (link.closed) return;
    link.buffer += typeof data === "string" ? data : this.decoder.decode(data, { stream: true });
    for (;;) {
      const newline = link.buffer.indexOf("\n");
      if (newline < 0) return;
      const line = link.buffer.slice(0, newline).trim();
      link.buffer = link.buffer.slice(newline + 1);
      if (line === "") continue;
      this.handleMessage(link, JSON.parse(line) as Record<string, unknown>);
    }
  }

  private handleMessage(link: PipeLink, message: Record<string, unknown>): void {
    if (!("id" in message)) return;
    const id = message.id as string | number;
    const method = message.method;
    if (method === "initialize") {
      if (this.failInitialize) {
        this.send(link, {
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: "initialize failed" },
        });
        return;
      }
      const reply = () =>
        this.send(link, {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: LATEST_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: "fake-mcp", version: "1.0.0" },
          },
        });
      if (this.initializeDelayMs > 0) setTimeout(reply, this.initializeDelayMs);
      else reply();
      return;
    }
    if (method === "tools/list") {
      this.send(link, { jsonrpc: "2.0", id, result: { tools: this.tools } });
      return;
    }
    if (method === "tools/call") {
      const req = (message.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
      const name = req.name ?? "";
      const args = req.arguments ?? {};
      this.calls.push({ name, args });
      this.send(link, {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: `mcp:${name}:${JSON.stringify(args)}` }] },
      });
      return;
    }
    this.send(link, {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unknown method: ${String(method)}` },
    });
  }
}

function mcpTool(name: string, description: string): McpTool {
  return {
    name,
    description,
    inputSchema: { type: "object", properties: { value: { type: "string" } } },
  };
}

function createOAuthTestProvider(id: string, faux: ReturnType<typeof fauxProvider>): Provider {
  return createProvider({
    id,
    name: "OAuth Test Provider",
    baseUrl: "https://oauth-test.example.com",
    models: [
      {
        id: "oauth-model-1",
        name: "OAuth Model 1",
        api: "openai-completions",
        provider: id,
        baseUrl: "https://oauth-test.example.com",
        input: ["text"],
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow: 32_000,
        maxTokens: 4_096,
      },
    ],
    api: faux.provider,
    auth: {
      apiKey: {
        name: "OAuth Test API Key",
        login: async (interaction) => {
          const key = await interaction.prompt({
            type: "secret",
            message: "Paste API key",
          });
          return { type: "api_key", key };
        },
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
          const mode = await interaction.prompt({
            type: "select",
            message: "Select account tier",
            options: [
              { id: "pro", label: "Pro" },
              { id: "team", label: "Team" },
            ],
          });
          const code = await interaction.prompt({
            type: "manual_code",
            message: "Enter authorization code",
          });
          return {
            type: "oauth",
            access: `access-${mode}-${code}`,
            refresh: `refresh-${code}`,
            expires: Date.now() + 3_600_000,
          };
        },
        refresh: async (credential) => ({
          ...credential,
          expires: Date.now() + 3_600_000,
        }),
        toAuth: async (credential) => ({ apiKey: credential.access }),
      },
    },
  });
}

test("providers list, API key login/logout, and interactive OAuth & cancel flows over SSE", async () => {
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
          return [
            {
              id: "dynamic-1",
              name: "Dynamic 1",
              api: "openai-completions",
              provider: "refreshable",
              baseUrl: "https://refreshable.example.com",
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              reasoning: false,
              contextWindow: 16_000,
              maxTokens: 2048,
            },
          ];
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

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      credentials,
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const authHeader = {};

      const wrongMethodProviders = await fetch(`${foreground.url}/api/providers`, {
        method: "PUT",
        headers: authHeader,
      });
      assert.equal(wrongMethodProviders.status, 405);
      assert.equal(wrongMethodProviders.headers.get("allow"), "GET, POST");
      parseWithSchema(ApiErrorSchema, await wrongMethodProviders.json());

      const initialProviders = await client.listProviders();
      parseWithSchema(ListProvidersResponseSchema, initialProviders);
      const oauthEntry = initialProviders.providers.find((p) => p.id === "oauth-test");
      assert.ok(oauthEntry);
      assert.equal(oauthEntry.configured, false);
      assert.equal(oauthEntry.authMethods.oauth, true);
      assert.equal(oauthEntry.authMethods.apiKeyLogin, true);
      assert.equal(oauthEntry.modelCount, 1);

      const availBefore = await client.listModels({ available: true });
      parseWithSchema(ListModelsResponseSchema, availBefore);
      assert.equal(availBefore.models.length, 0);

      parseWithSchema(
        OkResponseSchema,
        await client.setProviderApiKey("refreshable", { key: "sk-refresh" }),
      );
      const refreshRes = await client.refreshModels({ providers: ["refreshable"], force: true });
      parseWithSchema(RefreshModelsResponseSchema, refreshRes);
      assert.equal(refreshedOnce, true);
      assert.deepEqual(refreshRes.errors, {});

      const listedDynamic = await client.listModels({ provider: "refreshable", available: true });
      assert.equal(listedDynamic.models.length, 1);
      assert.equal(listedDynamic.models[0]?.id, "dynamic-1");

      const session = await client.startProviderLogin("oauth-test", { type: "oauth" });
      parseWithSchema(StartLoginResponseSchema, session);

      const seenEvents: LoginStreamEvent[] = [];
      for await (const evt of client.streamLoginSession("oauth-test", session.sessionId)) {
        seenEvents.push(evt);
        if (evt.type === "prompt") {
          if (evt.prompt.type === "select") {
            await client.submitLoginInput("oauth-test", session.sessionId, {
              promptId: evt.prompt.promptId,
              value: "pro",
            });
          } else {
            await client.submitLoginInput("oauth-test", session.sessionId, {
              promptId: evt.prompt.promptId,
              value: "code-42",
            });
          }
        }
      }
      assert.deepEqual(
        seenEvents.map((e) => e.type),
        ["auth", "prompt", "prompt", "complete"],
      );

      const afterOAuth = await client.listProviders();
      const oauthAfter = afterOAuth.providers.find((p) => p.id === "oauth-test");
      assert.equal(oauthAfter?.configured, true);
      assert.equal(oauthAfter?.authType, "oauth");
      const storedCred = await credentials.read("oauth-test");
      assert.equal(storedCred?.type, "oauth");
      if (storedCred?.type === "oauth") {
        assert.equal(storedCred.access, "access-pro-code-42");
      }

      const cancelSession = await client.startProviderLogin("oauth-test", { type: "api_key" });
      const cancelEvents: LoginStreamEvent[] = [];
      for await (const evt of client.streamLoginSession("oauth-test", cancelSession.sessionId)) {
        cancelEvents.push(evt);
        if (evt.type === "prompt") {
          await client.cancelLoginSession("oauth-test", cancelSession.sessionId);
        }
      }
      const lastCancelEvent = cancelEvents.at(-1);
      assert.equal(lastCancelEvent?.type, "error");
      if (lastCancelEvent?.type === "error") {
        assert.equal(lastCancelEvent.error.code, "login_cancelled");
      }

      parseWithSchema(OkResponseSchema, await client.logoutProvider("oauth-test"));
      const afterLogout = await client.listProviders();
      assert.equal(afterLogout.providers.find((p) => p.id === "oauth-test")?.configured, false);
    } finally {
      await foreground.close();
    }
  });
});

test("settings, model profiles, project update, and memory take effect live on the next LLM request", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws1 = join(dir, "ws1");
    const ws2 = join(dir, "ws2");
    await mkdir(ws1, { recursive: true });
    await mkdir(ws2, { recursive: true });

    const faux = fauxProvider({ models: [{ id: MODEL_ID }, { id: "faux-2" }] });
    const models = createModels();
    models.setProvider(faux.provider);

    const seenPrompts: string[] = [];
    const seenModels: string[] = [];
    const brain: FauxResponseFactory = (context, _opts, _state, model) => {
      seenPrompts.push(getCurrentSystemPrompt(context.messages));
      seenModels.push(model.id);
      return fauxAssistantMessage("ack");
    };
    faux.setResponses(Array.from({ length: 10 }, () => brain));

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const created = await client.createProject({
        workspaces: [ws1],
        title: "Alpha",
        memory: "Memory v1",
      });
      const projectId = created.project.id;

      const sendAndWait = async (text: string) => {
        const handle = await foreground.engine.openProject(projectId);
        await client.sendRouterMessage(projectId, { text });
        await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      };

      await sendAndWait("turn 1");
      assert.ok(seenPrompts[0]?.includes("Memory v1"));
      assert.ok(seenPrompts[0]?.includes("Project: Alpha"));
      assert.equal(seenPrompts[0]?.includes("fast-worker"), false);

      const memUpdate = await client.putProjectMemory(projectId, { memory: "Memory v2 strict" });
      parseWithSchema(ProjectMemoryResponseSchema, memUpdate);
      assert.equal(memUpdate.memory, "Memory v2 strict");

      const profilesUpdate = await client.putModelProfiles({
        profiles: [
          {
            id: "fast-worker",
            model: { provider: faux.provider.id, modelId: "faux-2" },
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
        models: {
          router: { provider: faux.provider.id, modelId: "faux-2" },
        },
      });
      parseWithSchema(EngineSettingsSchema, settingsUpdate);

      await sendAndWait("turn 2");
      const secondPrompt = seenPrompts[1] ?? "";
      assert.ok(secondPrompt.includes("Memory v2 strict"));
      assert.ok(secondPrompt.includes("Project: Beta"));
      assert.ok(
        secondPrompt.includes("Configured Worker model profiles (set `profile` on a Ticket):"),
      );
      assert.ok(secondPrompt.includes("- fast-worker: Quick edits"));
      assert.ok(secondPrompt.includes("Prefer fast-worker for simple tasks."));
      assert.equal(seenModels[1], "faux-2");

      const cleared = await client.putProjectMemory(projectId, { memory: null });
      assert.equal(cleared.memory, null);
      await sendAndWait("turn 3");
      assert.equal(seenPrompts[2]?.includes("Memory v2 strict"), false);

      let workerObservedModel: string | undefined;
      const profileStartBrain: FauxResponseFactory = (context, _opts, _state, model) => {
        const last = lastMessage(context);
        if (last?.role === "user" && messageText(last).includes("execute-profiled-task")) {
          workerObservedModel = model.id;
          return fauxAssistantMessage("profiled worker completed");
        }
        return fauxAssistantMessage("done");
      };
      faux.setResponses(Array.from({ length: 10 }, () => profileStartBrain));

      await client.patchSettings({
        models: {
          router: { provider: faux.provider.id, modelId: MODEL_ID },
          worker: { provider: faux.provider.id, modelId: MODEL_ID },
        },
      });
      const { ticket } = await client.createTicket(projectId, {
        title: "Profile runner",
        profile: "fast-worker",
      });
      await client.sendTicket(projectId, ticket.id, { content: "execute-profiled-task" });
      const ticketId = ticket.id;
      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        const view = state.tickets.find((t) => t.id === ticketId);
        return view?.status === "review";
      }, "profile-runner ticket to reach review on fast-worker profile");

      assert.equal(workerObservedModel, "faux-2");
      const profiledTicket = (await client.getTicket(projectId, ticketId)).ticket;
      assert.equal(profiledTicket?.profile, "fast-worker");
      assert.equal(profiledTicket?.run?.profile, "fast-worker");
      assert.deepEqual(profiledTicket?.run?.model, {
        provider: faux.provider.id,
        modelId: "faux-2",
      });
    } finally {
      await foreground.close();
    }
  });
});

test("tool settings merge with project overrides, propagate live, and persist across SQLite reopen", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    let foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const created = await client.createProject({
        workspaces: [ws],
        title: "Tool policy",
        tools: { router: { ls: true } },
      });
      const projectId = created.project.id;
      assert.deepEqual(created.project.tools, {
        router: { ls: true },
      });

      await client.patchSettings({
        tools: {
          router: { ls: false, grep: false },
          worker: { bash: false, powershell: true },
        },
      });
      const handle = await foreground.engine.openProject(projectId);
      const initial = await handle.root.agent(BACKGROUND_CONTEXT);
      const initialNames = initial.tools.map((tool) => tool.name);
      assert.ok(initialNames.includes("ls"));
      assert.equal(initialNames.includes("grep"), false);

      const overridden = await client.updateProject(projectId, {
        tools: {
          router: { read: false, ls: false },
          worker: { grep: true },
        },
      });
      assert.deepEqual(overridden.project.tools, {
        router: { read: false, ls: false },
        worker: { grep: true },
      });
      const only = await handle.root.agent(BACKGROUND_CONTEXT);
      assert.equal(
        only.callable.some((tool) => tool.name === "read"),
        false,
      );
      assert.equal(
        only.callable.some((tool) => tool.name === "ls"),
        false,
      );
      assert.equal(
        only.callable.some((tool) => tool.name === "grep"),
        false,
      );

      const globallyUpdated = await client.patchSettings({
        tools: { router: { grep: true } },
      });
      assert.deepEqual(globallyUpdated.tools, {
        router: { ls: false, grep: true },
        worker: { bash: false, powershell: true },
      });
      const stillOnly = await handle.root.agent(BACKGROUND_CONTEXT);
      assert.ok(stillOnly.callable.some((tool) => tool.name === "grep"));

      const cleared = await client.updateProject(projectId, { tools: null });
      assert.equal(cleared.project.tools, undefined);
      const inherited = await handle.root.agent(BACKGROUND_CONTEXT);
      const inheritedNames = inherited.tools.map((tool) => tool.name);
      assert.ok(inheritedNames.includes("read"));
      assert.ok(inheritedNames.includes("grep"));
      assert.equal(inheritedNames.includes("ls"), false);

      const persistedTools = {
        router: { read: false },
        worker: { powershell: true, grep: true },
      };
      await client.updateProject(projectId, { tools: persistedTools });
      const exported = await client.exportConfig();
      assert.deepEqual(exported.settings.tools, globallyUpdated.tools);
    } finally {
      await foreground.close();
    }

    foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });
    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const reopenedProject = (await client.listProjects()).projects.find(
        (project) => project.title === "Tool policy",
      );
      assert.deepEqual(reopenedProject?.tools, {
        router: { read: false },
        worker: { powershell: true, grep: true },
      });
      assert.deepEqual((await client.getSettings()).tools, {
        router: { ls: false, grep: true },
        worker: { bash: false, powershell: true },
      });
      assert.ok(reopenedProject);
      const handle = await foreground.engine.openProject(reopenedProject.id);
      const reopened = await handle.root.agent(BACKGROUND_CONTEXT);
      const reopenedNames = reopened.tools.map((tool) => tool.name);
      assert.equal(reopenedNames.includes("read"), false);
      assert.equal(reopenedNames.includes("ls"), false);
      assert.ok(reopenedNames.includes("grep"));
    } finally {
      await foreground.close();
    }
  });
});

test("global MCP config changes propagate live to multiple open projects and support reconnect", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws1 = join(dir, "ws1");
    const ws2 = join(dir, "ws2");
    await mkdir(ws1, { recursive: true });
    await mkdir(ws2, { recursive: true });

    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    const alphaServer = new FakeMcpServer([mcpTool("ping", "Ping tool")]);
    const flakyServer = new FakeMcpServer([mcpTool("lookup", "Lookup tool")]);
    flakyServer.failInitialize = true;

    const observedToolsByProject: string[][] = [];
    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      const toolNames = getCurrentTools(context.messages).map((t) => t.name);
      observedToolsByProject.push(toolNames);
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
    faux.setResponses(Array.from({ length: 20 }, () => brain));

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
      createMcpTransport: ({ entry }: TransportSpec) => {
        if (entry.name === "alpha") return alphaServer.createTransport();
        if (entry.name === "flaky") return flakyServer.createTransport();
        throw new Error(`No fake server for ${entry.name}`);
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const p1 = (await client.createProject({ workspaces: [ws1], title: "P1" })).project.id;
      const p2 = (await client.createProject({ workspaces: [ws2], title: "P2" })).project.id;

      const sendAndWait = async (projectId: string, text: string) => {
        const handle = await foreground.engine.openProject(projectId);
        await client.sendRouterMessage(projectId, { text });
        await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      };

      await sendAndWait(p1, "warmup-1");
      await sendAndWait(p2, "warmup-2");
      assert.equal(observedToolsByProject[0]?.includes("mcp__alpha__ping"), false);
      assert.equal(observedToolsByProject[1]?.includes("mcp__alpha__ping"), false);

      for (const [path, body] of [
        ["/mcp", { servers: { bad: {} } }],
        ["/mcp", { servers: { bad: { enabled: false } } }],
        ["/mcp/servers/bad", { config: {} }],
        ["/mcp/servers/bad", { config: { enabled: false } }],
      ] as const) {
        const res = await fetch(`${foreground.url}/api${path}`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 400, `expected 400 for PUT ${path}`);
      }

      await assert.rejects(
        client.putMcpConfig({
          servers: {
            "foo-bar": { command: "one" },
            foo_bar: { command: "two" },
          },
        }),
        (err: unknown) => err instanceof EeveeApiError && err.status === 400,
      );
      assert.deepEqual((await client.getMcpState()).servers, {});

      const addedAlpha = await client.upsertMcpServer("alpha", {
        config: { command: "alpha-cmd", exposure: "direct" },
      });
      parseWithSchema(McpStateResponseSchema, addedAlpha);
      assert.equal(addedAlpha.status[0]?.status, "connected");
      assert.equal(addedAlpha.status[0]?.toolCount, 1);

      await sendAndWait(p1, "call-alpha-p1");
      await sendAndWait(p2, "call-alpha-p2");
      assert.equal(alphaServer.calls.length, 2);

      await client.upsertMcpServer("flaky", {
        config: { command: "flaky-cmd", exposure: "direct" },
      });
      assert.equal(
        (await client.getMcpState()).status.find((s) => s.name === "flaky")?.status,
        "failed",
      );

      await assert.rejects(
        client.reconnectMcp({ server: "unknown-srv" }),
        (err: unknown) => err instanceof EeveeApiError && err.status === 404,
      );

      flakyServer.failInitialize = false;
      const reconnected = await client.reconnectMcp({ server: "flaky" });
      parseWithSchema(ReconnectMcpResponseSchema, reconnected);
      assert.equal(reconnected.status.find((s) => s.name === "flaky")?.status, "connected");

      await client.deleteMcpServer("alpha");
      await sendAndWait(p1, "after-delete");
      assert.equal(observedToolsByProject.at(-1)?.includes("mcp__alpha__ping"), false);
    } finally {
      await foreground.close();
    }
  });
});

test("project deletion closes open handle, removes its storage directory, and leaves workspace files untouched", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "workspace");
    await mkdir(ws, { recursive: true });
    const keepFile = join(ws, "important.txt");
    await writeFile(keepFile, "user code stays untouched", "utf8");

    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([() => fauxAssistantMessage("saved")]);

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const projectId = (await client.createProject({ workspaces: [ws], title: "Temp" })).project
        .id;
      const handle = await foreground.engine.openProject(projectId);
      await client.sendRouterMessage(projectId, { text: "hi" });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);

      const storageId = foreground.engine.store.getProjectStorageId(projectId);
      assert.ok(storageId);
      const projectDataDir = join(home, "projects", storageId);
      assert.equal(existsSync(projectDataDir), true);

      const deleted = await client.deleteProject(projectId);
      parseWithSchema(DeleteProjectResponseSchema, deleted);
      assert.equal(deleted.ok, true);
      assert.equal(deleted.id, projectId);
      assert.equal(foreground.engine.isProjectOpen(projectId), false);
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
    } finally {
      await foreground.close();
    }
  });
});

test("config export omits auth.json secrets, rejects invalid imports upfront, and round-trips into a fresh EEVEE_HOME", async () => {
  await withTempDir(async (dir) => {
    const homeA = join(dir, "home-a");
    const homeB = join(dir, "home-b");
    await mkdir(homeA, { recursive: true });
    await mkdir(homeB, { recursive: true });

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
    const mcpFactory = ({ entry }: TransportSpec) => {
      if (entry.name === "tools") return server.createTransport();
      throw new Error(`Unexpected server ${entry.name}`);
    };

    const engineA = await startForegroundEngine({
      dataDir: homeA,
      port: 0,
      createMcpTransport: mcpFactory,
    });

    let exportedBundle: unknown;
    try {
      const clientA = new EeveeClient({ baseUrl: engineA.url });
      await clientA.putSettings({
        backgroundAfterMs: 12_000,
        routerContextTokens: 90_000,
        models: { router: { provider: "custom", modelId: "custom-1" } },
        tools: {
          router: { ls: false, grep: true },
          worker: { bash: false, powershell: true },
        },
      });
      await clientA.putModelProfiles({
        profiles: [
          {
            id: "coder",
            model: { provider: "custom", modelId: "custom-1", thinkingLevel: "medium" },
            description: "Primary coder",
          },
        ],
        notes: "Use coder profile.",
      });
      await clientA.putMcpConfig({
        servers: {
          tools: { command: "tools-mcp", exposure: "direct" },
        },
      });

      const bundle = await clientA.exportConfig();
      parseWithSchema(ConfigBundleSchema, bundle);
      assert.equal(JSON.stringify(bundle).includes("SUPER_SECRET_DO_NOT_EXPORT"), false);
      exportedBundle = bundle;
    } finally {
      await engineA.close();
    }

    const engineB = await startForegroundEngine({
      dataDir: homeB,
      port: 0,
      createMcpTransport: mcpFactory,
    });
    try {
      const clientB = new EeveeClient({ baseUrl: engineB.url });

      await assert.rejects(
        clientB.importConfig({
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
      assert.deepEqual(await clientB.getSettings(), {});

      const parsedBundle = parseWithSchema(ConfigBundleSchema, exportedBundle);
      const imported = await clientB.importConfig(parsedBundle);
      assert.deepEqual(imported, parsedBundle);
      assert.deepEqual(await clientB.exportConfig(), parsedBundle);
      assert.ok(
        engineB.engine.modelRuntime.resolveModel({ provider: "custom", modelId: "custom-1" }),
      );
      assert.equal(
        (await clientB.getMcpState()).status.find((s) => s.name === "tools")?.status,
        "connected",
      );
      if (process.platform !== "win32") {
        assert.equal((await stat(join(homeB, "models.json"))).mode & 0o777, 0o600);
      }
    } finally {
      await engineB.close();
    }
  });
});

test("EngineStore.transaction commits nested savepoints and rolls back cleanly on error", async () => {
  await withTempDir(async (dir) => {
    const store = EngineStore.open(join(dir, "engine.db"));
    const kvSchema = obj({ v: int() });
    try {
      store.setKv("k1", { v: 1 });
      assert.deepEqual(store.getKvParsed("k1", kvSchema), { v: 1 });

      assert.throws(() => {
        store.transaction(() => {
          store.setKv("k1", { v: 2 });
          store.setKv("k2", { v: 2 });
          // Populate cache inside uncommitted tx to confirm rollback invalidates caches.
          assert.deepEqual(store.getKvParsed("k1", kvSchema), { v: 2 });
          assert.deepEqual(store.getKvParsed("k2", kvSchema), { v: 2 });
          throw new Error("boom inside tx");
        });
      }, /boom inside tx/);

      assert.deepEqual(store.getKvParsed("k1", kvSchema), { v: 1 });
      assert.equal(store.hasKv("k2"), false);
      assert.equal(store.getKvParsed("k2", kvSchema), undefined);

      store.transaction(() => {
        store.setKv("k1", { v: 3 });
        assert.deepEqual(store.getKvParsed("k1", kvSchema), { v: 3 });
        assert.throws(() => {
          store.transaction(() => {
            store.setKv("k1", { v: 4 });
            assert.deepEqual(store.getKvParsed("k1", kvSchema), { v: 4 });
            throw new Error("inner fail");
          });
        }, /inner fail/);
        store.setKv("k2", { v: 3 });
      });

      assert.deepEqual(store.getKvParsed("k1", kvSchema), { v: 3 });
      assert.deepEqual(store.getKvParsed("k2", kvSchema), { v: 3 });
    } finally {
      store.close();
    }
  });
});

test("EngineStore.subscribe reports each changed scope once, after the outermost transaction ends", async () => {
  await withTempDir(async (dir) => {
    const store = EngineStore.open(join(dir, "engine.db"));
    const changes: unknown[] = [];
    const unsubscribe = store.subscribe((change) => changes.push(change));
    try {
      const project = store.createProject({ workspaces: [dir] });
      assert.deepEqual(changes, [{ scope: "project", projectId: project.id }]);

      changes.length = 0;
      store.transaction(() => {
        store.setKv("k1", { v: 1 });
        store.setKv("k2", { v: 2 });
        store.updateProject(project.id, { title: "Renamed" });
        assert.deepEqual(changes, []);
      });
      assert.deepEqual(changes, [{ scope: "global" }, { scope: "project", projectId: project.id }]);

      changes.length = 0;
      unsubscribe();
      store.setKv("k1", { v: 3 });
      assert.deepEqual(changes, []);
    } finally {
      store.close();
    }
  });
});

test("project usage sums conversation pi.usage and Dreamer usage from current and pre-upgrade memory docs", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });

    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    faux.setResponses([() => fauxAssistantMessage("hello with recorded usage tokens")]);

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const projectId = (await client.createProject({ workspaces: [ws], title: "Usage" })).project
        .id;
      const handle = await foreground.engine.openProject(projectId);
      await client.sendRouterMessage(projectId, { text: "count usage" });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);

      await handle.harness.commit(async (tx) => {
        const meta = await tx.doc(MemoryMetaDoc, handle.root.id);
        meta.usage["dreamer-provider/dreamer-mini"] = {
          input: 500,
          output: 80,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 580,
          cost: { input: 0.05, output: 0.04, cacheRead: 0, cacheWrite: 0, total: 0.09 },
        };
      }, BACKGROUND_CONTEXT);
      const preUpgradeMemoryMeta = defineDoc<{
        buckets: string[];
        usage: MemoryMetaState["usage"];
      }>({
        kind: "eevee.memory-meta",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
        initial: () => ({ buckets: [], usage: {} }),
        checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
      });
      await handle.harness.commit(async (tx) => {
        const meta = await tx.doc(preUpgradeMemoryMeta, handle.root.id);
        meta.usage["dreamer-provider/dreamer-mini"] = {
          input: 400,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 420,
          cost: { input: 0.125, output: 0.125, cacheRead: 0, cacheWrite: 0, total: 0.25 },
        };
      }, BACKGROUND_CONTEXT);

      const usageRes = await client.getProjectUsage(projectId);
      parseWithSchema(ProjectUsageResponseSchema, usageRes);
      assert.equal(usageRes.projectId, projectId);
      const routerKey = `${faux.provider.id}/${MODEL_ID}`;
      assert.ok((usageRes.usage.models[routerKey]?.totalTokens ?? 0) > 0);
      const dreamerModel = usageRes.usage.models["dreamer-provider/dreamer-mini"];
      assert.equal(dreamerModel?.totalTokens, 1000);
      assert.ok(Math.abs((dreamerModel?.cost.total ?? 0) - 0.34) < 1e-9);
      assert.equal(usageRes.byRole?.dreamer.totalTokens, 1000);
      assert.ok(Math.abs((usageRes.byRole?.dreamer.cost ?? 0) - 0.34) < 1e-9);
      assert.equal(
        usageRes.byRole?.router.totalTokens,
        usageRes.usage.models[routerKey]?.totalTokens,
      );
      assert.deepEqual(usageRes.byRole?.worker, { totalTokens: 0, cost: 0 });
      const daily = await client.getProjectDailyUsage(projectId);
      assert.equal(daily.projectId, projectId);
      assert.deepEqual(daily.daily, usageRes.daily);
      assert.equal(daily.daily[0]?.totalTokens, usageRes.byRole?.router.totalTokens);
      assert.deepEqual(await client.getProjectTicketUsage(projectId), { projectId, tickets: {} });
    } finally {
      await foreground.close();
    }
  });
});

test("updateProject workspaces reconfigures an already-open project cwd and AGENTS.md discovery", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws1 = join(dir, "ws1");
    const ws2 = join(dir, "ws2");
    await mkdir(ws1, { recursive: true });
    await mkdir(ws2, { recursive: true });
    await writeFile(join(ws1, "AGENTS.md"), "WS1_ONLY_CONTEXT_MARKER\n", "utf8");
    await writeFile(join(ws2, "AGENTS.md"), "WS2_LIVE_CONTEXT_MARKER\n", "utf8");

    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    const seenPrompts: string[] = [];
    const brain: FauxResponseFactory = (context) => {
      seenPrompts.push(getCurrentSystemPrompt(context.messages));
      return fauxAssistantMessage("ack");
    };
    faux.setResponses([brain, brain]);

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const projectId = (await client.createProject({ workspaces: [ws1], title: "LiveWS" })).project
        .id;
      const handle = await foreground.engine.openProject(projectId);

      await client.sendRouterMessage(projectId, { text: "turn 1" });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);

      assert.equal((await handle.root.agent(BACKGROUND_CONTEXT)).cwd, ws1);
      assert.ok(seenPrompts[0]?.includes("WS1_ONLY_CONTEXT_MARKER"));
      assert.equal(seenPrompts[0]?.includes("WS2_LIVE_CONTEXT_MARKER"), false);

      await client.updateProject(projectId, { workspaces: [ws2] });
      assert.equal(foreground.engine.isProjectOpen(projectId), true);
      assert.equal((await handle.root.agent(BACKGROUND_CONTEXT)).cwd, ws2);

      await client.sendRouterMessage(projectId, { text: "turn 2" });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);

      assert.ok(seenPrompts[1]?.includes("WS2_LIVE_CONTEXT_MARKER"));
      assert.equal(seenPrompts[1]?.includes("WS1_ONLY_CONTEXT_MARKER"), false);
    } finally {
      await foreground.close();
    }
  });
});

test("EngineStore uses v2 layout, evolves optional project fields without DDL migrations, and isolates corrupt project docs", async () => {
  await withTempDir(async (dir) => {
    const freshDb = join(dir, "fresh.sqlite");
    const store1 = EngineStore.open(freshDb);
    const created = store1.createProject({
      workspaces: [dir],
      title: "Fresh",
      env: { API_MODE: "local" },
      instructions: "Follow rules",
    });
    store1.close();

    const inspectDb = (dbPath: string) => {
      const db = new DatabaseSync(dbPath);
      try {
        const userVersion = (
          db.prepare("PRAGMA user_version").get() as { readonly user_version: number } | undefined
        )?.user_version;
        const columns = (
          db.prepare("PRAGMA table_info(projects)").all() as { readonly name: string }[]
        ).map((col) => col.name);
        return { userVersion, columns };
      } finally {
        db.close();
      }
    };

    assert.deepEqual(inspectDb(freshDb), {
      userVersion: 2,
      columns: ["id", "doc_json", "created_at", "updated_at", "storage_id", "deleting_at"],
    });

    const store1Reopened = EngineStore.open(freshDb);
    assert.equal(store1Reopened.getProject(created.id)?.title, "Fresh");
    assert.deepEqual(store1Reopened.getProject(created.id)?.env, { API_MODE: "local" });
    assert.equal(store1Reopened.getProject(created.id)?.instructions, "Follow rules");
    store1Reopened.close();
    assert.equal(inspectDb(freshDb).userVersion, 2);

    const minimalDocDb = join(dir, "minimal-doc.sqlite");
    const rawMinimal = EngineStore.open(minimalDocDb);
    rawMinimal.close();
    const rawDb = new DatabaseSync(minimalDocDb);
    try {
      rawDb
        .prepare(
          "INSERT INTO projects (id, storage_id, doc_json, created_at, updated_at) VALUES (?, ?, ?, 1, 1)",
        )
        .run("minimal-1", "minimal-1", JSON.stringify({ title: "Minimal One", workspaces: [dir] }));
    } finally {
      rawDb.close();
    }

    const reopenedMinimal = EngineStore.open(minimalDocDb);
    try {
      const loaded = reopenedMinimal.getProject("minimal-1");
      assert.equal(loaded?.title, "Minimal One");
      assert.equal(loaded?.env, undefined);
      assert.equal(loaded?.instructions, undefined);
      assert.equal(reopenedMinimal.setProjectSkillsPolicy("minimal-1", { foo: "disabled" }), true);
      assert.deepEqual(reopenedMinimal.getProjectSkillsPolicy("minimal-1"), { foo: "disabled" });
      assert.equal(
        reopenedMinimal.setProjectMcpServers("minimal-1", { srv: { command: "cmd" } }),
        true,
      );
      assert.deepEqual(reopenedMinimal.getProjectMcpServers("minimal-1"), {
        srv: { command: "cmd" },
      });
      const updated = reopenedMinimal.updateProject("minimal-1", {
        env: { NODE_ENV: "test" },
        instructions: "Keep it simple",
      });
      assert.deepEqual(updated?.env, { NODE_ENV: "test" });
      assert.equal(updated?.instructions, "Keep it simple");
      assert.deepEqual(reopenedMinimal.getProjectSkillsPolicy("minimal-1"), { foo: "disabled" });
      assert.deepEqual(reopenedMinimal.getProjectMcpServers("minimal-1"), {
        srv: { command: "cmd" },
      });
    } finally {
      reopenedMinimal.close();
    }

    const corruptDb = join(dir, "corrupt.sqlite");
    const setupCorrupt = EngineStore.open(corruptDb);
    const brokenProj = setupCorrupt.createProject({ workspaces: [dir], title: "Broken" });
    setupCorrupt.setKv(KV_SETTINGS, { backgroundAfterMs: "not-a-number" });
    setupCorrupt.setKv(KV_SKILLS_POLICY, { broken: "invalid-mode" });
    setupCorrupt.close();

    const rawCorrupt = new DatabaseSync(corruptDb);
    try {
      rawCorrupt
        .prepare("UPDATE projects SET doc_json = ? WHERE id = ?")
        .run("{not-valid-json", brokenProj.id);
    } finally {
      rawCorrupt.close();
    }

    const readCorrupt = EngineStore.open(corruptDb);
    try {
      assert.equal(readCorrupt.getProject(brokenProj.id), undefined);
      assert.throws(() => readEngineSettings(readCorrupt), /Invalid stored kv "settings"/);
      assert.throws(() => readGlobalSkillsPolicy(readCorrupt), /Invalid stored kv "skills_policy"/);
    } finally {
      readCorrupt.close();
    }
  });
});

test("PATCH /projects/:id supports atomic merge mode alongside default wholesale replacement", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });

    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const created = await client.createProject({
        workspaces: [ws],
        title: "MergeMode",
        tools: {
          router: { ls: false, read: true },
          worker: { bash: false },
        },
      });
      const projectId = created.project.id;

      const merged = await client.updateProject(projectId, {
        merge: true,
        tools: {
          router: { grep: true },
        },
      });
      assert.deepEqual(merged.project.tools, {
        router: { ls: false, read: true, grep: true },
        worker: { bash: false },
      });

      const replaced = await client.updateProject(projectId, {
        tools: { worker: { powershell: true } },
      });
      assert.deepEqual(replaced.project.tools, {
        worker: { powershell: true },
      });

      const cleared = await client.updateProject(projectId, {
        merge: true,
        tools: null,
      });
      assert.equal(cleared.project.tools, undefined);
    } finally {
      await foreground.close();
    }
  });
});

test("GET /projects/summary/stream multiplexes snapshots, creations, live updates, deletions, and shutdown", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws1 = join(dir, "ws1");
    const ws2 = join(dir, "ws2");
    await mkdir(ws1, { recursive: true });
    await mkdir(ws2, { recursive: true });

    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses(Array.from({ length: 20 }, () => () => fauxAssistantMessage("ack")));

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const p1 = (await client.createProject({ workspaces: [ws1], title: "SummaryOne" })).project
        .id;

      const streamAbort = new AbortController();
      const events: ProjectSummariesStreamEvent[] = [];
      const streamLoop = (async () => {
        for await (const evt of client.streamProjectSummaries({ signal: streamAbort.signal })) {
          events.push(evt);
        }
      })();

      await waitFor(() => events.length >= 1, "initial summaries snapshot");
      assert.equal(events[0]?.type, "snapshot");
      if (events[0]?.type === "snapshot") {
        assert.ok(Object.hasOwn(events[0].summaries, p1));
        assert.equal(events[0].summaries[p1]?.runningTicketCount, 0);
      }

      const p2 = (await client.createProject({ workspaces: [ws2], title: "SummaryTwo" })).project
        .id;
      await waitFor(
        () => events.some((evt) => evt.type === "summary" && evt.projectId === p2),
        "summary event for newly created project p2",
      );

      const { ticket } = await client.createTicket(p1, { title: "Job" });
      await client.sendTicket(p1, ticket.id, { content: "Do job" });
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
        "Ticket reached review before subscribing to the second snapshot",
      );

      const secondAbort = new AbortController();
      const secondEvents: ProjectSummariesStreamEvent[] = [];
      const secondLoop = (async () => {
        for await (const evt of client.streamProjectSummaries({ signal: secondAbort.signal })) {
          secondEvents.push(evt);
          if (evt.type === "snapshot") secondAbort.abort();
        }
      })();
      await secondLoop;
      assert.equal(foreground.engine.isProjectOpen(p1), true);
      assert.equal(secondEvents[0]?.type, "snapshot");
      if (secondEvents[0]?.type === "snapshot") {
        assert.equal(secondEvents[0].summaries[p1]?.runningTicketCount, 0);
      }

      await client.deleteProject(p2);
      await waitFor(
        () => events.some((evt) => evt.type === "removed" && evt.projectId === p2),
        "removed event for deleted project p2",
      );

      await foreground.close();
      await streamLoop;
      const lastEvt = events.at(-1);
      assert.equal(lastEvt?.type, "end");
      if (lastEvt?.type === "end") {
        assert.equal(lastEvt.reason, "closed");
      }
      streamAbort.abort();
    } finally {
      await foreground.close();
    }
  });
});

test("EngineStore caches isolate callers, invalidate on writes/rollbacks, expose lightweight queries, and validate domains", async () => {
  await withTempDir(async (dir) => {
    const store = EngineStore.open(join(dir, "engine.db"));
    try {
      assert.throws(() => store.createProject({ workspaces: [] }), StoreValidationError);
      assert.throws(() => store.createProject({ workspaces: ["  "] }), StoreValidationError);

      const p1 = store.createProject({
        workspaces: [dir],
        title: "Alpha",
        tools: { router: { ls: false } },
      });
      assert.throws(() => store.updateProject(p1.id, { title: "   " }), StoreValidationError);

      const fetched = store.getProject(p1.id);
      assert.ok(fetched !== undefined);
      fetched.workspaces.push("mutated-path");
      if (fetched.tools?.router !== undefined) fetched.tools.router.ls = true;
      const refetched = store.getProject(p1.id);
      assert.equal(refetched?.workspaces.length, 1);
      assert.equal(refetched?.tools?.router?.ls, false);

      const listed = store.listProjects();
      assert.equal(listed.length, 1);
      listed[0]?.workspaces.push("mutated-list");
      assert.equal(store.listProjects()[0]?.workspaces.length, 1);

      assert.throws(() => {
        store.transaction(() => {
          store.updateProject(p1.id, { title: "RolledBackTitle" });
          assert.equal(store.getProject(p1.id)?.title, "RolledBackTitle");
          throw new Error("abort project update");
        });
      }, /abort project update/);
      assert.equal(store.getProject(p1.id)?.title, "Alpha");
      assert.equal(store.listProjects()[0]?.title, "Alpha");

      const p2 = store.createProject({ workspaces: [dir], title: "Beta" });
      assert.deepEqual(store.listProjectIds(), [p1.id, p2.id]);

      const mcpInput = { srv: { command: "srv-cmd", args: ["--flag"] } };
      assert.equal(store.setProjectMcpServers(p2.id, mcpInput), true);
      mcpInput.srv.args.push("--mutated-caller-input");

      const entries = store.listProjectMcpEntries();
      assert.deepEqual(entries, [
        { id: p1.id, servers: undefined },
        { id: p2.id, servers: { srv: { command: "srv-cmd", args: ["--flag"] } } },
      ]);
      const entrySrv = entries[1]?.servers?.srv;
      if (entrySrv !== undefined && "args" in entrySrv && entrySrv.args !== undefined) {
        entrySrv.args.push("--mutated-entry");
      }
      const p2Servers = store.getProjectMcpServers(p2.id);
      assert.deepEqual(p2Servers, { srv: { command: "srv-cmd", args: ["--flag"] } });
      if (p2Servers?.srv !== undefined && "args" in p2Servers.srv && p2Servers.srv.args) {
        p2Servers.srv.args.push("--mutated-getter");
      }
      assert.deepEqual(store.getProjectMcpServers(p2.id), {
        srv: { command: "srv-cmd", args: ["--flag"] },
      });

      const policyInput: Record<string, "user" | "disabled"> = { mySkill: "disabled" };
      assert.equal(store.setProjectSkillsPolicy(p1.id, policyInput), true);
      policyInput.mySkill = "user";
      const fetchedPolicy = store.getProjectSkillsPolicy(p1.id);
      assert.deepEqual(fetchedPolicy, { mySkill: "disabled" });
      if (fetchedPolicy !== undefined) {
        fetchedPolicy.mySkill = "user";
      }
      assert.deepEqual(store.getProjectSkillsPolicy(p1.id), { mySkill: "disabled" });
      assert.equal(store.setProjectSkillsPolicy(p1.id, {}), true);
      assert.deepEqual(store.getProjectSkillsPolicy(p1.id), {});
      assert.equal(store.setProjectSkillsPolicy(p1.id, null), true);
      assert.equal(store.getProjectSkillsPolicy(p1.id), undefined);
      assert.equal(store.setProjectSkillsPolicy(p1.id, { mySkill: "disabled" }), true);

      const listedBefore = store.listProjects();
      const beforeUpdatedAt = listedBefore[0]?.updatedAt ?? 0;
      assert.equal(store.setProjectSkillsPolicy(p1.id, { mySkill: "user" }), true);
      assert.ok((store.getProject(p1.id)?.updatedAt ?? 0) >= beforeUpdatedAt);
      assert.deepEqual(store.listProjectIds(), [p1.id, p2.id]);
      assert.deepEqual(
        store.listProjects().map((item) => item.id),
        [p1.id, p2.id],
      );

      assert.throws(() => {
        store.transaction(() => {
          store.setProjectSkillsPolicy(p1.id, { mySkill: "disabled" });
          store.setProjectMcpServers(p2.id, null);
          const p3 = store.createProject({ workspaces: [dir], title: "Gamma" });
          assert.deepEqual(store.getProjectSkillsPolicy(p1.id), { mySkill: "disabled" });
          assert.equal(store.getProjectMcpServers(p2.id), undefined);
          assert.equal(store.getProject(p3.id)?.title, "Gamma");
          throw new Error("rollback unified row cache");
        });
      }, /rollback unified row cache/);
      assert.deepEqual(store.getProjectSkillsPolicy(p1.id), { mySkill: "user" });
      assert.deepEqual(store.getProjectMcpServers(p2.id), {
        srv: { command: "srv-cmd", args: ["--flag"] },
      });
      assert.deepEqual(store.listProjectIds(), [p1.id, p2.id]);

      assert.equal(store.setProjectMcpServers(p2.id, {}), true);
      assert.equal(store.getProjectMcpServers(p2.id), undefined);

      const deletion = store.markProjectDeleting(p2.id);
      assert.ok(deletion);
      assert.equal(store.finishProjectDeletion(deletion), true);
      assert.equal(store.getProject(p2.id), undefined);
      assert.equal(store.getProjectMcpServers(p2.id), undefined);
      assert.deepEqual(store.listProjectIds(), [p1.id]);
    } finally {
      store.close();
    }
  });
});

test("Engine.recoverProjects opens projects with bounded concurrency and aggregates failures", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });

    const setup = await Engine.open({ dataDir: home });
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      ids.push((await setup.projects.create({ workspaces: [ws], title: `Proj${i}` })).id);
    }
    await setup.close();

    let inFlight = 0;
    let maxInFlight = 0;
    const openedIds: string[] = [];
    const concurrentEngine = await Engine.open({
      dataDir: home,
      openProjectStorage: async (sessionDbPath, project) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        openedIds.push(project.id);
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
      assert.equal(openedIds.length, 6);
      assert.ok(maxInFlight > 1, `expected parallel recovery, saw maxInFlight=${maxInFlight}`);
      assert.ok(maxInFlight <= 4, `expected bounded concurrency <= 4, saw ${maxInFlight}`);
    } finally {
      await concurrentEngine.close();
    }

    const failingEngine = await Engine.open({
      dataDir: home,
      openProjectStorage: async (sessionDbPath, project) => {
        if (project.id === ids[1] || project.id === ids[4]) {
          throw new Error(`boom-${project.id}`);
        }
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

test("GET /projects/summary/stream opens cold projects with bounded concurrency without reopening already open projects", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });

    const setup = await Engine.open({ dataDir: home });
    const ids: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      ids.push((await setup.projects.create({ workspaces: [ws], title: `ColdSummary${i}` })).id);
    }
    await setup.close();

    let inFlight = 0;
    let maxInFlight = 0;
    let openedIds: string[] = [];
    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      recoverProjects: false,
      openProjectStorage: async (sessionDbPath, project) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        openedIds.push(project.id);
        await new Promise((r) => setTimeout(r, 30));
        try {
          return await openNodeSqliteStorage(sessionDbPath);
        } finally {
          inFlight -= 1;
        }
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const cachedId = ids[0] ?? "";
      await client.getProjectState(cachedId);
      assert.equal(foreground.engine.isProjectOpen(cachedId), true);

      inFlight = 0;
      maxInFlight = 0;
      openedIds = [];

      const abort = new AbortController();
      const events: ProjectSummariesStreamEvent[] = [];
      for await (const evt of client.streamProjectSummaries({ signal: abort.signal })) {
        events.push(evt);
        if (evt.type === "snapshot") abort.abort();
      }

      assert.equal(events[0]?.type, "snapshot");
      if (events[0]?.type === "snapshot") {
        assert.deepEqual(Object.keys(events[0].summaries), ids);
      }
      assert.equal(foreground.engine.isProjectOpen(cachedId), true);
      assert.equal(openedIds.includes(cachedId), false);
      assert.equal(openedIds.length, 5);
      assert.ok(
        maxInFlight > 1,
        `expected parallel summary snapshot, saw maxInFlight=${maxInFlight}`,
      );
      assert.ok(maxInFlight <= 4, `expected bounded concurrency <= 4, saw ${maxInFlight}`);
    } finally {
      await foreground.close();
    }
  });
});

test("memory settings defaults, ratio validation, forest inspection, and memory search", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "workspace");
    await mkdir(ws, { recursive: true });

    const faux = fauxProvider({
      models: [{ id: MODEL_ID, contextWindow: 1_000_000 }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      () => fauxAssistantMessage("## Decision\n\n- We use SQLite WAL mode for durability."),
      () => fauxAssistantMessage("Summary line for memory node."),
      () => fauxAssistantMessage("Summary line for memory node."),
      () => fauxAssistantMessage("Summary line for memory node."),
    ]);

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const projectId = (await client.createProject({ workspaces: [ws], title: "Forest" })).project
        .id;
      const defaultForest = await client.getProjectMemoryForest(projectId);
      assert.equal(defaultForest.budget.targetTokens, 400_000);
      assert.equal(defaultForest.budget.effectiveTokens, 400_000);
      assert.equal(defaultForest.budget.memoryViewRatio, 0.1);
      assert.equal(defaultForest.budget.viewMaxTokens, 40_000);
      assert.equal(defaultForest.budget.headroomTokens, 360_000);

      const updated = await client.patchSettings({
        routerContextTokens: 360_000,
        routerMemoryViewRatio: 0.15,
        workerContextTokens: 320_000,
        workerKeepRecentRatio: 0.1,
      });
      assert.equal(updated.routerContextTokens, 360_000);
      assert.equal(updated.routerMemoryViewRatio, 0.15);
      assert.equal(updated.workerContextTokens, 320_000);
      assert.equal(updated.workerKeepRecentRatio, 0.1);

      const handle = await foreground.engine.openProject(projectId);
      await client.sendRouterMessage(projectId, {
        text: "Why did we pick SQLite WAL mode?",
      });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);

      const forest = await client.getProjectMemoryForest(projectId);
      assert.equal(forest.projectId, projectId);
      assert.equal(forest.leafCount, 2);
      assert.equal(forest.budget.targetTokens, 360_000);
      assert.equal(forest.budget.effectiveTokens, 360_000);
      assert.equal(forest.budget.contextWindow, 1_000_000);
      assert.equal(forest.budget.viewMaxTokens, 54_000);
      assert.equal(forest.budget.headroomTokens, 306_000);
      assert.deepEqual(
        forest.roots.map((n) => n.label),
        ["0+2"],
      );
      assert.equal(forest.viewTokens, undefined);
      assert.deepEqual(
        forest.recent.map((n) => n.label),
        ["0+1", "1+1"],
      );
      assert.equal(forest.recentOmitted, undefined);
      for (const node of [...forest.roots, ...forest.recent]) {
        assert.doesNotMatch(node.text, /zoom it/, "UI text never carries the model-facing hint");
      }
      assert.ok(forest.recent[0]?.text.includes("SQLite WAL"));
      assert.equal(
        forest.recent[1]?.text,
        "## Decision\n\n- We use SQLite WAL mode for durability.",
        "a message kept word for word shows its own lines",
      );

      const zoomed = await client.getProjectMemorySpan(projectId, "0+2");
      assert.equal(zoomed.span.label, "0+2");
      assert.deepEqual(
        zoomed.children?.map((n) => n.label),
        ["0+1", "1+1"],
      );

      const leaf = await client.getProjectMemorySpan(projectId, "0+1");
      assert.equal(leaf.span.leafKind, "user");
      assert.ok(leaf.span.fullText?.includes("SQLite WAL"));
      assert.equal(leaf.children, undefined);

      await assert.rejects(
        () => client.getProjectMemorySpan(projectId, "bad"),
        (err: unknown) => err instanceof EeveeApiError && err.status === 400,
      );

      const search = await client.searchProjectMemory(projectId, "SQLite WAL");
      assert.equal(search.projectId, projectId);
      assert.ok(search.hits.length >= 1);
      assert.ok(search.hits.some((hit) => hit.snippet.includes("SQLite WAL")));
      const userHits = await client.searchProjectMemory(projectId, "sqlite", { kind: "user" });
      assert.deepEqual(
        userHits.hits.map((hit) => [hit.id, hit.kind]),
        [[0, "user"]],
      );
      const userAt = userHits.hits[0]?.at ?? 0;
      assert.equal(
        (await client.searchProjectMemory(projectId, "sqlite", { kind: "user", since: userAt + 1 }))
          .hits.length,
        0,
      );
      assert.equal(
        (await client.searchProjectMemory(projectId, "sqlite", { kind: "user", until: userAt }))
          .hits.length,
        1,
      );
      assert.equal(
        (await client.searchProjectMemory(projectId, "sqlite zebra-unmatched")).hits.length,
        0,
      );
      assert.ok(
        (await client.searchProjectMemory(projectId, "sqlite zebra-unmatched", { match: "any" }))
          .hits.length >= 1,
      );
      const paged = await client.searchProjectMemory(projectId, "sqlite", {
        kind: "user",
        before: 1,
        limit: 1,
      });
      assert.deepEqual(
        paged.hits.map((hit) => hit.id),
        [0],
      );
      assert.equal(paged.nextBefore, undefined);

      await handle.harness.commit(async (tx) => {
        const head = await tx.latestEntryId(handle.root.id);
        assert.ok(head);
        await tx.appendEntry(handle.root.id, {
          kind: CompactionEntry.kind,
          head,
          data: { reason: "manual" },
          model: [
            {
              role: "user",
              content: "<memory>\n0+1|Legacy summary\n</memory>",
              timestamp: Date.now(),
            },
          ],
        });
        for (let i = 0; i < 101; i++) {
          await tx.appendEntry(handle.root.id, {
            kind: UserEntry.kind,
            model: [{ role: "user", content: `Later message ${i}`, timestamp: Date.now() }],
          });
        }
      }, BACKGROUND_CONTEXT);
      assert.equal(handle.memory.store.activeView(), undefined);
      const legacyForest = await client.getProjectMemoryForest(projectId);
      assert.deepEqual(
        legacyForest.activeView.map(({ label, text }) => [label, text]),
        [["0+1", "Legacy summary"]],
      );

      await handle.harness.commit(
        (tx) => configure(tx, handle.root.id, { compaction: { keepRecentTokens: 15 } }),
        BACKGROUND_CONTEXT,
      );
      const compaction = await handle.root.compact(undefined, BACKGROUND_CONTEXT);
      await handle.harness.waitForTask(compaction, BACKGROUND_CONTEXT);
      const committedForest = await client.getProjectMemoryForest(projectId);
      const committedView = handle.memory.store.activeView();
      assert.ok(committedView && committedView.spans.length > 1);
      const expectedSpans = committedView.spans.map(({ start, size }) => [start, size]);
      assert.deepEqual(
        committedForest.activeView.map(({ id, n }) => [id, n]),
        expectedSpans,
      );

      await handle.harness.commit(async (tx) => {
        for (let i = 0; i < 101; i++) {
          await tx.appendEntry(handle.root.id, {
            kind: UserEntry.kind,
            model: [{ role: "user", content: `After compaction ${i}`, timestamp: Date.now() }],
          });
        }
      }, BACKGROUND_CONTEXT);
      const continued = await client.getProjectMemoryForest(projectId);
      assert.deepEqual(
        continued.activeView.map(({ id, n }) => [id, n]),
        expectedSpans,
      );
      assert.deepEqual(
        continued.activeView.map((node) => node.text),
        committedForest.activeView.map((node) => node.text),
      );
      assert.equal(continued.viewTokens, committedForest.viewTokens);
      assert.ok((continued.viewTokens ?? 0) > 0);
      const viewEnd = Math.max(...continued.activeView.map(({ id, n }) => id + n));
      assert.equal(continued.recent.length, 100);
      assert.equal(continued.recent.at(-1)?.id, continued.leafCount - 1);
      assert.equal(continued.recentOmitted, continued.leafCount - viewEnd - 100);
      assert.equal(continued.recent[0]?.id, viewEnd + (continued.recentOmitted ?? 0));
      assert.ok(continued.recent.every((node) => node.n === 1));

      const resetRouter = await client.patchSettings({ routerContextTokens: null });
      assert.equal(resetRouter.routerContextTokens, undefined);
      assert.equal(resetRouter.workerContextTokens, 320_000);
      assert.equal((await client.getProjectMemoryForest(projectId)).budget.targetTokens, 400_000);

      const resetWorker = await client.patchSettings({ workerContextTokens: null });
      assert.equal(resetWorker.workerContextTokens, undefined);
      assert.equal(resetWorker.workerKeepRecentRatio, 0.1);
      assert.deepEqual(await client.getSettings(), resetWorker);

      const resetRatios = await client.patchSettings({
        routerMemoryViewRatio: null,
        workerKeepRecentRatio: null,
      });
      assert.equal(resetRatios.routerMemoryViewRatio, undefined);
      assert.equal(resetRatios.workerKeepRecentRatio, undefined);
      assert.equal((await client.getProjectMemoryForest(projectId)).budget.memoryViewRatio, 0.1);
      const keptRatio = await client.patchSettings({ routerMemoryViewRatio: 0.2 });
      assert.equal(keptRatio.routerMemoryViewRatio, 0.2);
      assert.equal(
        (await client.patchSettings({ workerContextTokens: 1000 })).routerMemoryViewRatio,
        0.2,
      );
    } finally {
      await foreground.close();
    }
  });
});

test("project.env reaches project stdio MCP servers and restarts them on project update", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "workspace");
    await mkdir(ws, { recursive: true });

    const seenEnvs: Record<string, string | undefined>[] = [];
    const envServer = new FakeMcpServer([mcpTool("ping", "Ping tool")]);

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      env: { BASE_KEY: "base" },
      createMcpTransport: (spec: TransportSpec) => {
        seenEnvs.push({ ...spec.env });
        return envServer.createTransport();
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      await client.upsertMcpServer("envcheck", {
        config: { command: "envcheck-cmd", exposure: "direct" },
      });
      seenEnvs.length = 0;

      const created = await client.createProject({
        workspaces: [ws],
        title: "EnvProj",
        env: { PROJ_TOKEN: "v1" },
      });
      const projectId = created.project.id;
      await foreground.engine.openProject(projectId);
      await waitFor(() => seenEnvs.some((e) => e.PROJ_TOKEN === "v1"), "initial project.env MCP");
      assert.equal(seenEnvs.at(-1)?.BASE_KEY, "base");

      envServer.initializeDelayMs = 200;
      await client.updateProject(projectId, { env: { PROJ_TOKEN: "v2" } });
      assert.equal(seenEnvs.at(-1)?.PROJ_TOKEN, "v2");
      assert.equal(
        (await client.mcp(projectId).getState()).status.find((s) => s.name === "envcheck")?.status,
        "connected",
      );
    } finally {
      await foreground.close();
    }
  });
});

test("proxy setting reaches the engine process and stdio MCP servers, and is undone on clear and close", async () => {
  await withTempDir(async (dir) => {
    const seenEnvs: Record<string, string | undefined>[] = [];
    const envServer = new FakeMcpServer([mcpTool("ping", "Ping tool")]);
    const proxyUrl = "http://user:secret@127.0.0.1:7890";
    const terminalProxy = process.env.HTTPS_PROXY;

    const foreground = await startForegroundEngine({
      dataDir: join(dir, "home"),
      port: 0,
      env: { BASE_KEY: "base" },
      createMcpTransport: (spec: TransportSpec) => {
        seenEnvs.push({ ...spec.env });
        return envServer.createTransport();
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      await client.upsertMcpServer("envcheck", {
        config: { command: "envcheck-cmd", exposure: "direct" },
      });
      for (const url of ["socks5://127.0.0.1:1080", "127.0.0.1:7890", "http://127.0.0.1:7890/x"]) {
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
      assert.equal(seenEnvs.at(-1)?.BASE_KEY, "base");

      const exported = await client.exportConfig();
      assert.equal(exported.settings.proxy?.url, "[REDACTED]");
      await client.importConfig(exported);
      assert.equal((await client.getSettings()).proxy?.url, proxyUrl);

      await client.patchSettings({ proxy: null });
      assert.equal(process.env.HTTPS_PROXY, terminalProxy);
      assert.equal(seenEnvs.at(-1)?.HTTPS_PROXY, undefined);

      await client.patchSettings({ proxy: { url: proxyUrl } });
      assert.equal(process.env.HTTPS_PROXY, proxyUrl);
    } finally {
      await foreground.close();
    }
    assert.equal(process.env.HTTPS_PROXY, terminalProxy);
  });
});

test("provider auth single-concurrency lock rejects concurrent startLogin, setApiKey, and logout with 409 auth_in_progress", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const credentials = new AuthStorage(join(home, "auth.json"));
    const models = createModels({ credentials });
    models.setProvider(createOAuthTestProvider("lock-a", faux));
    models.setProvider(createOAuthTestProvider("lock-b", faux));

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      credentials,
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const started = await client.startProviderLogin("lock-a", { type: "oauth" });

      let sawPrompt!: () => void;
      const promptReady = new Promise<void>((resolve) => {
        sawPrompt = resolve;
      });
      const streamDone = (async () => {
        for await (const evt of client.streamLoginSession("lock-a", started.sessionId)) {
          if (evt.type === "prompt") sawPrompt();
        }
      })();

      await promptReady;

      const isAuthInProgress = (err: unknown): boolean =>
        err instanceof EeveeApiError && err.status === 409 && err.error.code === "auth_in_progress";

      await assert.rejects(
        client.startProviderLogin("lock-a", { type: "oauth" }),
        isAuthInProgress,
      );
      await assert.rejects(
        client.startProviderLogin("lock-a", { type: "api_key" }),
        isAuthInProgress,
      );
      await assert.rejects(
        client.setProviderApiKey("lock-a", { key: "k-blocked" }),
        isAuthInProgress,
      );
      await assert.rejects(client.logoutProvider("lock-a"), isAuthInProgress);

      assert.deepEqual(await client.setProviderApiKey("lock-b", { key: "k-other" }), { ok: true });

      await client.cancelLoginSession("lock-a", started.sessionId);
      await streamDone;

      assert.deepEqual(await client.setProviderApiKey("lock-a", { key: "k-after" }), { ok: true });
      assert.deepEqual(await client.logoutProvider("lock-a"), { ok: true });
    } finally {
      await foreground.close();
    }
  });
});

test("diagnostics and memory forest report Dreamer activation state and reason across not_open, unconfigured, missing auth, idle, and failing states", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });

    const routerFaux = fauxProvider({ models: [{ id: MODEL_ID }] });
    routerFaux.setResponses([() => fauxAssistantMessage("Acknowledged detailed notes.")]);

    const failingDreamerFaux = fauxProvider({ models: [{ id: "dreamer-fail" }] });
    failingDreamerFaux.setResponses([
      () =>
        fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "dreamer upstream 503",
        }),
    ]);
    const failingDreamerProvider = createProvider({
      id: "dreamer-fail-provider",
      name: "Failing Dreamer Provider",
      baseUrl: "https://dreamer-fail.example.com",
      models: [
        {
          id: "dreamer-fail",
          name: "Dreamer Fail",
          api: "openai-completions",
          provider: "dreamer-fail-provider",
          baseUrl: "https://dreamer-fail.example.com",
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          reasoning: false,
          contextWindow: 32_000,
          maxTokens: 4_096,
        },
      ],
      api: failingDreamerFaux.provider,
      auth: {
        apiKey: {
          name: "Failing Dreamer Key",
          resolve: async () => ({ auth: { apiKey: "dreamer-test-key" }, source: "test" }),
        },
      },
    });

    const credentials = new AuthStorage(join(home, "auth.json"));
    const models = createModels({ credentials });
    models.setProvider(routerFaux.provider);
    models.setProvider(failingDreamerProvider);
    models.setProvider(createOAuthTestProvider("unauthed-dreamer", routerFaux));

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      credentials,
      defaultModelSlots: {
        router: { provider: routerFaux.provider.id, modelId: MODEL_ID },
        worker: { provider: routerFaux.provider.id, modelId: MODEL_ID },
      },
      onPumpError: () => {},
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const projectId = (await client.createProject({ workspaces: [ws], title: "DreamerDiag" }))
        .project.id;

      const diagNotOpen = await client.getDiagnostics();
      const projNotOpen = diagNotOpen.projects.find((p) => p.id === projectId);
      assert.equal(projNotOpen?.state, "not_open");
      assert.equal(projNotOpen?.dreamerRunning, false);
      assert.deepEqual(projNotOpen?.dreamer, {
        active: false,
        running: false,
        state: "not_open",
        reason: "Project is not open",
      });

      const handle = await foreground.engine.openProject(projectId);
      const diagUnconfigured = await client.getDiagnostics();
      const projUnconf = diagUnconfigured.projects.find((p) => p.id === projectId);
      assert.equal(projUnconf?.dreamer?.state, "disabled");
      assert.equal(projUnconf?.dreamer?.active, false);
      assert.equal(projUnconf?.dreamer?.reason, "No dreamer model configured");
      const forestUnconf = await client.getProjectMemoryForest(projectId);
      assert.equal(forestUnconf.dreamer.active, false);
      assert.equal(forestUnconf.dreamer.reason, "No dreamer model configured");

      await client.patchSettings({
        models: { dreamer: { provider: routerFaux.provider.id, modelId: "missing-model" } },
      });
      const diagMissing = await client.getDiagnostics();
      const projMissing = diagMissing.projects.find((p) => p.id === projectId);
      assert.equal(projMissing?.dreamer?.state, "disabled");
      assert.equal(projMissing?.dreamer?.active, false);
      assert.match(projMissing?.dreamer?.reason ?? "", /was not found/);

      await client.patchSettings({
        models: { dreamer: { provider: "unauthed-dreamer", modelId: "oauth-model-1" } },
      });
      const diagNoAuth = await client.getDiagnostics();
      const projNoAuth = diagNoAuth.projects.find((p) => p.id === projectId);
      assert.equal(projNoAuth?.dreamer?.state, "disabled");
      assert.equal(projNoAuth?.dreamer?.active, false);
      assert.match(projNoAuth?.dreamer?.reason ?? "", /not authenticated/);
      const forestNoAuth = await client.getProjectMemoryForest(projectId);
      assert.equal(forestNoAuth.dreamer.active, false);
      assert.match(forestNoAuth.dreamer.reason ?? "", /not authenticated/);

      await client.patchSettings({
        models: { dreamer: { provider: routerFaux.provider.id, modelId: MODEL_ID } },
      });
      const diagIdle = await client.getDiagnostics();
      const projIdle = diagIdle.projects.find((p) => p.id === projectId);
      assert.equal(projIdle?.dreamer?.state, "idle");
      assert.equal(projIdle?.dreamer?.active, true);
      assert.equal(projIdle?.dreamer?.running, false);
      assert.equal(projIdle?.dreamerRunning, false);
      assert.equal(projIdle?.dreamer?.modelKey, `${routerFaux.provider.id}/${MODEL_ID}`);
      const forestIdle = await client.getProjectMemoryForest(projectId);
      assert.equal(forestIdle.dreamer.active, true);
      assert.ok((forestIdle.dreamer.reason ?? "").length > 0);

      await client.patchSettings({
        models: {
          dreamer: { provider: failingDreamerProvider.id, modelId: "dreamer-fail" },
        },
      });
      await client.sendRouterMessage(projectId, {
        text: `Long architectural specification: ${"decision record item ".repeat(300)}`,
      });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      handle.memory.dreamer.wake();
      await waitFor(
        () => handle.memory.dreamer.status().failing,
        "dreamer to record summarization failure",
      );

      const diagFailing = await client.getDiagnostics();
      const projFailing = diagFailing.projects.find((p) => p.id === projectId);
      assert.equal(projFailing?.dreamer?.state, "failing");
      assert.match(projFailing?.dreamer?.lastError ?? "", /dreamer upstream 503/);
      assert.match(projFailing?.dreamer?.reason ?? "", /dreamer upstream 503/);

      const forestFailing = await client.getProjectMemoryForest(projectId);
      assert.equal(forestFailing.dreamer.failing, true);
      assert.match(forestFailing.dreamer.lastError ?? "", /dreamer upstream 503/);
      assert.match(forestFailing.dreamer.reason ?? "", /dreamer upstream 503/);
    } finally {
      await foreground.close();
    }
  });
});
