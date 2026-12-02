import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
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
  fauxToolCall,
  type Message,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { bool, obj } from "@earendil-works/pi-schema";
import {
  ApiErrorSchema,
  ConversationViewPayloadSchema,
  CreateProjectResponseSchema,
  DeleteTicketResponseSchema,
  GetProjectResponseSchema,
  HealthResponseSchema,
  ListProjectsResponseSchema,
  ListProjectTasksResponseSchema,
  OkResponseSchema,
  ProjectStateSchema,
  parseWithSchema,
  ReadinessReportSchema,
  SystemDiagnosticsResponseSchema,
  TicketViewResponseSchema,
} from "@eevee/protocol";
import {
  type ConversationStreamEvent,
  EeveeApiError,
  EeveeClient,
  type ProjectStateStreamEvent,
} from "@eevee/protocol/client";
import { decodeCursor, encodeCursor } from "../src/cursor.ts";
import { RouteTrie, route } from "../src/http-io.ts";
import {
  connectLocalEngine,
  Engine,
  EngineError,
  EngineStore,
  ensureAuthToken,
  readAuthToken,
  readEngineState,
  removeEngineState,
  startEngineHttpServer,
  startForegroundEngine,
  verifyBearerToken,
  writeEngineState,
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

test("auth helpers manage 0o600 token, timing-safe bearer verification, state PID guard, and local connection", async () => {
  await withTempDir(async (dir) => {
    const tokenFile = join(dir, "engine.token");
    const token1 = await ensureAuthToken(tokenFile);
    assert.equal(token1.length, 64);
    const token2 = await ensureAuthToken(tokenFile);
    assert.equal(token2, token1);
    assert.equal(await readAuthToken(tokenFile), token1);

    if (process.platform !== "win32") {
      const info = await stat(tokenFile);
      assert.equal(info.mode & 0o777, 0o600);
    }

    assert.equal(verifyBearerToken(`Bearer ${token1}`, token1), true);
    assert.equal(verifyBearerToken(`bearer  ${token1}`, token1), true);
    assert.equal(verifyBearerToken(`Basic ${token1}`, token1), false);
    assert.equal(verifyBearerToken(`Bearer ${token1.slice(0, -1)}x`, token1), false);
    assert.equal(verifyBearerToken(undefined, token1), false);

    const stateFile = join(dir, "engine.json");
    const state = {
      pid: 99999,
      host: "127.0.0.1",
      port: 4173,
      url: "http://127.0.0.1:4173",
      protocolVersion: 1,
      engineVersion: "0.0.1",
      startedAt: 1000,
    };
    await writeEngineState(stateFile, state);
    assert.deepEqual(await readEngineState(stateFile), state);

    await removeEngineState(stateFile, 11111);
    assert.deepEqual(await readEngineState(stateFile), state);

    const local = await connectLocalEngine({ EEVEE_HOME: dir });
    assert.equal(local.url, state.url);
    assert.equal(local.token, token1);

    const override = await connectLocalEngine({
      EEVEE_HOME: dir,
      EEVEE_URL: "http://127.0.0.1:9999",
      EEVEE_TOKEN: "override-token",
    });
    assert.equal(override.url, "http://127.0.0.1:9999");
    assert.equal(override.token, "override-token");

    await removeEngineState(stateFile, 99999);
    assert.equal(await readEngineState(stateFile), undefined);
  });
});

test("startEngineHttpServer rejects non-127.0.0.1 hosts, enforces bearer auth, and returns 404 for removed legacy routes", async () => {
  await withTempDir(async (dir) => {
    const engine = await Engine.open({ dataDir: dir });
    try {
      for (const badHost of ["0.0.0.0", "::", "localhost", "192.168.1.10"]) {
        await assert.rejects(
          startEngineHttpServer(engine, { host: badHost, port: 0, token: "abc" }),
          /127\.0\.0\.1/,
        );
      }

      await assert.rejects(
        startForegroundEngine({ dataDir: dir, host: "0.0.0.0", port: 0 }),
        /127\.0\.0\.1/,
      );

      const server = await startEngineHttpServer(engine, {
        port: 0,
        token: "secret-token",
        webDistDir: false,
      });
      try {
        const routes: [string, string][] = [
          ["GET", "/health"],
          ["GET", "/ready"],
          ["GET", "/projects"],
          ["POST", "/projects"],
          ["GET", "/projects/summary/stream"],
          ["GET", "/projects/demo"],
          ["GET", "/projects/demo/state"],
          ["GET", "/projects/demo/state/stream"],
          ["GET", "/projects/demo/tasks"],
          ["POST", "/projects/demo/router/messages"],
          ["GET", "/projects/demo/router/stream"],
          ["POST", "/projects/demo/tickets"],
        ];

        for (const [method, path] of routes) {
          const unauth = await fetch(`${server.url}/api${path}`, { method });
          assert.equal(unauth.status, 401, `expected 401 for ${method} ${path} without auth`);
          assert.equal(unauth.headers.get("www-authenticate"), "Bearer");
          const apiErr = parseWithSchema(ApiErrorSchema, await unauth.json());
          assert.equal(apiErr.code, "unauthorized");

          const wrong = await fetch(`${server.url}/api${path}`, {
            method,
            headers: { Authorization: "Bearer wrong-token" },
          });
          assert.equal(wrong.status, 401, `expected 401 for ${method} ${path} with wrong token`);
          parseWithSchema(ApiErrorSchema, await wrong.json());
        }

        const auth = { Authorization: "Bearer secret-token" };
        const removedLegacyRoutes: [string, string][] = [
          ["POST", "/shutdown"],
          ["GET", "/boards/stream"],
          ["GET", "/projects/demo/board"],
          ["GET", "/projects/demo/board/stream"],
          ["POST", "/projects/demo/conversations/router/messages"],
          ["GET", "/projects/demo/conversations/router/entries"],
          ["POST", "/projects/demo/conversations/router/interrupt"],
          ["POST", "/projects/demo/conversations/router/retry"],
          ["POST", "/projects/demo/conversations/router/compact"],
          ["GET", "/projects/demo/conversations/router/stream"],
          ["POST", "/projects/demo/questions/q1/answer"],
          ["POST", "/projects/demo/workers"],
          ["PATCH", "/projects/demo/workers/worker-a1b2c3"],
          ["GET", "/projects/demo/workers/worker-a1b2c3/tasks"],
          ["GET", "/projects/demo/workers/worker-a1b2c3/tasks/task-1"],
          ["GET", "/projects/demo/workers/worker-a1b2c3/tasks/task-1/stream"],
          ["POST", "/projects/demo/workers/worker-a1b2c3/tasks/task-1/kill"],
        ];
        for (const [method, path] of removedLegacyRoutes) {
          const res = await fetch(`${server.url}/api${path}`, { method, headers: auth });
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
      const client = new EeveeClient({ baseUrl: foreground.url, token: foreground.token });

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

      // Draft ticket create & edit work WITHOUT worker/router model configured
      const draft = await client.createTicket(projectId, {
        title: "Draft without worker",
        body: "v1",
      });
      const ticketId = draft.ticket.ticket.id;
      const edited = await client.editTicket(projectId, ticketId, {
        expectedRevision: 1,
        body: "v2",
      });
      assert.equal(edited.ticket.ticket.revision, 2);

      // Starting the draft ticket is rejected with 412 not_ready and leaves it as draft
      await assert.rejects(
        client.startTicket(projectId, ticketId),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 412 && err.error.code === "not_ready",
      );
      const stateAfterReject = await client.getProjectState(projectId);
      assert.equal(
        stateAfterReject.tickets.find((t) => t.ticket.id === ticketId)?.ticket.status,
        "draft",
      );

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
        client.startTicket(projectId, ticketId),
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

      // startTicket with missing explicit cwd is still rejected with 412 not_ready
      await assert.rejects(
        client.startTicket(projectId, ticketId, { cwd: missingDir }),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 412 && err.error.code === "not_ready",
      );

      const started = await client.startTicket(projectId, ticketId);
      assert.equal(started.ticket.ticket.status, "open");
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
      const client = new EeveeClient({ baseUrl: pendingServer.url, token: pendingServer.token });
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
      const client = new EeveeClient({ baseUrl: failedServer.url, token: failedServer.token });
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
      const auth = { Authorization: `Bearer ${foreground.token}` };
      const client = new EeveeClient({ baseUrl: foreground.url, token: foreground.token });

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
        body: JSON.stringify({ workspaces: [workspace], memory: "x".repeat(2 * 1024 * 1024 + 64) }),
      });
      assert.equal(hugeRes.status, 413);
      assert.equal(parseWithSchema(ApiErrorSchema, await hugeRes.json()).code, "payload_too_large");

      await assert.rejects(
        client.getProject("missing"),
        (error: unknown) => error instanceof EeveeApiError && error.status === 404,
      );
      const stateStreamMissing = await fetch(
        `${foreground.url}/api/projects/missing/state/stream`,
        {
          headers: auth,
        },
      );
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
        client.sendTicketMessage(projectId, "ticket-999999", { text: "hi" }),
        (error: unknown) =>
          error instanceof EeveeApiError &&
          error.status === 404 &&
          error.error.code === "ticket_not_found",
      );
      const ticketStreamMissing = await fetch(
        `${foreground.url}/api/projects/${projectId}/tickets/ticket-999999/stream`,
        { headers: auth },
      );
      assert.equal(ticketStreamMissing.status, 404);
      parseWithSchema(ApiErrorSchema, await ticketStreamMissing.json());

      const draft = await client.createTicket(projectId, { title: "Temp" });
      const ticketId = draft.ticket.ticket.id;

      // Draft has no conversation yet -> stream and send return 409 invalid_action
      await assert.rejects(
        client.sendTicketMessage(projectId, ticketId, { text: "too early" }),
        (error: unknown) =>
          error instanceof EeveeApiError &&
          error.status === 409 &&
          error.error.code === "invalid_action",
      );
      const draftStreamRes = await fetch(
        `${foreground.url}/api/projects/${projectId}/tickets/${ticketId}/stream`,
        { headers: auth },
      );
      assert.equal(draftStreamRes.status, 409);
      assert.equal(
        parseWithSchema(ApiErrorSchema, await draftStreamRes.json()).code,
        "invalid_action",
      );

      await client.startTicket(projectId, ticketId);
      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        return state.tickets.find((t) => t.ticket.id === ticketId)?.activity === "idle";
      }, "ticket to settle idle");

      await client.acceptTicket(projectId, ticketId, { note: "done" });
      await assert.rejects(
        client.sendTicketMessage(projectId, ticketId, { text: "too late" }),
        (error: unknown) =>
          error instanceof EeveeApiError &&
          error.status === 409 &&
          error.error.code === "invalid_action",
      );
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
      const client = new EeveeClient({ baseUrl: first.url, token: first.token });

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
      const dupEvents: ProjectStateStreamEvent[] = [];
      const dupLoop = (async () => {
        for await (const evt of client.streamProjectState(dup.project.id)) {
          dupEvents.push(evt);
        }
      })();
      await waitFor(() => dupEvents.length >= 1, "initial state for dup project");
      assert.equal(dupEvents[0]?.type, "state");
      await client.deleteProject(dup.project.id);
      await dupLoop;
      const lastDupEvt = dupEvents.at(-1);
      assert.deepEqual(lastDupEvt, { type: "removed", projectId: dup.project.id });

      const stateAbort = new AbortController();
      const convAbort = new AbortController();
      const stateEvents: ProjectStateStreamEvent[] = [];
      const convEvents: ConversationStreamEvent[] = [];

      const stateLoop = (async () => {
        for await (const evt of client.streamProjectState(projectId, {
          signal: stateAbort.signal,
        })) {
          stateEvents.push(evt);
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

      const ticketResp = await client.createTicket(projectId, {
        title: "Help out",
        body: "helper job",
      });
      ticketId = ticketResp.ticket.ticket.id;
      await client.startTicket(projectId, ticketId);

      await waitFor(() => {
        const hasRouterFinal = convEvents.some(
          (evt) =>
            (evt.type === "snapshot" || evt.type === "patch") &&
            JSON.stringify(evt.view.entries).includes("all work complete"),
        );
        const hasIdleTicket = stateEvents.some(
          (evt) =>
            evt.type === "state" &&
            evt.state.tickets.some(
              (t) =>
                t.ticket.id === ticketId && t.ticket.status === "open" && t.activity === "idle",
            ),
        );
        return hasRouterFinal && hasIdleTicket;
      }, "SSE conversation and state updates");

      const state = await client.getProjectState(projectId);
      parseWithSchema(ProjectStateSchema, state);
      assert.equal(state.projectId, projectId);
      assert.equal(state.tickets.length, 1);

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
      const client = new EeveeClient({ baseUrl: reopened.url, token: reopened.token });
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
      assert.equal(stateAfterReopen.tickets[0]?.ticket.id, ticketId);
      assert.equal(stateAfterReopen.tickets[0]?.ticket.title, "Help out");
      assert.equal(stateAfterReopen.tickets[0]?.activity, "idle");
    } finally {
      await reopened.close();
    }
  });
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
      token: "trie-http-token",
      webDistDir: false,
    });
    try {
      const headers = { Authorization: "Bearer trie-http-token" };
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
      token: "store-err-token",
      webDistDir: false,
    });
    try {
      const client = new EeveeClient({ baseUrl: server.url, token: "store-err-token" });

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

test("GET /projects/:projectId/tasks aggregates across tickets, sorts deterministically, and preserves active tasks under limit", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    const quickCmd = "echo done";
    const holdCmd = "echo holding && sleep 60";

    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("run-finished-1") || text.includes("run-finished-2")) {
          return fauxAssistantMessage(
            [fauxToolCall("bash", { command: quickCmd, background: true })],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("run-active")) {
          return fauxAssistantMessage(
            [fauxToolCall("bash", { command: holdCmd, background: true })],
            { stopReason: "toolUse" },
          );
        }
      }
      if (last?.role === "toolResult") {
        return fauxAssistantMessage("done-step");
      }
      return fauxAssistantMessage("ack");
    };
    faux.setResponses(Array.from({ length: 60 }, () => brain));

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
      const client = new EeveeClient({ baseUrl: foreground.url, token: foreground.token });
      const projectId = (await client.createProject({ workspaces: [ws], title: "ProjectTasks" }))
        .project.id;

      const t1 = (await client.createTicket(projectId, { title: "Alpha" })).ticket.ticket.id;
      const t2 = (await client.createTicket(projectId, { title: "Beta" })).ticket.ticket.id;
      await client.startTicket(projectId, t1);
      await client.startTicket(projectId, t2);
      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        return state.tickets.length === 2 && state.tickets.every((v) => v.activity === "idle");
      }, "both tickets alpha and beta idle");

      await client.sendTicketMessage(projectId, t1, { text: "run-finished-1" });
      await waitFor(async () => {
        const res = await client.listTicketTasks(projectId, t1, { status: "finished" });
        return res.tasks.length >= 1;
      }, "alpha finished task-1");

      await client.sendTicketMessage(projectId, t2, { text: "run-finished-2" });
      await waitFor(async () => {
        const res = await client.listTicketTasks(projectId, t2, { status: "finished" });
        return res.tasks.length >= 1;
      }, "beta finished task-1");

      await client.sendTicketMessage(projectId, t1, { text: "run-active" });
      await client.sendTicketMessage(projectId, t2, { text: "run-active" });
      await waitFor(async () => {
        const res = await client.listProjectTasks(projectId, { status: "active" });
        return res.tasks.length === 2;
      }, "2 active tasks across alpha and beta");

      const all = await client.listProjectTasks(projectId);
      parseWithSchema(ListProjectTasksResponseSchema, all);
      assert.equal(all.tasks.length, 4);

      const activeOnly = await client.listProjectTasks(projectId, { status: "active" });
      assert.equal(activeOnly.tasks.length, 2);
      assert.deepEqual(activeOnly.tasks.map((t) => t.ticketId).sort(), [t1, t2].sort());

      const finishedOnly = await client.listProjectTasks(projectId, { status: "finished" });
      assert.equal(finishedOnly.tasks.length, 2);

      const sortedCheck = [...finishedOnly.tasks].sort((a, b) => {
        if (a.startedAt !== b.startedAt) return a.startedAt - b.startedAt;
        if (a.ticketId !== b.ticketId) return a.ticketId < b.ticketId ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      assert.deepEqual(finishedOnly.tasks, sortedCheck);

      const limitedAll = await client.listProjectTasks(projectId, { status: "all", limit: 1 });
      assert.equal(limitedAll.tasks.length, 3);
      const taskIdentity = (t: (typeof limitedAll.tasks)[number]) => ({
        ticketId: t.ticketId,
        id: t.id,
        status: t.status,
      });
      assert.deepEqual(
        limitedAll.tasks.slice(0, 2).map(taskIdentity),
        activeOnly.tasks.map(taskIdentity),
      );
      assert.deepEqual(limitedAll.tasks.slice(2), finishedOnly.tasks.slice(-1));

      const limitedActive = await client.listProjectTasks(projectId, {
        status: "active",
        limit: 1,
      });
      assert.equal(limitedActive.tasks.length, 1);

      await assert.rejects(
        client.listProjectTasks(projectId, { limit: 0 }),
        (err: unknown) => err instanceof EeveeApiError && err.status === 400,
      );
      await assert.rejects(
        client.listProjectTasks("missing-project"),
        (err: unknown) => err instanceof EeveeApiError && err.status === 404,
      );
    } finally {
      await foreground.close();
    }
  });
});

test("HTTP Ticket REST lifecycle supports create/edit with revision_conflict & todoOps, delete, start, send, compact, accept, cancel, and fork", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const faux = fauxProvider({ models: [{ id: MODEL_ID }, { id: "faux-2" }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses(Array.from({ length: 30 }, () => () => fauxAssistantMessage("ack")));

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
      const client = new EeveeClient({ baseUrl: foreground.url, token: foreground.token });
      const projectId = (await client.createProject({ workspaces: [ws], title: "TicketsHTTP" }))
        .project.id;

      // Create draft ticket with initial todos
      const createdDraft1 = await client.createTicket(projectId, {
        title: "Draft One",
        body: "Initial spec body",
        todos: [{ content: "Step A", status: "pending" }],
      });
      parseWithSchema(TicketViewResponseSchema, createdDraft1);
      assert.equal(createdDraft1.ticket.ticket.status, "draft");
      assert.equal(createdDraft1.ticket.displayStatus, "draft");
      assert.equal(createdDraft1.ticket.ticket.revision, 1);
      const todoA = createdDraft1.ticket.ticket.todos[0];
      assert.ok(todoA !== undefined);
      assert.match(todoA.id, /^todo-[a-z0-9]{6}$/);

      // Edit with item-level todoOps (add, update, move)
      const edited1 = await client.editTicket(projectId, createdDraft1.ticket.ticket.id, {
        expectedRevision: 1,
        title: "Draft One Refined",
        body: "Refined spec body",
        todoOps: [
          { op: "update", id: todoA.id, status: "completed" },
          { op: "add", content: "Step B", status: "in_progress" },
          { op: "move", id: todoA.id, index: 1 },
        ],
        note: "Draft note",
      });
      parseWithSchema(TicketViewResponseSchema, edited1);
      assert.equal(edited1.ticket.ticket.revision, 2);
      assert.equal(edited1.ticket.ticket.title, "Draft One Refined");
      assert.equal(edited1.ticket.ticket.body, "Refined spec body");
      assert.equal(edited1.ticket.ticket.note, "Draft note");
      assert.deepEqual(
        edited1.ticket.ticket.todos.map((t) => [t.content, t.status]),
        [
          ["Step B", "in_progress"],
          ["Step A", "completed"],
        ],
      );

      // Stale expectedRevision returns 409 revision_conflict
      await assert.rejects(
        client.editTicket(projectId, createdDraft1.ticket.ticket.id, {
          expectedRevision: 1,
          body: "stale overwrite",
        }),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 409 &&
          err.error.code === "revision_conflict",
      );

      // Clear note and remove todoA
      const edited2 = await client.editTicket(projectId, createdDraft1.ticket.ticket.id, {
        expectedRevision: 2,
        note: null,
        todoOps: [{ op: "remove", id: todoA.id }],
      });
      assert.equal(edited2.ticket.ticket.revision, 3);
      assert.equal(edited2.ticket.ticket.note, undefined);
      assert.equal(edited2.ticket.ticket.todos.length, 1);

      // Delete draft succeeds; second delete returns 404 ticket_not_found
      const deletedDraft1 = await client.deleteTicket(projectId, createdDraft1.ticket.ticket.id);
      parseWithSchema(DeleteTicketResponseSchema, deletedDraft1);
      assert.equal(deletedDraft1.ok, true);
      assert.equal(deletedDraft1.id, createdDraft1.ticket.ticket.id);

      await assert.rejects(
        client.deleteTicket(projectId, createdDraft1.ticket.ticket.id),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 404 &&
          err.error.code === "ticket_not_found",
      );

      // Create second ticket, start it, edit while open (notifies Worker), send message with model override, compact, accept, fork
      const createdDraft2 = await client.createTicket(projectId, {
        title: "Executable Ticket",
        body: "v1 requirements",
      });
      const tid2 = createdDraft2.ticket.ticket.id;

      const started = await client.startTicket(projectId, tid2, { prompt: "begin work" });
      parseWithSchema(TicketViewResponseSchema, started);
      assert.equal(started.ticket.ticket.status, "open");
      assert.ok(started.ticket.ticket.execution !== undefined);

      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        return state.tickets.find((t) => t.ticket.id === tid2)?.activity === "idle";
      }, "ticket 2 initial turn idle");

      // Deleting an open ticket is rejected with 409 invalid_action
      await assert.rejects(
        client.deleteTicket(projectId, tid2),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 409 && err.error.code === "invalid_action",
      );

      // Edit open ticket -> notifies worker via eevee.notice
      const openRev = (await client.getProjectState(projectId)).tickets.find(
        (t) => t.ticket.id === tid2,
      )?.ticket.revision;
      assert.ok(openRev !== undefined);
      const editedOpen = await client.editTicket(projectId, tid2, {
        expectedRevision: openRev,
        body: "v2 updated requirements",
      });
      assert.equal(editedOpen.ticket.ticket.body, "v2 updated requirements");

      const ticketEntries = await client.listTicketEntries(projectId, tid2, { limit: 100 });
      assert.ok(
        ticketEntries.entries.some(
          (entry) =>
            entry.kind === "eevee.notice" &&
            JSON.stringify(entry.data).includes('"type":"ticket_updated"'),
        ),
      );

      // Send message to open ticket with explicit model override
      const sentTicket = await client.sendTicketMessage(projectId, tid2, {
        text: "follow up with faux-2",
        model: { provider: faux.provider.id, modelId: "faux-2", thinkingLevel: "low" },
      });
      assert.equal(sentTicket.ticket.ticket.execution?.model?.modelId, "faux-2");
      assert.equal(sentTicket.ticket.ticket.execution?.model?.thinkingLevel, "low");

      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        return state.tickets.find((t) => t.ticket.id === tid2)?.activity === "idle";
      }, "ticket 2 follow-up turn idle");

      // Stream ticket conversation
      const ticketStreamAbort = new AbortController();
      let sawTicketSnapshot = false;
      for await (const evt of client.streamTicket(projectId, tid2, {
        signal: ticketStreamAbort.signal,
      })) {
        if (evt.type === "snapshot") {
          sawTicketSnapshot = true;
          ticketStreamAbort.abort();
        }
      }
      assert.equal(sawTicketSnapshot, true);

      // Compact both router and open ticket
      assert.deepEqual(await client.compactRouter(projectId), { ok: true });
      assert.deepEqual(await client.compactTicket(projectId, tid2), { ok: true });

      // Accept ticket -> status done
      const accepted = await client.acceptTicket(projectId, tid2, {
        note: "Completed via HTTP",
      });
      assert.equal(accepted.ticket.ticket.status, "done");
      assert.equal(accepted.ticket.ticket.note, "Completed via HTTP");
      assert.ok(accepted.ticket.ticket.closedAt !== undefined);

      // Closing again returns 409 invalid_action
      await assert.rejects(
        client.cancelTicket(projectId, tid2, { note: "too late" }),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 409 && err.error.code === "invalid_action",
      );

      // Fork closed ticket -> creates new draft referencing sourceTicketId
      const forked = await client.forkTicket(projectId, tid2);
      parseWithSchema(TicketViewResponseSchema, forked);
      assert.equal(forked.ticket.ticket.status, "draft");
      assert.equal(forked.ticket.ticket.sourceTicketId, tid2);
      assert.notEqual(forked.ticket.ticket.id, tid2);
    } finally {
      await foreground.close();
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
        token: foreground.token,
      });
      const created = await client.createProject({ title: "P1", workspaces: [workspace] });
      const projectId = created.project.id;
      const coldProject = await client.createProject({ title: "Cold", workspaces: [workspace] });

      const diagBeforeOpen = await client.getDiagnostics();
      parseWithSchema(SystemDiagnosticsResponseSchema, diagBeforeOpen);
      const coldStat = diagBeforeOpen.projects.find((p) => p.id === coldProject.project.id);
      assert.equal(coldStat?.state, "hibernated");
      assert.equal(coldStat?.activeTickets, 0);
      assert.equal(coldStat?.totalTickets, 0);
      assert.equal(coldStat?.pendingInbox, 0);
      assert.equal(coldStat?.dreamerRunning, false);

      const ticket = await client.createTicket(projectId, { title: "Work item" });
      await client.startTicket(projectId, ticket.ticket.ticket.id);
      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        return state.tickets[0]?.activity === "idle";
      }, "ticket to settle idle");

      const handle = await foreground.engine.openProject(projectId);
      await handle.inbox.create(
        { kind: "review", ticketId: ticket.ticket.ticket.id, summary: "Review me" },
        BACKGROUND_CONTEXT,
      );

      const diagActive = await client.getDiagnostics();
      parseWithSchema(SystemDiagnosticsResponseSchema, diagActive);
      const p1Active = diagActive.projects.find((p) => p.id === projectId);
      assert.equal(p1Active?.state, "active");
      assert.equal(p1Active?.activeTickets, 1);
      assert.equal(p1Active?.totalTickets, 1);
      assert.equal(p1Active?.pendingInbox, 1);

      await client.cancelTicket(projectId, ticket.ticket.ticket.id, { note: "cancelled" });

      const patchedInstructions = await client.patchSettings({
        routerInstructions: "Prefer concise bullet answers.",
      });
      assert.equal(patchedInstructions.routerInstructions, "Prefer concise bullet answers.");

      const patchedConfigSlice = await client.patchSettings({
        maxActiveWorkers: 5,
        models: {
          router: { provider: faux.provider.id, modelId: MODEL_ID },
          worker: null,
        },
        tools: { worker: { powershell: true } },
        merge: false,
      });
      assert.equal(patchedConfigSlice.maxActiveWorkers, 5);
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
        env: { EEVEE_TEST_ENV: "42" },
        instructions: "Project-specific Router rule",
      });
      assert.deepEqual(updatedProject.project.env, { EEVEE_TEST_ENV: "42" });
      assert.equal(updatedProject.project.instructions, "Project-specific Router rule");
      const clearedProject = await client.updateProject(projectId, {
        env: null,
        instructions: null,
      });
      assert.equal(clearedProject.project.env, undefined);
      assert.equal(clearedProject.project.instructions, undefined);

      const diagAfterCancel = await client.getDiagnostics();
      assert.ok(diagAfterCancel.uptimeMs >= 0);
      const p1Diag = diagAfterCancel.projects.find((p) => p.id === projectId);
      assert.ok(p1Diag);
      assert.equal(p1Diag.state, "active");
      assert.equal(p1Diag.activeTickets, 0);
      assert.equal(p1Diag.totalTickets, 1);
      assert.equal(p1Diag.pendingInbox, 0);
      assert.equal(p1Diag.dreamerRunning, false);

      const badExport = await fetch(`${foreground.url}/api/config/export?includeSecrets=maybe`, {
        headers: { Authorization: `Bearer ${foreground.token}` },
      });
      assert.equal(badExport.status, 400);

      const badMemBefore = await fetch(
        `${foreground.url}/api/projects/${encodeURIComponent(projectId)}/memory/search?q=hi&before=abc`,
        { headers: { Authorization: `Bearer ${foreground.token}` } },
      );
      assert.equal(badMemBefore.status, 400);

      const badMemLimit = await fetch(
        `${foreground.url}/api/projects/${encodeURIComponent(projectId)}/memory/search?q=hi&limit=0`,
        { headers: { Authorization: `Bearer ${foreground.token}` } },
      );
      assert.equal(badMemLimit.status, 400);

      const badAuthMethod = await fetch(`${foreground.url}/api/auth/session`, {
        method: "DELETE",
      });
      assert.equal(badAuthMethod.status, 405);
      assert.equal(badAuthMethod.headers.get("allow"), "GET, POST");
    } finally {
      await foreground.close();
    }
  });
});
