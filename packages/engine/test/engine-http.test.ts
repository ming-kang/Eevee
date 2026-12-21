import assert from "node:assert/strict";
import { chmod, mkdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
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
import {
  API_PREFIX,
  ApiErrorSchema,
  applyProjectChange,
  HealthResponseSchema,
  ListProjectsResponseSchema,
  type NoteId,
  type ProjectId,
  type ProjectState,
  parseWithSchema,
  TicketId,
} from "@eevee/protocol";
import type { ConversationStreamEvent, ProjectEventsStreamEvent } from "@eevee/protocol/client";
import { decodeCursor, encodeCursor } from "../src/cursor.ts";
import { Engine } from "../src/engine.ts";
import { EngineError } from "../src/engine-error.ts";
import { startEngineHttpServer } from "../src/http.ts";
import { RouteTrie, route } from "../src/http-io.ts";
import { startForegroundEngine } from "../src/index.ts";
import { readEnginePid, readEngineState } from "../src/runtime-state.ts";
import {
  apiError,
  createRouterWork,
  lastMessage,
  MODEL_ID,
  messageText,
  TEST_PROJECT_ID,
  waitFor,
  withTempDir,
  withTestEngine,
} from "./helpers.ts";

const ack = () => fauxAssistantMessage("ok");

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

test("startEngineHttpServer binds only to 127.0.0.1 and rejects cross-origin requests", async () => {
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
      const webDistDir = join(dir, "web");
      await mkdir(webDistDir);
      await writeFile(join(webDistDir, "index.html"), "SPA");
      const server = await startEngineHttpServer(engine, { port: 0, webDistDir });
      try {
        const headers = { Accept: "text/html" };
        assert.equal(await (await fetch(`${server.url}/page`, { headers })).text(), "SPA");
        for (const path of ["/api", "/api/health", "/api/v1/projects", "/api/v20/health"]) {
          const legacy = await fetch(`${server.url}${path}`, { headers });
          assert.equal(legacy.status, 400);
          assert.equal(
            parseWithSchema(ApiErrorSchema, await legacy.json()).code,
            "incompatible_protocol",
          );
        }
        const legacyPost = await fetch(`${server.url}/api/projects`, { method: "POST" });
        assert.equal(legacyPost.status, 400);
        assert.match(
          parseWithSchema(ApiErrorSchema, await legacyPost.json()).message,
          /incompatible/i,
        );
        const response = await fetch(`${server.url}${API_PREFIX}/health`);
        assert.equal(response.status, 200);
        assert.equal(parseWithSchema(HealthResponseSchema, await response.json()).pid, process.pid);
        const foreign = await fetch(`${server.url}${API_PREFIX}/projects`, {
          method: "POST",
          headers: { Origin: "https://other.example" },
        });
        assert.equal(foreign.status, 403);
      } finally {
        await server.close();
      }
    } finally {
      await engine.close();
    }
  });
});

test("GET ready and assertReady enforce workspace, router model/auth, worker model/auth, and recovery gates", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    const notADir = join(dir, "not-a-dir.txt");
    const missingDir = join(dir, "does-not-exist");
    await mkdir(ws, { recursive: true });
    await writeFile(notADir, "file", "utf8");
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    faux.setResponses(Array.from({ length: 10 }, () => ack));
    const models = createModels();
    models.setProvider(faux.provider);
    const [fauxModel] = faux.provider.getModels();
    assert.ok(fauxModel);
    models.setProvider(
      createProvider({
        id: "unauth-prov",
        name: "Unauthenticated Provider",
        models: [{ ...fauxModel, id: "unauth-1", provider: "unauth-prov" }],
        api: faux.provider,
        auth: { apiKey: { name: "Key", resolve: async () => undefined } },
      }),
    );
    const notReady = apiError(412, "not_ready");

    await withTestEngine(
      async ({ client, engine }) => {
        for (const [title, workspace] of [
          ["Missing", missingDir],
          ["File", notADir],
        ] as const) {
          await assert.rejects(client.createProject({ workspaces: [workspace], title }), notReady);
        }
        if (process.platform !== "win32" && process.getuid?.() !== 0) {
          const unreadableDir = join(dir, "unreadable");
          await mkdir(unreadableDir, { recursive: true });
          await chmod(unreadableDir, 0o000);
          try {
            await assert.rejects(
              client.createProject({ workspaces: [unreadableDir], title: "Unreadable" }),
              notReady,
            );
          } finally {
            await chmod(unreadableDir, 0o755);
          }
        }
        const projectId = (await client.createProject({ workspaces: [ws], title: "Gates" })).project
          .id;
        await assert.rejects(
          client.updateProject(projectId, { workspaces: [missingDir] }),
          notReady,
        );

        const initialReady = await client.ready();
        assert.equal(initialReady.ready, false);
        assert.ok(initialReady.issues.some((i) => i.area === "router_model"));
        assert.ok(initialReady.issues.some((i) => i.area === "worker_model"));
        await assert.rejects(client.sendRouterMessage(projectId, { text: "hello" }), notReady);

        const work = await createRouterWork(engine, projectId);
        const draft = await work.create({ title: "Draft without worker", body: "v1" });
        const sendDraft = () => work.send(draft.id, { kind: "start", title: "Work" }, "work");
        await assert.rejects(sendDraft(), { code: "not_ready" });

        await client.patchSettings({
          models: { router: { provider: "unauth-prov", modelId: "unauth-1" } },
        });
        const inherited = await client.ready();
        assert.deepEqual(
          inherited.issues.map((issue) => issue.role),
          ["router"],
        );

        await client.patchSettings({
          models: {
            router: { provider: faux.provider.id, modelId: MODEL_ID },
            worker: { provider: "unauth-prov", modelId: "unauth-1" },
          },
        });
        const authReady = await client.ready();
        const workerAuth = authReady.issues.find((issue) => issue.area === "auth");
        assert.equal(workerAuth?.role, "worker");
        assert.equal(workerAuth?.provider, "unauth-prov");
        assert.deepEqual(await client.sendRouterMessage(projectId, { text: "hello router" }), {
          ok: true,
        });
        const handle = await engine.openProject(projectId);
        await handle.root.waitForIdle(BACKGROUND_CONTEXT);
        await assert.rejects(sendDraft(), { code: "not_ready" });

        await client.patchSettings({
          models: {
            router: { provider: "unauth-prov", modelId: "unauth-1" },
            worker: { provider: faux.provider.id, modelId: MODEL_ID },
          },
        });
        const routerAuth = (await client.ready()).issues.find((issue) => issue.area === "auth");
        assert.equal(routerAuth?.role, "router");
        assert.equal(routerAuth?.provider, "unauth-prov");
        await assert.rejects(client.sendRouterMessage(projectId, { text: "not ready" }), notReady);

        await client.patchSettings({
          models: { router: { provider: faux.provider.id, modelId: MODEL_ID } },
        });
        assert.deepEqual(await client.ready(), { ready: true, issues: [] });
        assert.equal((await sendDraft()).ticket.status, "running");
      },
      { dir, dataDir: home, models },
    );

    let releaseRecovery = () => {};
    const recoveryGate = new Promise<void>((resolve) => {
      releaseRecovery = resolve;
    });
    let recoveryStarted = () => {};
    const recoveryStartedPromise = new Promise<void>((resolve) => {
      recoveryStarted = resolve;
    });
    await withTestEngine(
      async ({ client, foreground }) => {
        await recoveryStartedPromise;
        const whilePending = await client.ready();
        assert.equal(whilePending.ready, false);
        assert.ok(whilePending.issues.some((i) => i.area === "engine"));
        releaseRecovery();
        await foreground.recovery;
        assert.deepEqual(await client.ready(), { ready: true, issues: [] });
      },
      {
        dir,
        dataDir: home,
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
      },
    );
  });
});

test("HTTP endpoints satisfy protocol contracts, stream ProjectState and Router SSE", async () => {
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const brain: FauxResponseFactory = (context) => {
    const last = lastMessage(context);
    if (last?.role === "user") {
      const text = messageText(last);
      if (text.includes("start work")) return fauxAssistantMessage("router replied to start work");
      if (text.includes("worker completed helper job"))
        return fauxAssistantMessage("all work complete");
      if (text.includes("helper job")) return fauxAssistantMessage("worker completed helper job");
    }
    return fauxAssistantMessage("acknowledged");
  };
  faux.setResponses(Array.from({ length: 20 }, () => brain));

  await withTestEngine(
    async ({ client, dir, engine }) => {
      const ws1 = join(dir, "workspace-one");
      await mkdir(ws1, { recursive: true });
      assert.equal((await client.health()).pid, process.pid);
      const projectId = (
        await client.createProject({
          workspaces: [ws1],
          title: "My App",
          sharedInstructions: "Prefer concise output",
        })
      ).project.id;
      assert.equal((await client.listProjects()).projects.length, 1);
      assert.equal(
        (await client.getProject(projectId)).project.sharedInstructions,
        "Prefer concise output",
      );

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
          else if (evt.type === "change" && folded !== undefined)
            folded = applyProjectChange(folded, evt.change);
        }
      })();
      const convLoop = (async () => {
        for await (const evt of client.streamRouter(projectId, { signal: convAbort.signal })) {
          convEvents.push(evt);
        }
      })();
      await client.sendRouterMessage(projectId, { text: "start work" });
      const work = await createRouterWork(engine, projectId);
      const ticket = await work.create({ title: "Help out" });
      await work.send(ticket.id, { kind: "start", title: "Helper" }, "helper job");
      const ticketId = ticket.id;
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
      const stateSeqs = stateEvents.flatMap((evt) =>
        evt.type === "change" ? [evt.change.seq] : [],
      );
      assert.deepEqual(
        stateSeqs,
        [...stateSeqs].sort((a, b) => a - b),
      );
      const state = await client.getProjectState(projectId);
      await waitFor(() => (folded?.seq ?? 0) >= state.seq, "event stream catches up");
      assert.ok(folded !== undefined);
      assert.deepEqual(folded.tickets, state.tickets);
      assert.ok(
        stateEvents.some((evt) => evt.type === "change" && evt.change.results.includes(ticketId)),
      );
      stateAbort.abort();
      convAbort.abort();
      await Promise.all([stateLoop, convLoop]);
    },
    { models, faux },
  );
});

test("Notes persist across restarts, workspace previews and write-back stay within their binding, and workspace serve resolves relative assets", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const main = join(dir, "main");
    const extra = join(dir, "extra");
    await Promise.all([mkdir(main), mkdir(extra)]);
    await writeFile(join(extra, "sample.csv"), "name,count\napple,2\n");
    await writeFile(join(extra, "report.html"), "<p>Workspace report</p>");
    await writeFile(join(extra, "report.htm"), "<p>Workspace report</p>");
    await writeFile(join(dir, "outside.md"), "# private fixture");
    if (process.platform !== "win32")
      await symlink(join(dir, "outside.md"), join(extra, "linked.md"));
    const date = "2026-12-11";
    let projectId: ProjectId;
    let noteId: NoteId;
    await withTestEngine(
      async ({ client, url }) => {
        projectId = (await client.createProject({ workspaces: [main, extra], title: "Drafts" }))
          .project.id;
        const empty = await client.getNotes(projectId, date);
        assert.deepEqual(empty, { root: date, notes: [], revision: 0 });
        const text = "- [ ] Outline v1\n  - [x] Part two";
        const added = await client.editNote(projectId, {
          in: date,
          text,
          expectedRevision: empty.revision,
        });
        noteId = added.id;
        assert.deepEqual((await client.getNotes(projectId, date)).notes, [
          { id: noteId, in: date, text },
        ]);
        const updated = await client.editNote(projectId, {
          id: noteId,
          text: "Outline v2",
          todo: "todo",
          expectedRevision: added.revision,
        });
        assert.ok(updated.revision > added.revision);
        assert.equal(updated.id, noteId);
        await assert.rejects(
          client.editNote(projectId, {
            id: noteId,
            text: "stale",
            expectedRevision: added.revision,
          }),
          apiError(409, "conflict"),
        );
        assert.deepEqual(await client.listNoteDates(projectId), {
          dates: [date],
          revision: updated.revision,
        });

        const raw = (path: string) =>
          fetch(
            `${url}${API_PREFIX}/projects/${projectId}/files/raw?workspace=1&relPath=${encodeURIComponent(path)}`,
          );
        const preview = await raw("sample.csv");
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
        const wbWorkspace = join(dir, "wb-workspace");
        const wbReport = join(wbWorkspace, "report");
        await mkdir(wbReport, { recursive: true });
        await writeFile(join(dir, "outside.md"), "outside");
        await writeFile(join(wbWorkspace, "notes.md"), "old");
        if (process.platform !== "win32")
          await symlink(join(dir, "outside.md"), join(wbWorkspace, "escape.md"));
        await writeFile(
          join(wbReport, "index.html"),
          '<script type="module" src="./chart.js"></script>',
        );
        await writeFile(join(wbReport, "chart.js"), "export const number = 21;");
        await writeFile(join(wbWorkspace, "style.css"), "body { color: navy; }");
        const outsideJs = join(dir, "outside.js");
        await writeFile(outsideJs, "outside");
        if (process.platform !== "win32") await symlink(outsideJs, join(wbReport, "escape.js"));

        const { project } = await client.createProject({ workspaces: [wbWorkspace] });
        const wbRaw = (path: string) =>
          `${url}${API_PREFIX}/projects/${project.id}/files/raw?workspace=0&relPath=${encodeURIComponent(path)}`;
        const read = await fetch(wbRaw("notes.md"));
        const mtime = read.headers.get("X-File-Mtime");
        assert.ok(mtime);
        assert.equal(await read.text(), "old");
        const file = { workspace: 0, path: "notes.md" };
        const content = "  实验\n\n";
        const wbUpdated = await client.writeWorkspaceFile(project.id, file, content, {
          expectedMtime: Number(mtime),
        });
        assert.equal(wbUpdated.size, Buffer.byteLength(content));
        assert.equal(await readFile(join(wbWorkspace, "notes.md"), "utf8"), content);
        await writeFile(join(wbWorkspace, "notes.md"), "Worker update");
        await utimes(join(wbWorkspace, "notes.md"), new Date(1000), new Date(1000));
        const put = (
          path: string,
          body: string | Uint8Array<ArrayBuffer>,
          headers?: Record<string, string>,
        ) => fetch(wbRaw(path), { method: "PUT", body, headers: headers ?? {} });
        assert.equal(
          (await put("notes.md", "stale", { "If-Match": `"${wbUpdated.mtimeMs}"` })).status,
          409,
        );
        assert.equal(await readFile(join(wbWorkspace, "notes.md"), "utf8"), "Worker update");
        assert.equal((await put("notes.md", new Uint8Array([255]))).status, 400);
        assert.equal((await put("notes.md", "a".repeat(1024 * 1024 + 1))).status, 413);
        assert.equal((await put("../outside.md", "no")).status, 400);
        assert.equal((await put(".", "no")).status, 400);
        if (process.platform !== "win32") assert.equal((await put("escape.md", "no")).status, 400);
        assert.equal(await readFile(join(dir, "outside.md"), "utf8"), "outside");
        assert.equal((await client.writeWorkspaceFile(project.id, file, "")).size, 0);

        const serve = `${url}${API_PREFIX}/projects/${project.id}/files/serve/0/`;
        const html = await fetch(`${serve}report/index.html`);
        assert.equal(html.status, 200);
        assert.ok(html.url.startsWith(`${serve}~`));
        const csp = html.headers.get("content-security-policy") ?? "";
        assert.match(csp, /sandbox allow-scripts/);
        assert.ok(csp.includes(new URL("../", html.url).href));
        assert.equal(
          (await fetch(`${serve}report/chart.js`, { headers: { Origin: "null" } })).status,
          403,
        );
        assert.match(await html.text(), /\.\/chart\.js/);
        const script = await fetch(new URL("./chart.js", html.url), {
          headers: { Origin: "null" },
        });
        assert.equal(script.headers.get("access-control-allow-origin"), "null");
        assert.equal(script.headers.get("content-type"), "text/javascript");
        assert.equal(await script.text(), "export const number = 21;");
        const css = await fetch(new URL("../style.css", html.url));
        assert.equal(css.headers.get("content-type"), "text/css");
        await css.text();
        assert.equal(
          (await fetch(`${serve}report/chart.js`, { headers: { "Sec-Fetch-Site": "same-site" } }))
            .status,
          403,
        );
        assert.equal((await fetch(`${serve}%2e%2e%2foutside.js`)).status, 400);
        assert.equal((await fetch(`${serve}report`)).status, 400);
        if (process.platform !== "win32")
          assert.equal((await fetch(`${serve}report/escape.js`)).status, 400);
      },
      { dir, dataDir: home, faux: false },
    );

    await withTestEngine(
      async ({ client }) => {
        const { note, root } = await client.getNote(projectId, noteId);
        assert.equal(root, date);
        assert.deepEqual(note, { id: noteId, in: date, text: "Outline v2", todo: "todo" });
        const search = await client.searchNotes(projectId, { query: "outline", todo: "todo" });
        assert.deepEqual(
          search.matches.map((item) => item.id),
          [noteId],
        );
        await client.editNote(projectId, { id: noteId, remove: true });
        await assert.rejects(client.getNote(projectId, noteId), apiError(404, "note_not_found"));
        assert.deepEqual((await client.getNotes(projectId, date)).notes, []);
        assert.deepEqual((await client.searchNotes(projectId, { query: "outline" })).matches, []);
      },
      { dir, dataDir: home, faux: false },
    );
  });
});

test("failed and stopped Workers reject messages, and new delegations preserve their transcripts", async () => {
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
  await withTestEngine(
    async ({ client, dir, engine }) => {
      const ws = join(dir, "workspace");
      await mkdir(ws);
      const projectId = (await client.createProject({ workspaces: [ws], title: "Worker status" }))
        .project.id;
      const work = await createRouterWork(engine, projectId);
      const draft = await work.create({ title: "Flaky" });
      const ticket = async () => (await client.getTicket(projectId, draft.id)).ticket;
      const routerText = async () =>
        JSON.stringify(
          (await client.listRouterEntries(projectId)).entries.flatMap((entry) => entry.model ?? []),
        );
      const failed = await work.send(
        draft.id,
        { kind: "start", title: "First attempt" },
        "first attempt",
      );
      await waitFor(async () => (await ticket()).status === "failed", "Ticket failure");
      assert.equal((await client.getProjectState(projectId)).questions.length, 0);
      assert.ok((await ticket()).workers.at(-1)?.failure);
      await waitFor(
        async () => (await routerText()).includes("worker fixture failure"),
        "Router receives the failure notice",
      );
      await assert.rejects(
        work.send(draft.id, { kind: "send", workerId: failed.workerId }, "cannot resume failure"),
        { code: "ticket_busy" },
      );

      const recovered = await work.send(
        draft.id,
        { kind: "start", title: "Recovered attempt" },
        "follow up",
      );
      assert.notEqual(recovered.workerId, failed.workerId);
      await waitFor(async () => (await ticket()).status === "review", "new Worker report");
      assert.equal(
        (await client.getTicketResult(projectId, draft.id, recovered.workerId)).result.text,
        "recovered report",
      );
      const failedTranscript = JSON.stringify(
        (await client.listWorkerEntries(projectId, draft.id, failed.workerId)).entries,
      );
      assert.match(failedTranscript, /first attempt/);
      assert.doesNotMatch(failedTranscript, /recovered report/);
      const recoveredTranscript = JSON.stringify(
        (await client.listWorkerEntries(projectId, draft.id, recovered.workerId)).entries,
      );
      assert.match(recoveredTranscript, /follow up/);
      assert.match(recoveredTranscript, /recovered report/);
      assert.doesNotMatch(recoveredTranscript, /first attempt/);
      await waitFor(
        async () => (await routerText()).includes("recovered report"),
        "Router receives the new Worker report",
      );
      assert.doesNotMatch(await routerText(), /first attempt/);

      const interrupted = await work.send(
        draft.id,
        { kind: "start", title: "Interruptible attempt" },
        "interrupt me",
      );
      await waitFor(() => entered, "interruptible Worker turn");
      assert.equal(
        (
          await client.stopTicket(projectId, draft.id, {
            status: "stopped",
            workerId: interrupted.workerId,
          })
        ).ticket.status,
        "stopping",
      );
      await waitFor(
        async () =>
          (await ticket()).workers.find((worker) => worker.id === interrupted.workerId)?.status ===
          "stopped",
        "Worker stopped",
      );
      await assert.rejects(
        work.send(draft.id, { kind: "send", workerId: interrupted.workerId }, "cannot resume stop"),
        { code: "ticket_busy" },
      );
      const afterStop = await work.send(
        draft.id,
        { kind: "start", title: "Post-stop attempt" },
        "after stop",
      );
      assert.notEqual(afterStop.workerId, interrupted.workerId);
      await waitFor(
        async () => (await ticket()).status === "review",
        "report from a new Worker after stop",
      );
      assert.equal(
        (await client.getTicketResult(projectId, draft.id, afterStop.workerId)).result.text,
        "post-stop report",
      );
      assert.equal((await client.getProjectState(projectId)).questions.length, 0);
    },
    { responseFactory: brain },
  );
});

test("HTTP validation, compaction no-op, builtin profiles, requestId dedupe, ticket revisions, and blobs share one engine", async () => {
  const model = { provider: "faux", modelId: MODEL_ID };
  await withTestEngine(
    async ({ client, engine, url, dir }) => {
      const ws = join(dir, "ws");
      await mkdir(ws);
      const badJson = await fetch(`${url}${API_PREFIX}/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{bad",
      });
      assert.equal(badJson.status, 400);
      parseWithSchema(ApiErrorSchema, await badJson.json());
      const badSchema = await fetch(`${url}${API_PREFIX}/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaces: [] }),
      });
      assert.equal(badSchema.status, 400);
      await assert.rejects(client.getProject(TEST_PROJECT_ID), apiError(404));
      const missingEvents = await fetch(`${url}${API_PREFIX}/projects/${TEST_PROJECT_ID}/events`);
      assert.equal(missingEvents.status, 404);
      parseWithSchema(ApiErrorSchema, await missingEvents.json());

      const projectId = (await client.createProject({ workspaces: [ws], title: "Shared" })).project
        .id;
      for (const query of ["from=0", "min=10&max=5"]) {
        const res = await fetch(`${url}${API_PREFIX}/projects/${projectId}/router/stream?${query}`);
        assert.equal(res.status, 400, query);
      }
      await assert.rejects(
        client.getTicket(projectId, TicketId.from(99999999)),
        apiError(404, "ticket_not_found"),
      );

      const compacted = await client.compactRouter(projectId);
      assert.equal(compacted.ok, true);
      assert.equal(compacted.compacted, false);
      assert.match(compacted.reason ?? "", /nothing|not enough/i);
      await client.patchSettings({ models: { router: model } });
      assert.deepEqual(
        (await client.getModelProfiles()).profiles.map((p) => [p.id, p.model]),
        [
          ["Quick", model],
          ["Balanced", model],
          ["Precise", model],
        ],
      );
      const work = await createRouterWork(engine, projectId);
      const draft = await work.create({ title: "Work", profile: "Balanced" });
      const profiled = await work.send(
        draft.id,
        { kind: "start", title: "Do work", profile: "Balanced" },
        "Do work",
      );
      assert.equal(profiled.ticket.workers[0]?.profile, "Balanced");
      const reasoning = { ...model, modelId: "reasoning" };
      await client.patchSettings({ models: { worker: reasoning } });
      assert.deepEqual(
        (await client.getModelProfiles()).profiles.map((p) => p.model),
        ["low", "medium", "high"].map((thinkingLevel) => ({ ...reasoning, thinkingLevel })),
      );
      await client.putModelProfiles({ profiles: [] });
      await assert.rejects(
        (async () => {
          const ticket = await work.create({ title: "More work", profile: "Balanced" });
          await work.send(
            ticket.id,
            { kind: "start", title: "Do more work", profile: "Balanced" },
            "Do more work",
          );
        })(),
        /Unknown model profile "Balanced"/,
      );
      const dedupeProject = (await client.createProject({ workspaces: [ws], title: "Dedupe" }))
        .project.id;
      const dedupeHandle = await engine.openProject(dedupeProject);
      const routerText = async () =>
        JSON.stringify(await client.listRouterEntries(dedupeProject, { limit: 200 }));
      const first = await client.sendRouterMessage(dedupeProject, {
        text: "idempotent hello",
        requestId: "req-1",
      });
      assert.equal(first.ok, true);
      assert.equal(first.deduplicated, undefined);
      await dedupeHandle.root.waitForIdle(BACKGROUND_CONTEXT);
      const retry = await fetch(`${url}${API_PREFIX}/projects/${dedupeProject}/router/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestId: "req-1", text: "idempotent hello" }),
      });
      assert.equal(retry.status, 200);
      assert.deepEqual(await retry.json(), { ...first, deduplicated: true });
      await assert.rejects(
        client.sendRouterMessage(dedupeProject, {
          text: "different payload",
          requestId: "req-1",
        }),
        apiError(422, "idempotency_mismatch"),
      );
      assert.equal((await routerText()).split("idempotent hello").length - 1, 1);
      const ticket = await work.create({ title: "Ship it" });
      assert.equal(ticket.revision, 1);
      assert.equal(
        (
          await work.update(ticket.id, {
            body: "details",
            expectedRevision: 1,
          })
        ).revision,
        2,
      );
      await assert.rejects(work.update(ticket.id, { body: "stale", expectedRevision: 1 }), {
        code: "revision_conflict",
      });
      const ticketGet = await fetch(
        `${url}${API_PREFIX}/projects/${projectId}/tickets/${ticket.id}`,
      );
      assert.equal(ticketGet.headers.get("etag"), '"r2"');
      assert.equal((await client.getTicket(projectId, ticket.id)).ticket.body, "details");

      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
      const projected: unknown = engine.projects.conversationBlobs(projectId).project({
        type: "image",
        mimeType: "image/png",
        data: bytes.toString("base64"),
      });
      assert.ok(typeof projected === "object" && projected !== null);
      const { blobId: blob2, blobUrl } = projected as { blobId: string; blobUrl: string };
      const blob = await fetch(`${url}${blobUrl}`);
      assert.equal(blob.status, 200);
      assert.equal(blob.headers.get("content-type"), "image/png");
      assert.equal(blob.headers.get("cache-control"), "private, max-age=31536000, immutable");
      assert.deepEqual(Buffer.from(await blob.arrayBuffer()), bytes);
      const blobsBase = `${url}${API_PREFIX}/projects/${projectId}/blobs`;
      for (const id of ["abc", blob2.toUpperCase(), "..%2F..%2Fstore.sqlite"]) {
        assert.equal((await fetch(`${blobsBase}/${id}`)).status, 400, id);
      }
      assert.equal((await fetch(`${blobsBase}/${"0".repeat(64)}`)).status, 404);
      assert.equal(
        (await fetch(`${url}${API_PREFIX}/projects/${TEST_PROJECT_ID}/blobs/${blob2}`)).status,
        404,
      );
    },
    {
      faux: fauxProvider({ models: [{ id: MODEL_ID }, { id: "reasoning", reasoning: true }] }),
      responseFactory: ack,
    },
  );
});

test("HTTP controls: settings patch, project merge and context settings, env validation, and diagnostics shape", async () => {
  await withTestEngine(
    async ({ client, engine, url, dir }) => {
      const ws = join(dir, "workspace");
      const ws2 = join(dir, "workspace2");
      await Promise.all([mkdir(ws), mkdir(ws2)]);
      const projectId = (await client.createProject({ title: "P1", workspaces: [ws] })).project.id;
      const coldProject = await client.createProject({ title: "Cold", workspaces: [ws] });

      const diagBeforeOpen = await client.getDiagnostics();
      const coldStat = diagBeforeOpen.projects.find((p) => p.id === coldProject.project.id);
      assert.deepEqual(
        [
          coldStat?.state,
          coldStat?.runningTickets,
          coldStat?.totalTickets,
          coldStat?.pendingQuestions,
        ],
        ["not_open", undefined, undefined, undefined],
      );

      const work = await createRouterWork(engine, projectId);
      const worker = await work.create({ title: "Work item" });
      await work.send(worker.id, { kind: "start", title: "Work item" }, "Work item");
      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        return state.tickets[0]?.status === "review";
      }, "ticket to settle idle");
      const handle = await engine.openProject(projectId);
      const question = await handle.questions.create(
        { ticketId: worker.id, items: [{ question: "Review me?" }] },
        BACKGROUND_CONTEXT,
      );
      const diagActive = await client.getDiagnostics();
      const p1Active = diagActive.projects.find((p) => p.id === projectId);
      assert.equal(p1Active?.state, "active");
      assert.equal(p1Active?.totalTickets, 1);
      assert.equal(p1Active?.pendingQuestions, 1);
      await client.answerQuestion(projectId, question.id, { answers: ["Proceed."] });

      await client.patchSettings({ routerInstructions: "Prefer concise bullet answers." });
      const patchedSlice = await client.patchSettings({
        backgroundAfterMs: 5,
        models: {
          router: { provider: "faux", modelId: MODEL_ID },
          worker: null,
        },
        tools: { worker: { powershell: true } },
        merge: false,
      });
      assert.equal(patchedSlice.backgroundAfterMs, 5);
      assert.equal(patchedSlice.models?.worker, undefined);
      assert.deepEqual(patchedSlice.models?.router, { provider: "faux", modelId: MODEL_ID });
      assert.equal(patchedSlice.routerInstructions, "Prefer concise bullet answers.");
      const patchedContext = await client.patchSettings({
        models: { router: null },
        routerContextTokens: 360_000,
        workerContextTokens: 320_000,
      });
      assert.equal(patchedContext.models, undefined);
      assert.equal(patchedContext.routerContextTokens, 360_000);
      assert.equal(patchedContext.workerContextTokens, 320_000);
      const clearedRouter = await client.patchSettings({ routerContextTokens: null });
      assert.equal(clearedRouter.routerContextTokens, undefined);
      assert.equal(clearedRouter.workerContextTokens, 320_000);
      const resetWorker = await client.patchSettings({ workerContextTokens: null });
      assert.equal(resetWorker.workerContextTokens, undefined);
      assert.equal(
        (await client.patchSettings({ routerInstructions: null })).routerInstructions,
        undefined,
      );

      const mergeProject = (
        await client.createProject({
          workspaces: [ws2],
          title: "MergeMode",
          tools: { router: { ls: false, read: true }, worker: { bash: false } },
        })
      ).project;
      const merged = await client.updateProject(mergeProject.id, {
        merge: true,
        tools: { router: { grep: true } },
      });
      assert.deepEqual(merged.project.tools, {
        router: { ls: false, read: true, grep: true },
        worker: { bash: false },
      });
      assert.deepEqual(
        (await client.updateProject(mergeProject.id, { tools: { worker: { powershell: true } } }))
          .project.tools,
        { worker: { powershell: true } },
      );
      assert.equal(
        (await client.updateProject(mergeProject.id, { merge: true, tools: null })).project.tools,
        undefined,
      );

      await assert.rejects(
        client.updateProject(projectId, { env: { "123_INVALID": "nope" } }),
        apiError(400),
      );
      const updatedProject = await client.updateProject(projectId, {
        env: { EEVEE_TEST_ENV: "project-env-value-not-for-summaries" },
        routerInstructions: "Project-specific Router rule",
      });
      assert.deepEqual(updatedProject.project.env, {
        EEVEE_TEST_ENV: "project-env-value-not-for-summaries",
      });
      const rawProjects = await fetch(new URL(`${API_PREFIX}/projects`, url));
      const rawList: unknown = await rawProjects.json();
      parseWithSchema(ListProjectsResponseSchema, rawList);
      assert.doesNotMatch(
        JSON.stringify(rawList),
        /"env"|EEVEE_TEST_ENV|project-env-value-not-for-summaries/,
      );
      assert.deepEqual(
        (await client.updateProject(projectId, { env: { BETA: "two" }, merge: true })).project.env,
        { EEVEE_TEST_ENV: "project-env-value-not-for-summaries", BETA: "two" },
      );
      assert.deepEqual(
        (await client.updateProject(projectId, { env: { BETA: "replacement" } })).project.env,
        { BETA: "replacement" },
      );
      const clearedProject = await client.updateProject(projectId, {
        env: null,
        routerInstructions: null,
      });
      assert.equal(clearedProject.project.env, undefined);
      assert.equal(clearedProject.project.routerInstructions, undefined);

      const diagAfter = await client.getDiagnostics();
      assert.equal(diagAfter.projects.find((p) => p.id === projectId)?.pendingQuestions, 0);
      assert.equal(
        (await fetch(`${url}${API_PREFIX}/config/export?includeSecrets=maybe`)).status,
        400,
      );
    },
    { responseFactory: ack },
  );
});

test("Router retries failed and aborted turns and regenerates completed turns without another user entry", async () => {
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const slowFaux = fauxProvider({
    provider: "faux-slow",
    models: [{ id: MODEL_ID }],
    tokensPerSecond: 200,
  });
  const models = createModels();
  models.setProvider(faux.provider);
  models.setProvider(slowFaux.provider);
  const normalSlot = { provider: faux.provider.id, modelId: MODEL_ID };
  const slowSlot = { provider: slowFaux.provider.id, modelId: MODEL_ID };

  await withTestEngine(
    async ({ client, engine, dir }) => {
      const ws = join(dir, "workspace");
      await mkdir(ws);
      for (const mode of ["error", "aborted"] as const) {
        const slow = mode === "aborted";
        const stopReason = mode === "aborted" ? "aborted" : mode;
        await client.patchSettings({ models: { router: slow ? slowSlot : normalSlot } });
        const projectId = (await client.createProject({ workspaces: [ws], title: `Retry-${mode}` }))
          .project.id;
        const project = await engine.openProject(projectId);
        const original = slow
          ? fauxAssistantMessage("interrupted old reply ".repeat(80))
          : fauxAssistantMessage("old reply", {
              stopReason,
              errorMessage: "fixture error",
            });
        let retryMessages: Message[] = [];
        (slow ? slowFaux : faux).setResponses([
          original,
          (context: TranscriptContext) => {
            retryMessages = [...context.messages];
            return fauxAssistantMessage("new reply");
          },
        ]);
        await client.sendRouterMessage(projectId, { text: "Retry this turn" });
        if (slow) {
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
          mode,
        );
        assert.deepEqual(await client.retryRouter(projectId), { ok: true });
        await project.root.waitForIdle(BACKGROUND_CONTEXT);
        assert.deepEqual(
          retryMessages.findLast((message) => message.role === "user")?.content,
          "Retry this turn",
          mode,
        );
        assert.ok(!retryMessages.some((message) => message.role === "assistant"), mode);
        const after = (await client.listRouterEntries(projectId)).entries.flatMap(
          (entry) => entry.model ?? [],
        );
        assert.equal(
          after.filter((message) => message.content === "Retry this turn").length,
          1,
          mode,
        );
        assert.equal(
          after.find((message) => JSON.stringify(message.content)?.includes("new reply"))
            ?.stopReason,
          "stop",
          mode,
        );
      }
    },
    { models, faux, defaultModelSlots: { router: normalSlot, worker: normalSlot } },
  );
});

test("operational logs record lifecycle and runtime events as JSON without sensitive data", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => lines.push(args.map(String).join(" ")));
  const secret = "never-log-api-key-38b6";
  const auth = "Bearer never-log-auth-header-a78d";
  const envValue = "never-log-env-value-612d";
  const failure = `${secret}\n${auth}\n${envValue}`;
  const brain: FauxResponseFactory = (context) => {
    const last = lastMessage(context);
    return last && messageText(last).includes("Fail the Worker")
      ? fauxAssistantMessage("", { stopReason: "error", errorMessage: failure })
      : fauxAssistantMessage("Done");
  };
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const ws = join(dir, "workspace");
      await mkdir(ws);
      const server = await startEngineHttpServer(engine, {
        webDistDir: false,
        directoryPicker: {
          pick: async () => {
            throw new Error(failure);
          },
        },
      });
      try {
        const response = await fetch(
          `${server.url}${API_PREFIX}/fs/pick-directory?secret=${secret}`,
          {
            method: "POST",
            headers: { Authorization: auth },
          },
        );
        assert.equal(response.status, 500);
      } finally {
        await server.close();
      }
      const projectId = (
        await client.createProject({
          workspaces: [ws],
          title: "Logging",
          env: { TEST_SECRET: envValue },
        })
      ).project.id;
      await engine.openProject(projectId);
      await client.compactRouter(projectId);
      const work = await createRouterWork(engine, projectId);
      const start = async (title: string, content: string) => {
        const ticket = await work.create({ title });
        return (await work.send(ticket.id, { kind: "start", title: `Worker: ${title}` }, content))
          .ticket;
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
    },
    { responseFactory: brain },
  );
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
  ]) {
    assert.ok(
      entries.some((entry) => entry.event === event),
      `missing ${event}`,
    );
  }
  const http = entries.find((entry) => entry.event === "http.error");
  assert.equal(http?.status, 500);
  assert.equal(http?.route, "/fs/pick-directory");
});

test("RouteTrie enforces static-before-param precedence regardless of registration order and preserves 405 Allow headers", () => {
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

  const probeMatch = trie.matchPath(["providers", "probe"]);
  assert.ok(probeMatch !== undefined);
  assert.equal(probeMatch.allowHeader, "POST");
  assert.deepEqual(probeMatch.methods.get("POST")?.pattern, ["providers", "probe"]);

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
});

test("decodeCursor enforces strict Cursor shape and rejects invalid payloads", () => {
  const scope = "project:worker";
  assert.deepEqual(decodeCursor(encodeCursor({ after: 42, order: "descending" }, scope), scope), {
    after: 42,
    order: "descending",
  });
  assert.deepEqual(decodeCursor(encodeCursor({ after: 7 }, scope), scope), { after: 7 });
  const scoped = encodeCursor({ after: 9, order: "ascending" }, "project:worker");
  assert.throws(() => decodeCursor(scoped, "project:other"), /another conversation/);
  const unscoped = Buffer.from(JSON.stringify({ after: 7 })).toString("base64url");
  assert.throws(() => decodeCursor(unscoped, scope), /another conversation/);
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
    { after: 1, scope: 1 },
  ];
  const encodedCases = badPayloads.map((payload) => {
    const cursor =
      payload && typeof payload === "object" && !Array.isArray(payload)
        ? { scope, ...payload }
        : payload;
    return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
  });
  encodedCases.push("", "not!base64");
  for (const encoded of encodedCases) {
    assert.throws(
      () => decodeCursor(encoded, scope),
      (err: unknown) => err instanceof EngineError && err.status === 400,
    );
  }
});

test("HTTP maps StoreValidationError to 400 while surfacing genuine SQLite failures as 500", async () => {
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const isInvalid = apiError(400, "invalid_request");
      await assert.rejects(
        client.createProject({ workspaces: ["   "], title: "Valid" }),
        isInvalid,
      );
      const created = await client.createProject({ workspaces: [dir], title: "Good" });
      await assert.rejects(client.updateProject(created.project.id, { title: "   " }), isInvalid);
      engine.store.close();
      const isInternal = apiError(500, "internal_error");
      await assert.rejects(
        client.createProject({ workspaces: [dir], title: "After DB Close" }),
        isInternal,
      );
      await assert.rejects(
        client.updateProject(created.project.id, { title: "After DB Close" }),
        isInternal,
      );
    },
    { faux: false, userHomeDir: null },
  );
});

test("notes move as subtrees, retain backlinks and publish their revision on the project stream", async () => {
  await withTestEngine(async ({ client, dir }) => {
    const {
      project: { id },
    } = await client.createProject({ workspaces: [dir] });
    const stream = client.streamProjectEvents(id, { signal: AbortSignal.timeout(10000) });
    try {
      const first = (await stream.next()).value;
      assert.ok(first?.type === "snapshot");
      assert.equal(first.state.notesRevision, 0);
      const parent = await client.editNote(id, { in: null, text: "Parent" });
      const frame = (await stream.next()).value;
      assert.ok(frame?.type === "change");
      assert.equal(frame.change.notesRevision, parent.revision);
      const child = await client.editNote(id, { in: parent.id, text: "Child" });
      const link = await client.editNote(id, {
        in: null,
        after: null,
        text: `[Child](eevee:${child.id})`,
      });
      assert.deepEqual(
        (await client.getNotes(id, null)).notes.map((note) => note.id),
        [link.id, parent.id, child.id],
      );
      const day = "2024-02-29";
      const moved = await client.editNote(id, { id: parent.id, in: day });
      assert.equal((await client.getProjectState(id)).notesRevision, moved.revision);
      assert.equal((await client.getNote(id, child.id)).root, day);
      assert.deepEqual(
        (await client.getNotes(id, day)).notes.map((note) => note.in),
        [day, parent.id],
      );
      assert.deepEqual(
        (await client.getNoteBacklinks(id, child.id)).notes.map((note) => note.id),
        [link.id],
      );
      await client.editNote(id, { id: link.id, text: "No link" });
      assert.deepEqual(await client.getNoteBacklinks(id, child.id), { notes: [], messages: [] });
      await client.editNote(id, { id: parent.id, remove: true, recursive: true });
      await assert.rejects(client.getNote(id, child.id), apiError(404, "note_not_found"));
    } finally {
      await stream.return(undefined);
    }
  });
});
