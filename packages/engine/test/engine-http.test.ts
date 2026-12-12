import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  contentText,
  createModels,
  createProvider,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  type Message,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { bool, obj } from "@earendil-works/pi-schema";
import {
  ApiErrorSchema,
  applyEvent,
  ConversationViewPayloadSchema,
  CreateProjectResponseSchema,
  GetProjectResponseSchema,
  HealthResponseSchema,
  ListProjectsResponseSchema,
  OkResponseSchema,
  type ProjectState,
  ProjectStateSchema,
  parseWithSchema,
  ReadinessReportSchema,
  SystemDiagnosticsResponseSchema,
  stateWithoutRouter,
} from "@eevee/protocol";
import {
  type ConversationStreamEvent,
  EeveeApiError,
  EeveeClient,
  type ProjectEventsStreamEvent,
} from "@eevee/protocol/client";
import { decodeCursor, encodeCursor } from "../src/cursor.ts";
import { RouteTrie, route } from "../src/http-io.ts";
import {
  Engine,
  EngineError,
  EngineStore,
  readEnginePid,
  readEngineState,
  startEngineHttpServer,
  startForegroundEngine,
} from "../src/index.ts";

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
  const dir = await mkdtemp(join(tmpdir(), "eevee-engine-http-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("foreground Engine reserves a home, rejects duplicates, and releases the PID on close", async () => {
  await withTempDir(async (dataDir) => {
    const first = await startForegroundEngine({ dataDir, port: 0 });
    try {
      await assert.rejects(startForegroundEngine({ dataDir, port: 0 }), /already running/);
      assert.equal(await readEnginePid(first.layout.pidFile), process.pid);
      assert.equal(
        await readEngineState(first.layout.stateFile).then((state) => state?.url),
        first.url,
      );
    } finally {
      await first.close();
    }
    assert.equal(await readEnginePid(first.layout.pidFile), undefined);
    const second = await startForegroundEngine({ dataDir, port: 0 });
    await second.close();
  });
});

test("startEngineHttpServer rejects non-127.0.0.1 hosts, serves same-origin requests without authentication, and returns 404 for removed legacy routes", async () => {
  await withTempDir(async (dir) => {
    const engine = await Engine.open({ dataDir: dir });
    try {
      for (const badHost of ["0.0.0.0", "::", "localhost", "192.168.1.10"]) {
        await assert.rejects(
          startEngineHttpServer(engine, { host: badHost, port: 0 }),
          /127\.0\.0\.1/,
        );
      }

      await assert.rejects(
        startForegroundEngine({ dataDir: dir, host: "0.0.0.0", port: 0 }),
        /127\.0\.0\.1/,
      );

      const server = await startEngineHttpServer(engine, {
        port: 0,
        webDistDir: false,
      });
      try {
        const response = await fetch(`${server.url}/api/health`);
        assert.equal(response.status, 200);
        assert.equal(parseWithSchema(HealthResponseSchema, await response.json()).pid, process.pid);

        const foreign = await fetch(`${server.url}/api/projects`, {
          method: "POST",
          headers: { Origin: "https://other.example" },
        });
        assert.equal(foreign.status, 403);

        const removedLegacyRoutes: [string, string][] = [
          ["POST", "/shutdown"],
          ["GET", "/auth/session"],
          ["POST", "/auth/web-ticket"],
          ["GET", "/boards/stream"],
          ["GET", "/projects/demo/board"],
          ["GET", "/projects/demo/board/stream"],
          ["POST", "/projects/demo/conversations/router/messages"],
          ["GET", "/projects/demo/conversations/router/entries"],
          ["POST", "/projects/demo/conversations/router/interrupt"],
          ["GET", "/projects/demo/conversations/router/stream"],
          ["POST", "/projects/demo/questions/q1/answer"],
          ["GET", "/projects/demo/tickets/ticket-a1b2c3/tasks"],
          ["GET", "/projects/demo/tickets/ticket-a1b2c3/tasks/task-1"],
          ["GET", "/projects/demo/tickets/ticket-a1b2c3/tasks/task-1/stream"],
          ["POST", "/projects/demo/tickets/ticket-a1b2c3/tasks/task-1/kill"],
        ];
        for (const [method, path] of removedLegacyRoutes) {
          const res = await fetch(`${server.url}/api${path}`, { method });
          assert.equal(res.status, 404, `expected 404 for removed legacy route ${method} ${path}`);
          const err = parseWithSchema(ApiErrorSchema, await res.json());
          assert.equal(err.code, "not_found");
        }
      } finally {
        await server.close();
      }
    } finally {
      await engine.close();
    }
  });
});

test("GET /api/ready and assertReady enforce workspace, router model/auth, worker model/auth, and recovery gates", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    const notADir = join(dir, "not-a-dir.txt");
    const missingDir = join(dir, "does-not-exist");
    await mkdir(ws, { recursive: true });
    await writeFile(notADir, "file", "utf8");

    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    faux.setResponses(Array.from({ length: 10 }, () => () => fauxAssistantMessage("ok")));
    const models = createModels();
    models.setProvider(faux.provider);
    models.setProvider(
      createProvider({
        id: "unauth-prov",
        name: "Unauthenticated Provider",
        models: [
          {
            id: "unauth-1",
            name: "Unauth 1",
            api: "openai-completions",
            provider: "unauth-prov",
            baseUrl: "https://unauth.example.com",
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            reasoning: false,
            contextWindow: 16_000,
            maxTokens: 2_048,
          },
        ],
        api: faux.provider,
        auth: {
          apiKey: {
            name: "Key",
            resolve: async () => undefined,
          },
        },
      }),
    );

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url });

      // Workspace readiness gates on createProject
      await assert.rejects(
        client.createProject({ workspaces: [missingDir], title: "Missing" }),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 412 && err.error.code === "not_ready",
      );
      await assert.rejects(
        client.createProject({ workspaces: [notADir], title: "File" }),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 412 && err.error.code === "not_ready",
      );

      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        const unreadableDir = join(dir, "unreadable");
        await mkdir(unreadableDir, { recursive: true });
        await chmod(unreadableDir, 0o000);
        try {
          await assert.rejects(
            client.createProject({ workspaces: [unreadableDir], title: "Unreadable" }),
            (err: unknown) =>
              err instanceof EeveeApiError && err.status === 412 && err.error.code === "not_ready",
          );
        } finally {
          await chmod(unreadableDir, 0o755);
        }
      }

      const projectId = (await client.createProject({ workspaces: [ws], title: "Gates" })).project
        .id;

      // Workspace readiness gate on updateProject
      await assert.rejects(
        client.updateProject(projectId, { workspaces: [missingDir] }),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 412 && err.error.code === "not_ready",
      );

      // Unconfigured models: /ready reports router_model and worker_model issues
      const initialReady = await client.ready();
      parseWithSchema(ReadinessReportSchema, initialReady);
      assert.equal(initialReady.ready, false);
      assert.ok(initialReady.issues.some((i) => i.area === "router_model"));
      assert.ok(initialReady.issues.some((i) => i.area === "worker_model"));

      // Router send blocked with 412 not_ready
      await assert.rejects(
        client.sendRouterMessage(projectId, { text: "hello" }),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 412 && err.error.code === "not_ready",
      );

      const { ticket: draft } = await client.createTicket(projectId, {
        title: "Draft without worker",
        body: "v1",
      });
      const edited = await client.updateTicket(projectId, draft.id, { body: "v2" });
      assert.equal(edited.ticket.body, "v2");
      await assert.rejects(
        client.sendTicket(projectId, draft.id, { content: "work" }),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 412 && err.error.code === "not_ready",
      );
      assert.equal((await client.getTicket(projectId, draft.id)).ticket.status, "draft");

      // Configure authenticated router model + unauthenticated worker model
      await client.patchSettings({
        models: {
          router: { provider: faux.provider.id, modelId: MODEL_ID },
          worker: { provider: "unauth-prov", modelId: "unauth-1" },
        },
      });
      const authReady = await client.ready();
      assert.equal(authReady.ready, false);
      assert.ok(authReady.issues.some((i) => i.area === "auth"));

      // Router send now works, draft edit works, ticket start still rejected with 412 not_ready
      assert.deepEqual(await client.sendRouterMessage(projectId, { text: "hello router" }), {
        ok: true,
      });
      const handle = await foreground.engine.openProject(projectId);
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);

      await assert.rejects(
        client.sendTicket(projectId, draft.id, { content: "work" }),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 412 && err.error.code === "not_ready",
      );

      // Configure authenticated worker model too -> ready === true and startTicket succeeds
      await client.patchSettings({
        models: {
          worker: { provider: faux.provider.id, modelId: MODEL_ID },
        },
      });
      const fullReady = await client.ready();
      assert.deepEqual(fullReady, { ready: true, issues: [] });

      const started = await client.sendTicket(projectId, draft.id, { content: "work" });
      assert.equal(started.ticket.status, "running");
    } finally {
      await foreground.close();
    }

    // Verify GET /api/ready reports area: "engine" during pending & failed recovery
    let releaseRecovery!: () => void;
    const recoveryGate = new Promise<void>((resolve) => {
      releaseRecovery = resolve;
    });
    let recoveryStarted!: () => void;
    const recoveryStartedPromise = new Promise<void>((resolve) => {
      recoveryStarted = resolve;
    });

    const pendingServer = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
      openProjectStorage: async (sessionDbPath) => {
        recoveryStarted();
        await recoveryGate;
        return openNodeSqliteStorage(sessionDbPath);
      },
    });
    try {
      await recoveryStartedPromise;
      const client = new EeveeClient({ baseUrl: pendingServer.url });
      const whilePending = await client.ready();
      assert.equal(whilePending.ready, false);
      assert.ok(whilePending.issues.some((i) => i.area === "engine"));

      releaseRecovery();
      await pendingServer.recovery;
      const afterDone = await client.ready();
      assert.deepEqual(afterDone, { ready: true, issues: [] });
    } finally {
      releaseRecovery();
      await pendingServer.close();
    }

    let capturedRecoveryError: unknown;
    const failedServer = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
      openProjectStorage: async () => {
        throw new Error("corrupt storage");
      },
      onRecoveryError: (err) => {
        capturedRecoveryError = err;
      },
    });
    try {
      await failedServer.recovery;
      assert.ok(capturedRecoveryError instanceof AggregateError);
      const client = new EeveeClient({ baseUrl: failedServer.url });
      const afterFail = await client.ready();
      assert.equal(afterFail.ready, false);
      assert.ok(afterFail.issues.some((i) => i.area === "engine" && i.code === "recovery_failed"));
    } finally {
      await failedServer.close();
    }
  });
});

test("HTTP server validates request bodies/queries and maps 404/409 errors to ApiError", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const workspace = join(dir, "ws");
    await mkdir(workspace, { recursive: true });
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses(Array.from({ length: 10 }, () => () => fauxAssistantMessage("done")));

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
      const auth = {};
      const client = new EeveeClient({ baseUrl: foreground.url });

      const badJsonRes = await fetch(`${foreground.url}/api/projects`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: "{bad",
      });
      assert.equal(badJsonRes.status, 400);
      parseWithSchema(ApiErrorSchema, await badJsonRes.json());

      const badSchemaRes = await fetch(`${foreground.url}/api/projects`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ workspaces: [] }),
      });
      assert.equal(badSchemaRes.status, 400);
      parseWithSchema(ApiErrorSchema, await badSchemaRes.json());

      const hugeRes = await fetch(`${foreground.url}/api/projects`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        duplex: "half",
        body: new Blob([
          JSON.stringify({ workspaces: [workspace], memory: "x".repeat(2 * 1024 * 1024 + 64) }),
        ]).stream(),
      });
      assert.equal(hugeRes.status, 413);
      assert.equal(parseWithSchema(ApiErrorSchema, await hugeRes.json()).code, "payload_too_large");

      await assert.rejects(
        client.getProject("missing"),
        (error: unknown) => error instanceof EeveeApiError && error.status === 404,
      );
      const stateStreamMissing = await fetch(`${foreground.url}/api/projects/missing/events`, {
        headers: auth,
      });
      assert.equal(stateStreamMissing.status, 404);
      assert.ok(stateStreamMissing.headers.get("content-type")?.includes("application/json"));
      parseWithSchema(ApiErrorSchema, await stateStreamMissing.json());

      const routerStreamMissing = await fetch(
        `${foreground.url}/api/projects/missing/router/stream`,
        { headers: auth },
      );
      assert.equal(routerStreamMissing.status, 404);
      parseWithSchema(ApiErrorSchema, await routerStreamMissing.json());

      const created = await client.createProject({ workspaces: [workspace], title: "App" });
      parseWithSchema(CreateProjectResponseSchema, created);
      const projectId = created.project.id;

      const badQueryRes = await fetch(
        `${foreground.url}/api/projects/${projectId}/router/stream?from=0`,
        { headers: auth },
      );
      assert.equal(badQueryRes.status, 400);
      parseWithSchema(ApiErrorSchema, await badQueryRes.json());

      const badMinMaxRes = await fetch(
        `${foreground.url}/api/projects/${projectId}/router/stream?min=10&max=5`,
        { headers: auth },
      );
      assert.equal(badMinMaxRes.status, 400);
      parseWithSchema(ApiErrorSchema, await badMinMaxRes.json());

      await assert.rejects(
        client.getTicket(projectId, "tk-99999999"),
        (error: unknown) =>
          error instanceof EeveeApiError &&
          error.status === 404 &&
          error.error.code === "ticket_not_found",
      );
      const missing = await fetch(
        `${foreground.url}/api/projects/${projectId}/tickets/tk-99999999/run/stream`,
      );
      assert.equal(missing.status, 404);
      parseWithSchema(ApiErrorSchema, await missing.json());
    } finally {
      await foreground.close();
      assert.equal(await readEngineState(foreground.layout.stateFile), undefined);
    }
  });
});

test("HTTP endpoints satisfy protocol contracts, stream ProjectState (incl. removed on delete) and Router SSE, and persist across SQLite reopen", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws1 = join(dir, "workspace-one");
    await mkdir(ws1, { recursive: true });
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("start work")) {
          return fauxAssistantMessage("router replied to start work");
        }
        if (text.includes("worker completed helper job")) {
          return fauxAssistantMessage("all work complete");
        }
        if (text.includes("helper job")) {
          return fauxAssistantMessage("worker completed helper job");
        }
      }
      return fauxAssistantMessage("acknowledged");
    };
    faux.setResponses(Array.from({ length: 20 }, () => brain));

    let projectId: string;
    let ticketId: string;
    let lastEntryIdFromStream: number | undefined;

    const first = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: first.url });

      const health = await client.health();
      parseWithSchema(HealthResponseSchema, health);
      assert.equal(health.ok, true);
      assert.equal(health.pid, process.pid);

      const created = await client.createProject({
        workspaces: [ws1],
        title: "My App",
        memory: "Prefer concise output",
      });
      parseWithSchema(CreateProjectResponseSchema, created);
      projectId = created.project.id;

      const dup = await client.createProject({ workspaces: [ws1], title: "My App" });
      assert.notEqual(dup.project.id, projectId);

      const listed = await client.listProjects();
      parseWithSchema(ListProjectsResponseSchema, listed);
      assert.equal(listed.projects.length, 2);

      const fetched = await client.getProject(projectId);
      parseWithSchema(GetProjectResponseSchema, fetched);
      assert.equal(fetched.project.memory, "Prefer concise output");

      // Stream state for dup and verify terminal `removed` event on deleteProject
      const dupEvents: ProjectEventsStreamEvent[] = [];
      const dupLoop = (async () => {
        for await (const evt of client.streamProjectEvents(dup.project.id)) {
          dupEvents.push(evt);
        }
      })();
      await waitFor(() => dupEvents.length >= 1, "initial snapshot for dup project");
      assert.equal(dupEvents[0]?.type, "snapshot");
      await client.deleteProject(dup.project.id);
      await dupLoop;
      const lastDupEvt = dupEvents.at(-1);
      assert.deepEqual(lastDupEvt, { type: "removed", projectId: dup.project.id });

      const stateAbort = new AbortController();
      const convAbort = new AbortController();
      const stateEvents: ProjectEventsStreamEvent[] = [];
      let folded: ProjectState | undefined;
      const convEvents: ConversationStreamEvent[] = [];

      const stateLoop = (async () => {
        for await (const evt of client.streamProjectEvents(projectId, {
          signal: stateAbort.signal,
        })) {
          stateEvents.push(evt);
          if (evt.type === "snapshot") folded = evt.state;
          else if (evt.type === "event" && folded !== undefined) {
            folded = applyEvent(folded, evt.event);
          } else if (evt.type === "live" && folded !== undefined) {
            folded = { ...folded, router: evt.router };
          }
        }
      })();

      const convLoop = (async () => {
        for await (const evt of client.streamRouter(projectId, {
          signal: convAbort.signal,
        })) {
          convEvents.push(evt);
          if (evt.type === "snapshot" || evt.type === "patch") {
            parseWithSchema(ConversationViewPayloadSchema, evt.view);
            const last = evt.view.entries.at(-1);
            if (last !== undefined) lastEntryIdFromStream = last.id;
          }
        }
      })();

      const sent = await client.sendRouterMessage(projectId, { text: "start work" });
      parseWithSchema(OkResponseSchema, sent);

      const { ticket } = await client.createTicket(projectId, { title: "Help out" });
      await client.sendTicket(projectId, ticket.id, { content: "helper job" });
      ticketId = ticket.id;

      await waitFor(() => {
        const hasRouterFinal = convEvents.some(
          (evt) =>
            (evt.type === "snapshot" || evt.type === "patch") &&
            JSON.stringify(evt.view.entries).includes("all work complete"),
        );
        const hasIdleTicket =
          folded?.tickets.some((t) => t.id === ticketId && t.status === "review") ?? false;
        return hasRouterFinal && hasIdleTicket;
      }, "SSE conversation and state updates");
      await waitFor(
        () => stateEvents.some((evt) => evt.type === "memory" && evt.memory.leafCount > 0),
        "memory pulse on the project events stream",
      );
      const stateSeqs = stateEvents.flatMap((evt) => (evt.type === "event" ? [evt.event.seq] : []));
      assert.deepEqual(
        stateSeqs,
        [...stateSeqs].sort((a, b) => a - b),
        "memory frames do not disturb event order",
      );

      const state = await client.getProjectState(projectId);
      parseWithSchema(ProjectStateSchema, state);
      assert.equal(state.projectId, projectId);
      assert.equal(state.tickets.length, 1);
      await waitFor(() => (folded?.seq ?? 0) >= state.seq, "event stream catches up");
      assert.ok(folded !== undefined);
      assert.deepEqual(stateWithoutRouter(folded), stateWithoutRouter(state));
      assert.ok(stateEvents.some((evt) => evt.type === "event" && evt.event.type === "run.ended"));

      stateAbort.abort();
      convAbort.abort();
      await Promise.all([stateLoop, convLoop]);

      const closingEvents: ConversationStreamEvent[] = [];
      const closingStream = (async () => {
        for await (const evt of client.streamRouter(projectId)) {
          closingEvents.push(evt);
        }
      })();
      await waitFor(() => closingEvents.length >= 1, "initial snapshot before server close");
      await first.close();
      await closingStream;
      const lastClosingEvent = closingEvents.at(-1);
      assert.equal(lastClosingEvent?.type, "end");
      if (lastClosingEvent?.type === "end") {
        assert.equal(lastClosingEvent.reason, "closed");
      }
    } finally {
      await first.close();
    }

    const store = EngineStore.open(join(home, "engine.sqlite"));
    const customSchema = obj({ enabled: bool() });
    assert.equal(store.hasKv("custom"), false);
    store.setKv("custom", { enabled: true });
    assert.equal(store.hasKv("custom"), true);
    assert.deepEqual(store.getKvParsed("custom", customSchema), { enabled: true });
    assert.equal(store.deleteKv("custom"), true);
    assert.equal(store.hasKv("custom"), false);
    assert.equal(store.getKvParsed("custom", customSchema), undefined);
    store.close();
    store.close();

    const reopened = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: reopened.url });
      const listed = await client.listProjects();
      assert.equal(listed.projects.length, 1);

      assert.ok(lastEntryIdFromStream !== undefined);
      const resumedAbort = new AbortController();
      const resumedEvents: ConversationStreamEvent[] = [];
      const resumedLoop = (async () => {
        for await (const evt of client.streamRouter(projectId, {
          lastEventId: lastEntryIdFromStream,
          signal: resumedAbort.signal,
        })) {
          resumedEvents.push(evt);
          if (evt.type === "snapshot") resumedAbort.abort();
        }
      })();
      await resumedLoop;
      assert.equal(resumedEvents[0]?.type, "snapshot");
      if (resumedEvents[0]?.type === "snapshot") {
        assert.equal(resumedEvents[0].view.entries.length, 0);
        assert.equal(resumedEvents[0].view.before, lastEntryIdFromStream);
      }

      const stateAfterReopen = await client.getProjectState(projectId);
      assert.equal(stateAfterReopen.tickets.length, 1);
      assert.equal(stateAfterReopen.tickets[0]?.id, ticketId);
      assert.equal(stateAfterReopen.tickets[0]?.title, "Help out");
      assert.equal(stateAfterReopen.tickets[0]?.status, "review");
    } finally {
      await reopened.close();
    }
  });
});

test("Today pages persist across restarts and workspace raw previews stay within their binding", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const main = join(dir, "main");
    const extra = join(dir, "extra");
    await Promise.all([mkdir(main), mkdir(extra)]);
    await writeFile(join(extra, "sample.csv"), "name,count\napple,2\n");
    await writeFile(join(extra, "report.html"), "<p>Workspace report</p>");
    await writeFile(join(extra, "report.htm"), "<p>Workspace report</p>");
    await writeFile(join(dir, "outside.md"), "# private fixture");
    if (process.platform !== "win32") {
      await symlink(join(dir, "outside.md"), join(extra, "linked.md"));
    }
    const first = await startForegroundEngine({ dataDir: home, port: 0 });
    let projectId: string;
    let nodeId: string;
    const date = "2026-12-11";
    try {
      const client = new EeveeClient({ baseUrl: first.url });
      projectId = (await client.createProject({ workspaces: [main, extra], title: "Drafts" }))
        .project.id;
      const empty = await client.getTodayPage(projectId, date);
      assert.equal(empty.page.revision, 0);
      const { page } = await client.editTodayPage(projectId, date, {
        text: "- [ ] Outline v1",
        expectedRevision: empty.page.revision,
      });
      const node = page.nodes[0];
      assert.ok(node);
      nodeId = node.id;
      assert.equal(node.text, "Outline v1");
      assert.equal(node.todo, "todo");
      assert.deepEqual(await client.getTodayPage(projectId, date), { page });
      const updated = await client.editTodayPage(projectId, date, {
        nodeId,
        text: "Outline v2",
        expectedRevision: page.revision,
      });
      assert.equal(updated.page.nodes[0]?.text, "Outline v2");
      assert.ok(updated.page.revision > page.revision);
      await assert.rejects(
        client.editTodayPage(projectId, date, {
          nodeId,
          text: "stale",
          expectedRevision: page.revision,
        }),
        (err: unknown) => err instanceof EeveeApiError && err.status === 409,
      );
      const listed = await client.listTodayPages(projectId);
      assert.deepEqual(
        listed.pages.map((summary) => [summary.date, summary.nodeCount, summary.openTodos]),
        [[date, 1, 1]],
      );

      const raw = (path: string) =>
        fetch(
          `${first.url}/api/projects/${projectId}/files/raw?workspace=1&relPath=${encodeURIComponent(path)}`,
        );
      const preview = await raw("sample.csv");
      assert.equal(preview.status, 200);
      assert.equal(preview.headers.get("content-type"), "text/csv");
      assert.equal(await preview.text(), "name,count\napple,2\n");
      for (const name of ["report.html", "report.htm"]) {
        const html = await raw(name);
        assert.equal(html.headers.get("content-type"), "text/html");
        assert.equal(html.headers.get("content-disposition"), "inline");
        assert.match(
          html.headers.get("content-security-policy") ?? "",
          /^sandbox allow-scripts allow-forms allow-modals allow-downloads;/,
        );
        assert.equal(html.headers.get("referrer-policy"), "no-referrer");
        assert.equal(await html.text(), "<p>Workspace report</p>");
      }
      assert.equal((await raw("../outside.md")).status, 400);
      if (process.platform !== "win32") assert.equal((await raw("linked.md")).status, 400);
    } finally {
      await first.close();
    }
    const reopened = await startForegroundEngine({ dataDir: home, port: 0 });
    try {
      const client = new EeveeClient({ baseUrl: reopened.url });
      assert.equal((await client.getTodayPage(projectId, date)).page.nodes[0]?.text, "Outline v2");
      const removed = await client.editTodayPage(projectId, date, { nodeId, remove: true });
      assert.deepEqual(removed.page.nodes, []);
      const found = await client.searchToday(projectId, { query: "outline" });
      assert.deepEqual(found.matches, []);
    } finally {
      await reopened.close();
    }
  });
});

test("workspace write-back preserves UTF-8 and rejects stale and unsafe writes", async () => {
  await withTempDir(async (dir) => {
    const workspace = join(dir, "workspace");
    await mkdir(workspace);
    const textFile = join(workspace, "notes.md");
    const outside = join(dir, "outside.md");
    await writeFile(textFile, "old");
    await writeFile(outside, "outside");
    if (process.platform !== "win32") await symlink(outside, join(workspace, "escape.md"));
    const engine = await startForegroundEngine({ dataDir: join(dir, "home"), port: 0 });
    try {
      const client = new EeveeClient({ baseUrl: engine.url });
      const { project } = await client.createProject({ workspaces: [workspace] });
      const raw = (path: string) =>
        `${engine.url}/api/projects/${project.id}/files/raw?workspace=0&relPath=${encodeURIComponent(path)}`;
      const read = await fetch(raw("notes.md"));
      const mtime = read.headers.get("X-File-Mtime");
      assert.ok(mtime);
      assert.equal(await read.text(), "old");
      const file = { workspace: 0, path: "notes.md" };
      const content = "  实验\n\n";
      const updated = await client.writeWorkspaceFile(project.id, file, content, {
        expectedMtime: Number(mtime),
      });
      assert.equal(updated.size, Buffer.byteLength(content));
      assert.equal(await readFile(textFile, "utf8"), content);
      await writeFile(textFile, "Worker update");
      await utimes(textFile, new Date(1000), new Date(1000));
      const put = (
        path: string,
        body: string | Uint8Array<ArrayBuffer>,
        headers?: Record<string, string>,
      ) => fetch(raw(path), { method: "PUT", body, headers: headers ?? {} });
      assert.equal(
        (await put("notes.md", "stale", { "If-Match": `"${updated.mtimeMs}"` })).status,
        409,
      );
      assert.equal(await readFile(textFile, "utf8"), "Worker update");
      assert.equal((await put("notes.md", new Uint8Array([255]))).status, 400);
      assert.equal((await put("notes.md", "a".repeat(1024 * 1024 + 1))).status, 413);
      assert.equal((await put("../outside.md", "no")).status, 400);
      assert.equal((await put(".", "no")).status, 400);
      if (process.platform !== "win32") assert.equal((await put("escape.md", "no")).status, 400);
      assert.equal(await readFile(outside, "utf8"), "outside");
      assert.equal((await client.writeWorkspaceFile(project.id, file, "")).size, 0);
    } finally {
      await engine.close();
    }
  });
});

test("workspace serve resolves relative assets without opening CORS on other paths", async () => {
  await withTempDir(async (dir) => {
    const workspace = join(dir, "workspace");
    const report = join(workspace, "report");
    await mkdir(report, { recursive: true });
    const outside = join(dir, "outside.js");
    await writeFile(outside, "outside");
    await writeFile(join(report, "index.html"), '<script type="module" src="./chart.js"></script>');
    await writeFile(join(report, "chart.js"), "export const number = 21;");
    await writeFile(join(workspace, "style.css"), "body { color: navy; }");
    if (process.platform !== "win32") await symlink(outside, join(report, "escape.js"));
    const engine = await startForegroundEngine({ dataDir: join(dir, "home"), port: 0 });
    try {
      const client = new EeveeClient({ baseUrl: engine.url });
      const { project } = await client.createProject({ workspaces: [workspace] });
      const serve = `${engine.url}/api/projects/${project.id}/files/serve/0/`;
      const html = await fetch(`${serve}report/index.html`);
      assert.equal(html.status, 200);
      assert.match(html.headers.get("content-security-policy") ?? "", /sandbox allow-scripts/);
      assert.match(await html.text(), /\.\/chart\.js/);
      const script = await fetch(new URL("./chart.js", html.url), { headers: { Origin: "null" } });
      assert.equal(script.headers.get("access-control-allow-origin"), "null");
      assert.equal(script.headers.get("content-type"), "text/javascript");
      assert.equal(await script.text(), "export const number = 21;");
      const css = await fetch(new URL("../style.css", html.url));
      assert.equal(css.headers.get("content-type"), "text/css");
      await css.text();
      const crossSite = await fetch(`${serve}report/chart.js`, {
        headers: { "Sec-Fetch-Site": "same-site" },
      });
      assert.equal(crossSite.status, 403);
      assert.equal(
        (await fetch(`${serve}report/chart.js`, { headers: { Origin: "null" } })).status,
        403,
      );
      assert.equal(
        (await fetch(`${serve}~${"a".repeat(64)}/report/chart.js`, { headers: { Origin: "null" } }))
          .status,
        403,
      );
      assert.equal((await fetch(`${serve}%2e%2e%2foutside.js`)).status, 400);
      assert.equal((await fetch(`${serve}report`)).status, 400);
      if (process.platform !== "win32")
        assert.equal((await fetch(`${serve}report/escape.js`)).status, 400);
    } finally {
      await engine.close();
    }
  });
});

test("failed and stopped Tickets resume their run transcript, and failure reaches the Router", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "workspace");
    await mkdir(ws);
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);
    let entered = false;
    const brain: FauxResponseFactory = async (context, options) => {
      const last = lastMessage(context);
      const prompt = last === undefined ? "" : messageText(last);
      if (prompt.endsWith("first attempt")) {
        return fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "worker fixture failure",
        });
      }
      if (prompt.endsWith("follow up")) return fauxAssistantMessage("recovered report");
      if (prompt.endsWith("interrupt me") && options?.signal !== undefined) {
        const signal = options.signal;
        entered = true;
        if (!signal.aborted) {
          await new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
        return fauxAssistantMessage("", { stopReason: "aborted" });
      }
      if (prompt.endsWith("after stop")) return fauxAssistantMessage("post-stop report");
      return fauxAssistantMessage("router acknowledged");
    };
    faux.setResponses(Array.from({ length: 12 }, () => brain));
    const slot = { provider: faux.provider.id, modelId: MODEL_ID };
    const engine = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: { router: slot, worker: slot },
    });
    try {
      const client = new EeveeClient({ baseUrl: engine.url });
      const projectId = (await client.createProject({ workspaces: [ws], title: "Worker status" }))
        .project.id;
      const { ticket: draft } = await client.createTicket(projectId, { title: "Flaky" });
      const { ticket: worker } = await client.sendTicket(projectId, draft.id, {
        content: "first attempt",
      });
      assert.ok(worker.run);
      await waitFor(
        async () => (await client.getTicket(projectId, worker.id)).ticket.status === "failed",
        "Ticket failure",
      );
      assert.equal((await client.listInbox(projectId)).inbox.length, 0);
      assert.ok((await client.getTicket(projectId, worker.id)).ticket.run?.failure);
      await waitFor(
        async () =>
          JSON.stringify((await client.listRouterEntries(projectId)).entries).includes(
            "worker fixture failure",
          ),
        "Router receives the failure notice",
      );
      const resumed = await client.sendTicket(projectId, worker.id, {
        content: "follow up",
      });
      assert.equal(resumed.ticket.run?.conversationId, worker.run.conversationId);
      await waitFor(
        async () => (await client.getTicket(projectId, worker.id)).ticket.status === "review",
        "resumed Ticket report",
      );
      const { entries } = await client.listTicketRunEntries(projectId, worker.id);
      const transcript = JSON.stringify(entries);
      assert.match(transcript, /first attempt/);
      assert.match(transcript, /recovered report/);
      await waitFor(
        async () =>
          JSON.stringify((await client.listRouterEntries(projectId)).entries).includes(
            "recovered report",
          ),
        "Router receives the resumed Ticket report",
      );
      const router = JSON.stringify((await client.listRouterEntries(projectId)).entries);
      assert.match(router, /recovered report/);
      assert.doesNotMatch(router, /first attempt/);

      await client.sendTicket(projectId, worker.id, { content: "interrupt me" });
      await waitFor(() => entered, "interruptible Worker turn");
      assert.equal(
        (await client.updateTicket(projectId, worker.id, { status: "stopped" })).ticket.status,
        "stopping",
      );
      await waitFor(
        async () => (await client.getTicket(projectId, worker.id)).ticket.status === "stopped",
        "Ticket stopped",
      );
      const afterStop = await client.sendTicket(projectId, worker.id, {
        content: "after stop",
      });
      assert.equal(afterStop.ticket.run?.conversationId, worker.run.conversationId);
      await waitFor(
        async () =>
          (await client.getTicket(projectId, worker.id)).ticket.report?.text === "post-stop report",
        "report after resuming stopped Ticket",
      );
      assert.equal((await client.listInbox(projectId)).inbox.length, 0);
    } finally {
      await engine.close();
    }
  });
});

test("router compaction reports a no-op before any turns", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "workspace");
    await mkdir(ws);
    const faux = fauxProvider({ models: [{ id: MODEL_ID, contextWindow: 16_000 }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const slot = { provider: faux.provider.id, modelId: MODEL_ID };
    const engine = await startForegroundEngine({
      dataDir: join(dir, "home"),
      port: 0,
      models,
      defaultModelSlots: { router: slot },
    });
    try {
      const client = new EeveeClient({ baseUrl: engine.url });
      const projectId = (await client.createProject({ workspaces: [ws], title: "Compact" })).project
        .id;
      const result = await client.compactRouter(projectId);
      assert.equal(result.ok, true);
      assert.equal(result.compacted, false);
      assert.match(result.reason ?? "", /nothing|not enough/i);
      const response = await fetch(
        `${engine.url}/api/projects/${projectId}/conversations/router/compact`,
        {
          method: "POST",
        },
      );
      assert.equal(response.status, 202);
      assert.deepEqual(await response.json(), result);
    } finally {
      await engine.close();
    }
  });
});

test("built-in Worker profiles use configured models until an explicit profile save", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "workspace");
    await mkdir(ws);
    const faux = fauxProvider({ models: [{ id: MODEL_ID }, { id: "reasoning", reasoning: true }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("received")]);
    const model = { provider: faux.provider.id, modelId: MODEL_ID };
    const engine = await startForegroundEngine({ dataDir: join(dir, "home"), port: 0, models });
    try {
      const client = new EeveeClient({ baseUrl: engine.url });
      assert.deepEqual(await client.getModelProfiles(), { profiles: [] });
      await client.patchSettings({ models: { router: model } });
      const { profiles } = await client.getModelProfiles();
      assert.deepEqual(
        profiles.map((profile) => [profile.id, profile.model]),
        [
          ["Quick", model],
          ["Balanced", model],
          ["Precise", model],
        ],
      );
      const projectId = (await client.createProject({ workspaces: [ws], title: "Profiles" }))
        .project.id;
      const { ticket: draft } = await client.createTicket(projectId, {
        title: "Work",
        profile: "Balanced",
      });
      const { ticket: worker } = await client.sendTicket(projectId, draft.id, {
        content: "Do work",
      });
      assert.equal(worker.run?.profile, "Balanced");
      const reasoning = { ...model, modelId: "reasoning" };
      await client.patchSettings({ models: { worker: reasoning } });
      assert.deepEqual(
        (await client.getModelProfiles()).profiles.map((profile) => profile.model),
        ["low", "medium", "high"].map((thinkingLevel) => ({ ...reasoning, thinkingLevel })),
      );
      const custom = { profiles: [{ id: "Custom", model, description: "Custom rules" }] };
      await client.putModelProfiles(custom);
      assert.deepEqual(await client.getModelProfiles(), custom);
      await client.putModelProfiles({ profiles: [] });
      assert.deepEqual(await client.getModelProfiles(), { profiles: [] });
      await assert.rejects(
        (async () => {
          const { ticket } = await client.createTicket(projectId, {
            title: "More work",
            profile: "Balanced",
          });
          await client.sendTicket(projectId, ticket.id, { content: "Do more work" });
        })(),
        /Unknown model profile "Balanced"/,
      );
    } finally {
      await engine.close();
    }
  });
});

test("Router retries failed and stopped turns and regenerates completed turns without another user entry", async (t) => {
  for (const mode of ["error", "aborted", "stop", "length", "compacted"] as const) {
    const stopReason = mode === "compacted" ? "stop" : mode;
    await t.test(mode, async () => {
      await withTempDir(async (dir) => {
        const ws = join(dir, "workspace");
        await mkdir(ws);
        const faux = fauxProvider({
          models: [{ id: MODEL_ID }],
          ...(stopReason === "aborted" ? { tokensPerSecond: 30 } : {}),
        });
        const models = createModels();
        models.setProvider(faux.provider);
        const model = { provider: faux.provider.id, modelId: MODEL_ID };
        const engine = await startForegroundEngine({
          dataDir: join(dir, "home"),
          port: 0,
          models,
          defaultModelSlots: { router: model },
        });
        try {
          const client = new EeveeClient({ baseUrl: engine.url });
          const projectId = (await client.createProject({ workspaces: [ws], title: "Retry" }))
            .project.id;
          const project = await engine.engine.openProject(projectId);
          const original =
            stopReason === "aborted"
              ? fauxAssistantMessage("interrupted old reply ".repeat(80))
              : fauxAssistantMessage("old reply", { stopReason, errorMessage: "fixture error" });
          let retryMessages: Message[] = [];
          faux.setResponses([
            original,
            (context) => {
              retryMessages = [...context.messages];
              return fauxAssistantMessage("new reply");
            },
          ]);
          await client.sendRouterMessage(projectId, { text: "Retry this turn" });
          if (stopReason === "aborted") {
            await waitFor(async () => {
              const live = await project.harness.snapshot(
                LiveDoc,
                project.root.id,
                BACKGROUND_CONTEXT,
              );
              return (
                live?.generation?.message?.content.length !== undefined &&
                live.generation.message.content.length > 0
              );
            }, "a streamed partial to abort");
            await client.pauseRouter(projectId);
          }
          await project.root.waitForIdle(BACKGROUND_CONTEXT);
          const before = (await client.listRouterEntries(projectId)).entries;
          assert.equal(
            before.find((entry) => entry.model?.[0]?.role === "assistant")?.model?.[0]?.stopReason,
            stopReason,
          );
          for await (const event of client.streamRouter(projectId, {
            signal: AbortSignal.timeout(5000),
          })) {
            assert.equal(event.type, "snapshot");
            assert.ok(
              event.view.entries.some((entry) => entry.model?.[0]?.stopReason === stopReason),
            );
            break;
          }
          if (mode === "compacted") {
            assert.equal((await client.compactRouter(projectId)).compacted, true);
          }
          if (stopReason === "length") {
            const response = await fetch(
              `${engine.url}/api/projects/${projectId}/conversations/router/retry`,
              { method: "POST" },
            );
            assert.equal(response.status, 202);
            assert.deepEqual(await response.json(), { ok: true });
          } else {
            assert.deepEqual(await client.retryRouter(projectId), { ok: true });
          }
          await project.root.waitForIdle(BACKGROUND_CONTEXT);
          assert.deepEqual(
            retryMessages.findLast((message) => message.role === "user")?.content,
            "Retry this turn",
          );
          assert.ok(!retryMessages.some((message) => message.role === "assistant"));
          const after = (await client.listRouterEntries(projectId)).entries.flatMap(
            (entry) => entry.model ?? [],
          );
          assert.equal(after.filter((message) => message.content === "Retry this turn").length, 1);
          assert.equal(
            after.find((message) => JSON.stringify(message.content)?.includes("new reply"))
              ?.stopReason,
            "stop",
          );
        } finally {
          await engine.close();
        }
      });
    });
  }
});

test("operational logs record lifecycle and runtime events as JSON without sensitive data", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => lines.push(args.map(String).join(" ")));
  const secret = "never-log-api-key-38b6";
  const auth = "Bearer never-log-auth-header-a78d";
  const envValue = "never-log-env-value-612d";
  const failure = `${secret}\n${auth}\n${envValue}`;
  await withTempDir(async (dir) => {
    const ws = join(dir, "workspace");
    await mkdir(ws);
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const dreamer = fauxProvider({ provider: "dreamer-fixture", models: [{ id: "dreamer" }] });
    const models = createModels();
    models.setProvider(faux.provider);
    models.setProvider(dreamer.provider);
    const model = { provider: faux.provider.id, modelId: MODEL_ID };
    faux.setResponses(
      Array.from({ length: 10 }, () => (context: TranscriptContext) => {
        const last = lastMessage(context);
        return last && messageText(last).includes("Fail the Worker")
          ? fauxAssistantMessage("", { stopReason: "error", errorMessage: failure })
          : fauxAssistantMessage("Done");
      }),
    );
    dreamer.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: failure }),
    ]);
    const engine = await startForegroundEngine({
      dataDir: join(dir, "home"),
      port: 0,
      models,
      defaultModelSlots: {
        router: model,
        worker: model,
        dreamer: { provider: dreamer.provider.id, modelId: "dreamer" },
      },
    });
    try {
      const server = await startEngineHttpServer(engine.engine, {
        webDistDir: false,
        directoryPicker: {
          pick: async () => {
            throw new Error(failure);
          },
        },
      });
      try {
        const response = await fetch(`${server.url}/api/fs/pick-directory?secret=${secret}`, {
          method: "POST",
          headers: { Authorization: auth },
        });
        assert.equal(response.status, 500);
      } finally {
        await server.close();
      }
      const client = new EeveeClient({ baseUrl: engine.url });
      const projectId = (
        await client.createProject({
          workspaces: [ws],
          title: "Logging",
          env: { TEST_SECRET: envValue },
        })
      ).project.id;
      const project = await engine.engine.openProject(projectId);
      await client.compactRouter(projectId);
      await client.sendRouterMessage(projectId, { text: "Long content for Dreamer. ".repeat(150) });
      await project.root.waitForIdle(BACKGROUND_CONTEXT);
      await project.memory.dreamer.sync();
      await project.memory.dreamer.idle();
      const start = async (title: string, content: string) => {
        const { ticket } = await client.createTicket(projectId, { title });
        return (await client.sendTicket(projectId, ticket.id, { content })).ticket;
      };
      const done = await start("Finish", "Finish the Worker");
      await waitFor(
        async () => (await client.getTicket(projectId, done.id)).ticket.status === "review",
        "completed Ticket",
      );
      const failed = await start("Fail", "Fail the Worker");
      await waitFor(
        async () => (await client.getTicket(projectId, failed.id)).ticket.status === "failed",
        "failed Ticket",
      );
    } finally {
      await engine.close();
    }
  });
  for (const value of [secret, auth, envValue]) assert.ok(!lines.join("\n").includes(value));
  const entries = lines.map((line) => {
    assert.doesNotMatch(line, /[\r\n]/);
    return JSON.parse(line) as { event: string; status?: number; route?: string };
  });
  for (const event of [
    "engine.start",
    "engine.listen",
    "engine.shutdown",
    "http.error",
    "http.unhandled_error",
    "llm.error",
    "ticket.running",
    "ticket.review",
    "ticket.failed",
    "compaction.run",
    "compaction.completed",
    "dreamer.run",
    "dreamer.failed",
  ])
    assert.ok(
      entries.some((entry) => entry.event === event),
      `missing ${event}`,
    );
  const http = entries.find((entry) => entry.event === "http.error");
  assert.equal(http?.status, 500);
  assert.equal(http?.route, "/fs/pick-directory");
});

test("RouteTrie enforces static-before-param precedence regardless of registration order and preserves 405 Allow headers", async () => {
  const trie = new RouteTrie([
    route("GET", "/providers/:providerId", () => {}),
    route("PATCH", "/providers/:providerId", () => {}),
    route("DELETE", "/providers/:providerId", () => {}),
    route("POST", "/providers/:providerId/probe", () => {}),
    route("GET", "/providers/catalog", () => {}),
    route("POST", "/providers/probe", () => {}),
  ]);

  const catalogMatch = trie.matchPath(["providers", "catalog"]);
  assert.ok(catalogMatch !== undefined);
  assert.equal(catalogMatch.allowHeader, "GET");
  assert.deepEqual(catalogMatch.methods.get("GET")?.pattern, ["providers", "catalog"]);
  assert.equal(catalogMatch.methods.get("POST"), undefined);

  const probeMatch = trie.matchPath(["providers", "probe"]);
  assert.ok(probeMatch !== undefined);
  assert.equal(probeMatch.allowHeader, "POST");
  assert.deepEqual(probeMatch.methods.get("POST")?.pattern, ["providers", "probe"]);
  assert.equal(probeMatch.methods.get("GET"), undefined);

  const customMatch = trie.matchPath(["providers", "custom"]);
  assert.ok(customMatch !== undefined);
  assert.equal(customMatch.allowHeader, "GET, PATCH, DELETE");
  assert.deepEqual(customMatch.methods.get("GET")?.pattern, ["providers", ":providerId"]);

  const nestedBacktrack = trie.matchPath(["providers", "catalog", "probe"]);
  assert.ok(nestedBacktrack !== undefined);
  assert.equal(nestedBacktrack.allowHeader, "POST");
  assert.deepEqual(nestedBacktrack.methods.get("POST")?.pattern, [
    "providers",
    ":providerId",
    "probe",
  ]);

  assert.equal(trie.matchPath(["providers", "catalog", "unknown"]), undefined);

  await withTempDir(async (dir) => {
    const engine = await Engine.open({ dataDir: dir });
    const server = await startEngineHttpServer(engine, {
      port: 0,
      webDistDir: false,
    });
    try {
      const headers = {};
      const catalog405 = await fetch(`${server.url}/api/providers/catalog`, {
        method: "POST",
        headers,
      });
      assert.equal(catalog405.status, 405);
      assert.equal(catalog405.headers.get("allow"), "GET");
      parseWithSchema(ApiErrorSchema, await catalog405.json());

      const probe405 = await fetch(`${server.url}/api/providers/probe`, {
        method: "GET",
        headers,
      });
      assert.equal(probe405.status, 405);
      assert.equal(probe405.headers.get("allow"), "POST");
      parseWithSchema(ApiErrorSchema, await probe405.json());
    } finally {
      await server.close();
      await engine.close();
    }
  });
});

test("decodeCursor enforces strict Cursor shape and rejects invalid payloads", () => {
  const withOrder = encodeCursor({ after: 42, order: "descending" });
  assert.deepEqual(decodeCursor(withOrder), { after: 42, order: "descending" });

  const legacy = Buffer.from(JSON.stringify({ after: 7 }), "utf8").toString("base64url");
  assert.deepEqual(decodeCursor(legacy), { after: 7 });

  const badPayloads: unknown[] = [
    null,
    [],
    "cursor",
    123,
    {},
    { order: "ascending" },
    { after: -1, order: "ascending" },
    { after: 1.5, order: "ascending" },
    { after: 9007199254740992, order: "ascending" },
    { after: "1", order: "ascending" },
    { after: 1, order: "sideways" },
    { after: 1, order: "ascending", extra: true },
  ];
  for (const payload of badPayloads) {
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    assert.throws(
      () => decodeCursor(encoded),
      (err: unknown) => err instanceof EngineError && err.status === 400,
    );
  }
  assert.throws(
    () => decodeCursor(""),
    (err: unknown) => err instanceof EngineError && err.status === 400,
  );
  assert.throws(
    () => decodeCursor("not!base64"),
    (err: unknown) => err instanceof EngineError && err.status === 400,
  );
});

test("HTTP maps StoreValidationError to 400 while surfacing genuine SQLite failures as 500", async () => {
  await withTempDir(async (dir) => {
    const engine = await Engine.open({ dataDir: dir });
    const server = await startEngineHttpServer(engine, {
      port: 0,
      webDistDir: false,
    });
    try {
      const client = new EeveeClient({ baseUrl: server.url });

      await assert.rejects(
        client.createProject({ workspaces: ["   "], title: "Valid" }),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 400 &&
          err.error.code === "invalid_request",
      );

      const created = await client.createProject({ workspaces: [dir], title: "Good" });
      await assert.rejects(
        client.updateProject(created.project.id, { title: "   " }),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 400 &&
          err.error.code === "invalid_request",
      );

      engine.store.close();
      await assert.rejects(
        client.createProject({ workspaces: [dir], title: "After DB Close" }),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 500 && err.error.code === "internal_error",
      );
      await assert.rejects(
        client.updateProject(created.project.id, { title: "After DB Close" }),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 500 && err.error.code === "internal_error",
      );
    } finally {
      await server.close();
      await engine.close();
    }
  });
});

test("HTTP controls: settings patch without promptTemplates, env validation, and diagnostics shape", async () => {
  await withTempDir(async (dir) => {
    const dataDir = join(dir, "data");
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });

    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses(Array.from({ length: 10 }, () => () => fauxAssistantMessage("ok")));

    const foreground = await startForegroundEngine({
      dataDir,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
        dreamer: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });

    try {
      const client = new EeveeClient({
        baseUrl: foreground.url,
      });
      const created = await client.createProject({ title: "P1", workspaces: [workspace] });
      const projectId = created.project.id;
      const coldProject = await client.createProject({ title: "Cold", workspaces: [workspace] });

      const diagBeforeOpen = await client.getDiagnostics();
      parseWithSchema(SystemDiagnosticsResponseSchema, diagBeforeOpen);
      const coldStat = diagBeforeOpen.projects.find((p) => p.id === coldProject.project.id);
      assert.equal(coldStat?.state, "not_open");
      assert.equal(coldStat?.runningTickets, 0);
      assert.equal(coldStat?.totalTickets, 0);
      assert.equal(coldStat?.pendingInbox, 0);
      assert.equal(coldStat?.dreamerRunning, false);

      const { ticket: worker } = await client.createTicket(projectId, { title: "Work item" });
      await client.sendTicket(projectId, worker.id, { content: "Work item" });
      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        return state.tickets[0]?.status === "review";
      }, "ticket to settle idle");

      const handle = await foreground.engine.openProject(projectId);
      const review = await handle.inbox.create(
        { kind: "review", ticketId: worker.id, summary: "Review me" },
        BACKGROUND_CONTEXT,
      );

      const diagActive = await client.getDiagnostics();
      parseWithSchema(SystemDiagnosticsResponseSchema, diagActive);
      const p1Active = diagActive.projects.find((p) => p.id === projectId);
      assert.equal(p1Active?.state, "active");
      assert.equal(p1Active?.runningTickets, 0);
      assert.equal(p1Active?.totalTickets, 1);
      assert.equal(p1Active?.pendingInbox, 1);
      await client.dismissInbox(projectId, review.id);

      const patchedInstructions = await client.patchSettings({
        routerInstructions: "Prefer concise bullet answers.",
      });
      assert.equal(patchedInstructions.routerInstructions, "Prefer concise bullet answers.");

      const patchedConfigSlice = await client.patchSettings({
        backgroundAfterMs: 5,
        models: {
          router: { provider: faux.provider.id, modelId: MODEL_ID },
          worker: null,
        },
        tools: { worker: { powershell: true } },
        merge: false,
      });
      assert.equal(patchedConfigSlice.backgroundAfterMs, 5);
      assert.equal(patchedConfigSlice.models?.worker, undefined);
      assert.equal(patchedConfigSlice.routerInstructions, "Prefer concise bullet answers.");

      const patchedMemorySlice = await client.patchSettings({
        models: { dreamer: null },
        routerContextTokens: 360_000,
      });
      assert.equal(patchedMemorySlice.models?.router?.modelId, MODEL_ID);
      assert.equal(patchedMemorySlice.models?.dreamer, undefined);
      assert.equal(patchedMemorySlice.routerInstructions, "Prefer concise bullet answers.");

      const clearedInstructions = await client.patchSettings({
        routerInstructions: null,
      });
      assert.equal(clearedInstructions.routerInstructions, undefined);

      await assert.rejects(
        client.updateProject(projectId, { env: { "123_INVALID": "nope" } }),
        (err: unknown) => err instanceof EeveeApiError && err.status === 400,
      );

      const updatedProject = await client.updateProject(projectId, {
        env: { EEVEE_TEST_ENV: "project-env-value-not-for-summaries" },
        instructions: "Project-specific Router rule",
      });
      assert.deepEqual(updatedProject.project.env, {
        EEVEE_TEST_ENV: "project-env-value-not-for-summaries",
      });
      assert.equal(updatedProject.project.instructions, "Project-specific Router rule");
      const rawProjects = await fetch(new URL("/api/projects", foreground.url));
      assert.equal(rawProjects.status, 200);
      const rawList: unknown = await rawProjects.json();
      const summaries = parseWithSchema(ListProjectsResponseSchema, rawList);
      assert.ok(summaries.projects.some(({ id }) => id === projectId));
      assert.doesNotMatch(
        JSON.stringify(rawList),
        /"env"|EEVEE_TEST_ENV|project-env-value-not-for-summaries/,
      );
      assert.deepEqual((await client.getProject(projectId)).project.env, {
        EEVEE_TEST_ENV: "project-env-value-not-for-summaries",
      });
      const mergedProject = await client.updateProject(projectId, {
        env: { BETA: "two" },
        merge: true,
      });
      assert.deepEqual(mergedProject.project.env, {
        EEVEE_TEST_ENV: "project-env-value-not-for-summaries",
        BETA: "two",
      });
      const replacedProject = await client.updateProject(projectId, {
        env: { BETA: "replacement" },
      });
      assert.deepEqual(replacedProject.project.env, { BETA: "replacement" });
      const clearedProject = await client.updateProject(projectId, {
        env: null,
        instructions: null,
      });
      assert.equal(clearedProject.project.env, undefined);
      assert.equal(clearedProject.project.instructions, undefined);
      assert.equal((await client.getProject(projectId)).project.env, undefined);

      const diagAfterCancel = await client.getDiagnostics();
      assert.ok(diagAfterCancel.uptimeMs >= 0);
      const p1Diag = diagAfterCancel.projects.find((p) => p.id === projectId);
      assert.ok(p1Diag);
      assert.equal(p1Diag.state, "active");
      assert.equal(p1Diag.runningTickets, 0);
      assert.equal(p1Diag.totalTickets, 1);
      assert.equal(p1Diag.pendingInbox, 0);
      assert.equal(p1Diag.dreamerRunning, false);

      const badExport = await fetch(`${foreground.url}/api/config/export?includeSecrets=maybe`, {});
      assert.equal(badExport.status, 400);

      const badMemBefore = await fetch(
        `${foreground.url}/api/projects/${encodeURIComponent(projectId)}/memory/search?q=hi&before=abc`,
        {},
      );
      assert.equal(badMemBefore.status, 400);

      const badMemLimit = await fetch(
        `${foreground.url}/api/projects/${encodeURIComponent(projectId)}/memory/search?q=hi&limit=0`,
        {},
      );
      assert.equal(badMemLimit.status, 400);

      const memSearch = (query: string) =>
        fetch(
          `${foreground.url}/api/projects/${encodeURIComponent(projectId)}/memory/search?q=hi&${query}`,
        );
      for (const query of [
        "kind=system",
        "match=some",
        "since=yesterday",
        "until=2026-02-30",
        "since=2026-12-08&until=2026-12-07",
      ]) {
        assert.equal((await memSearch(query)).status, 400, query);
      }
      const goodFilters = await memSearch(
        "kind=user&since=2026-12-07&until=1900000000000&match=any&limit=5",
      );
      assert.equal(goodFilters.status, 200);
      assert.deepEqual(((await goodFilters.json()) as { hits: unknown[] }).hits, []);
    } finally {
      await foreground.close();
    }
  });
});

test("Router message requestIds deduplicate identical retries and reject reused IDs with different payloads", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "ws");
    await mkdir(ws);
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    faux.setResponses(Array.from({ length: 10 }, () => () => fauxAssistantMessage("ok")));
    const models = createModels();
    models.setProvider(faux.provider);
    const foreground = await startForegroundEngine({ dataDir: join(dir, "home"), port: 0, models });
    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const projectId = (await client.createProject({ workspaces: [ws] })).project.id;
      await client.patchSettings({
        models: { router: { provider: faux.provider.id, modelId: MODEL_ID } },
      });
      const handle = await foreground.engine.openProject(projectId);
      const routerText = async () =>
        JSON.stringify(await client.listRouterEntries(projectId, { limit: 200 }));
      const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

      const first = await client.sendRouterMessage(projectId, {
        text: "idempotent hello",
        requestId: "req-1",
      });
      assert.equal(first.ok, true);
      assert.equal(first.requestId, "req-1");
      assert.equal(first.mode, "steer");
      assert.equal(first.deduplicated, undefined);
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);

      const retry = await fetch(`${foreground.url}/api/projects/${projectId}/router/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestId: "req-1", text: "idempotent hello" }),
      });
      assert.equal(retry.status, 200);
      assert.deepEqual(await retry.json(), { ...first, deduplicated: true });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      assert.equal(occurrences(await routerText(), "idempotent hello"), 1);

      await assert.rejects(
        client.sendRouterMessage(projectId, { text: "different payload", requestId: "req-1" }),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 422 &&
          err.error.code === "idempotency_mismatch",
      );
      assert.equal(occurrences(await routerText(), "different payload"), 0);

      assert.deepEqual(await client.sendRouterMessage(projectId, { text: "legacy send" }), {
        ok: true,
      });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      assert.deepEqual(await client.sendRouterMessage(projectId, { text: "legacy send" }), {
        ok: true,
      });
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      assert.equal(occurrences(await routerText(), "legacy send"), 2);
    } finally {
      await foreground.close();
    }
  });
});

test("Tickets carry revisions, ETags, and reject stale expectedRevision or If-Match without overwriting", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "ws");
    await mkdir(ws);
    const foreground = await startForegroundEngine({ dataDir: join(dir, "home"), port: 0 });
    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const projectId = (await client.createProject({ workspaces: [ws] })).project.id;
      const base = `${foreground.url}/api/projects/${projectId}`;
      const { ticket } = await client.createTicket(projectId, { title: "Ship it" });
      assert.equal(ticket.revision, 1);
      const updated = await client.updateTicket(projectId, ticket.id, {
        body: "details",
        expectedRevision: 1,
      });
      assert.equal(updated.ticket.revision, 2);
      await assert.rejects(
        client.updateTicket(projectId, ticket.id, { body: "stale", expectedRevision: 1 }),
        { status: 409 },
      );
      const ticketGet = await fetch(`${base}/tickets/${ticket.id}`);
      assert.equal(ticketGet.headers.get("etag"), '"r2"');
      assert.equal((await client.getTicket(projectId, ticket.id)).ticket.body, "details");
    } finally {
      await foreground.close();
    }
  });
});

test("recreating a deleted project stores blobs in the new project directory", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "ws");
    await mkdir(ws);
    const foreground = await startForegroundEngine({ dataDir: join(dir, "home"), port: 0 });
    try {
      const { projects } = foreground.engine;
      const { projectsDir } = foreground.layout;
      const projectImage = (projectId: string, marker: number) => {
        const data = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, marker]);
        const projected: unknown = projects.conversationBlobs(projectId).project({
          type: "image",
          mimeType: "image/png",
          data: data.toString("base64"),
        });
        return { blobId: (projected as { blobId: string }).blobId, data };
      };

      const first = await projects.create({ title: "Blobs", workspaces: [ws] });
      const [oldStorage] = await readdir(projectsDir);
      projectImage(first.id, 1);
      await projects.delete(first.id);

      const second = await projects.create({ title: "Blobs", workspaces: [ws] });
      assert.equal(second.id, first.id);
      const [newStorage] = await readdir(projectsDir);
      assert.notEqual(newStorage, oldStorage);
      assert.ok(newStorage !== undefined);

      const { blobId, data } = projectImage(second.id, 2);
      assert.deepEqual(await readdir(projectsDir), [newStorage]);
      assert.deepEqual(await readdir(join(projectsDir, newStorage, "blobs")), [blobId]);
      assert.deepEqual((await projects.readBlob(second.id, blobId)).data, data);
    } finally {
      await foreground.close();
    }
  });
});

test("partial role PATCH keeps other roles, and project blobs validate IDs and cache immutably", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "ws");
    await mkdir(ws);
    const foreground = await startForegroundEngine({ dataDir: join(dir, "home"), port: 0 });
    try {
      const client = new EeveeClient({ baseUrl: foreground.url });
      const projectId = (await client.createProject({ workspaces: [ws] })).project.id;
      const worker = { provider: "p", modelId: "worker-model" };
      const router = { provider: "p", modelId: "router-model" };
      await client.patchSettings({ models: { worker } });
      const saved = await client.patchSettings({ models: { router } });
      assert.deepEqual(saved.models?.worker, worker);
      assert.deepEqual(saved.models?.router, router);

      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
      const projected: unknown = foreground.engine.projects.conversationBlobs(projectId).project({
        type: "image",
        mimeType: "image/png",
        data: bytes.toString("base64"),
      });
      assert.ok(typeof projected === "object" && projected !== null);
      const { blobId, blobUrl } = projected as { blobId: string; blobUrl: string };
      const blob = await fetch(`${foreground.url}${blobUrl}`);
      assert.equal(blob.status, 200);
      assert.equal(blob.headers.get("content-type"), "image/png");
      assert.equal(blob.headers.get("cache-control"), "private, max-age=31536000, immutable");
      assert.deepEqual(Buffer.from(await blob.arrayBuffer()), bytes);
      const blobs = `${foreground.url}/api/projects/${projectId}/blobs`;
      for (const id of ["abc", blobId.toUpperCase(), "..%2F..%2Fstore.sqlite"]) {
        assert.equal((await fetch(`${blobs}/${id}`)).status, 400, id);
      }
      assert.equal((await fetch(`${blobs}/${"0".repeat(64)}`)).status, 404);
      assert.equal(
        (await fetch(`${foreground.url}/api/projects/missing/blobs/${blobId}`)).status,
        404,
      );
    } finally {
      await foreground.close();
    }
  });
});
