import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { chmod, mkdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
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
  extractContentText,
  HealthResponseSchema,
  ListProjectsResponseSchema,
  type ProjectState,
  parseWithSchema,
  routerInputData,
  TicketId,
  type Workspace,
} from "@eevee/protocol";
import {
  type ConversationStreamEvent,
  isApiError,
  type ProjectEventsStreamEvent,
} from "@eevee/protocol/client";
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
        const unmatchedApi = await fetch(`${server.url}/api/unknown`, { headers });
        assert.equal(unmatchedApi.status, 404);
        assert.equal(
          parseWithSchema(ApiErrorSchema, await unmatchedApi.json()).code,
          "route_not_found",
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

test("GET ready and assertReady enforce workspace, router model/auth, and worker model gates", async () => {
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
    const unauthenticated = apiError(412, "provider_unauthenticated");

    await withTestEngine(
      async ({ client, engine }) => {
        await assert.rejects(
          client.createProject({ workspaces: [ws, missingDir, notADir], title: "Unusable" }),
          (error) => {
            assert.ok(isApiError(error, "workspace_missing"));
            assert.equal(error.status, 422);
            assert.deepEqual(error.error.params, { path: missingDir });
            assert.deepEqual(
              error.error.others?.map(({ code, params }) => ({ code, params })),
              [{ code: "workspace_not_directory", params: { path: notADir } }],
            );
            return true;
          },
        );
        if (process.platform !== "win32" && process.getuid?.() !== 0) {
          const unreadableDir = join(dir, "unreadable");
          await mkdir(unreadableDir, { recursive: true });
          await chmod(unreadableDir, 0o000);
          try {
            await assert.rejects(
              client.createProject({ workspaces: [unreadableDir], title: "Unreadable" }),
              apiError(422, "workspace_unreadable"),
            );
          } finally {
            await chmod(unreadableDir, 0o755);
          }
        }
        const projectId = (await client.createProject({ workspaces: [ws], title: "Gates" })).project
          .id;
        await assert.rejects(
          client.updateProject(projectId, {
            workspaces: { revision: 1, roots: [{ path: missingDir }] },
          }),
          apiError(422, "workspace_missing"),
        );

        const initialReady = await client.ready();
        assert.equal(initialReady.ready, false);
        assert.ok(initialReady.issues.some((i) => i.area === "router_model"));
        assert.ok(initialReady.issues.some((i) => i.area === "worker_model"));
        await assert.rejects(client.sendRouterMessage(projectId, { text: "hello" }), (error) => {
          assert.ok(isApiError(error, "model_unconfigured"));
          assert.equal(error.status, 412);
          assert.deepEqual(error.error.params, { role: "Router" });
          return true;
        });

        using work = await createRouterWork(engine, projectId);
        const draft = await work.handle.router.work.create({
          content: "# Draft without worker\n\nv1\n",
        });
        const sendDraft = () =>
          work.send(draft.id, { kind: "start", title: "Work", profile: "Balanced" }, "work");
        await assert.rejects(sendDraft(), { code: "model_unconfigured" });

        await client.patchSettings({
          models: { router: { provider: "unauth-prov", modelId: "unauth-1" } },
        });
        assert.deepEqual(
          (await client.ready()).issues.map(({ area, code }) => [area, code]),
          [
            ["auth", "provider_unauthenticated"],
            ["worker_model", "model_unconfigured"],
          ],
        );

        await client.patchSettings({
          models: {
            router: { provider: faux.provider.id, modelId: MODEL_ID },
          },
        });
        await client.patchSettings({
          models: { workers: { Balanced: { provider: "unauth-prov", modelId: "unauth-1" } } },
        });
        const authReady = await client.ready();
        const workerAuth = authReady.issues.find((issue) => issue.area === "auth");
        assert.equal(workerAuth?.role, "worker");
        assert.equal(workerAuth?.provider, "unauth-prov");
        assert.equal(workerAuth?.params?.role, "Worker (Balanced)");
        const received = await client.sendRouterMessage(projectId, { text: "hello router" });
        assert.ok(received.ok && received.requestId && received.submissionId);
        using lease = await engine.acquireProject(projectId);
        const { handle } = lease;
        await handle.root.waitForIdle(BACKGROUND_CONTEXT);
        await assert.rejects(sendDraft(), { code: "provider_unauthenticated" });

        await client.patchSettings({
          models: {
            router: { provider: "unauth-prov", modelId: "unauth-1" },
          },
        });
        await client.patchSettings({
          models: { workers: { Balanced: { provider: faux.provider.id, modelId: MODEL_ID } } },
        });
        const routerAuth = (await client.ready()).issues.find((issue) => issue.area === "auth");
        assert.equal(routerAuth?.role, "router");
        assert.equal(routerAuth?.provider, "unauth-prov");
        await assert.rejects(
          client.sendRouterMessage(projectId, { text: "not ready" }),
          unauthenticated,
        );

        await client.patchSettings({
          models: { router: { provider: faux.provider.id, modelId: MODEL_ID } },
        });
        assert.deepEqual(await client.ready(), { ready: true, issues: [] });

        const movedDir = join(dir, "moved");
        await mkdir(movedDir);
        const moved = await client.createProject({ workspaces: [movedDir], title: "Moved" });
        await rm(movedDir, { recursive: true });
        assert.deepEqual(
          (await client.ready()).issues.map(({ area, projectId }) => [area, projectId]),
          [["workspace", moved.project.id]],
        );
        await client.deleteProject(moved.project.id);
        assert.equal(
          (await sendDraft()).ticket.workers.some(
            (worker) => worker.activity === "running" || worker.activity === "queued",
          ),
          true,
        );
      },
      { dir, dataDir: home, models, maxActiveWorkers: 0 },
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
        assert.deepEqual(await client.ready(), { ready: true, issues: [] });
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

test("HTTP endpoints satisfy protocol contracts, stream ProjectState and the Router", async () => {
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
        }
      })();
      const convLoop = (async () => {
        for await (const evt of client.streamAgent(
          projectId,
          { kind: "router" },
          { signal: convAbort.signal },
        )) {
          convEvents.push(evt);
        }
      })();
      await client.sendRouterMessage(projectId, { text: "start work" });
      using work = await createRouterWork(engine, projectId);
      const ticket = await work.create({ content: `# Help out\n` });
      await work.send(
        ticket.id,
        { kind: "start", profile: "Balanced", title: "Helper" },
        "helper job",
      );
      const ticketId = ticket.id;
      await waitFor(() => {
        const hasRouterFinal = convEvents.some(
          (evt) =>
            (evt.type === "snapshot" || evt.type === "patch") &&
            JSON.stringify(evt.view.entries).includes("all work complete"),
        );
        const hasIdleTicket =
          folded?.tickets.some(
            (t) => t.id === ticketId && t.lastWorker?.text === "worker completed helper job",
          ) ?? false;
        return hasRouterFinal && hasIdleTicket;
      }, "live conversation and state updates");
      assert.ok(stateEvents.every((evt) => evt.type === "snapshot" || evt.type === "removed"));
      assert.ok(stateEvents.length > 1);
      const state = await client.getProjectState(projectId);
      await waitFor(
        () => JSON.stringify(folded?.tickets) === JSON.stringify(state.tickets),
        "event stream catches up",
      );
      stateAbort.abort();
      convAbort.abort();
      await Promise.all([stateLoop, convLoop]);
    },
    { models, faux },
  );
});

test("Workspace previews and write-back stay within their binding, and workspace serve resolves relative assets", async () => {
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
    await withTestEngine(
      async ({ client, url }) => {
        const {
          project: { id: projectId, workspaces },
        } = await client.createProject({ workspaces: [main, extra], title: "Drafts" });
        const extraRoot = workspaces[1];
        assert.ok(extraRoot);
        const raw = (path: string) =>
          fetch(
            `${url}${API_PREFIX}/projects/${projectId}/files/raw?workspace=${extraRoot.key}&relPath=${encodeURIComponent(path)}`,
          );
        const preview = await raw("sample.csv");
        assert.equal(preview.headers.get("content-type"), "text/csv");
        assert.equal(await preview.text(), "name,count\napple,2\n");
        const part = (range: string, path = "sample.csv") =>
          fetch(
            `${url}${API_PREFIX}/projects/${projectId}/files/raw?workspace=${extraRoot.key}&relPath=${encodeURIComponent(path)}`,
            { headers: { Range: range } },
          );
        const middle = await part("bytes=5-9");
        assert.equal(middle.status, 206);
        assert.equal(middle.headers.get("content-range"), "bytes 5-9/19");
        assert.equal(await middle.text(), "count");
        assert.equal(await (await part("bytes=-8")).text(), "apple,2\n");
        assert.equal(await (await part("bytes=11-")).text(), "apple,2\n");
        assert.equal((await part("lines=1-2")).status, 200);
        const beyond = await part("bytes=100-");
        assert.equal(beyond.status, 416);
        assert.equal(beyond.headers.get("content-range"), "bytes */19");
        assert.ok(beyond.headers.get("x-file-mtime"));
        for (const name of ["Makefile", ".gitignore"]) {
          await writeFile(join(extra, name), "plain text\n");
          assert.equal((await raw(name)).headers.get("content-type"), "text/plain");
        }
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
        const [wb] = project.workspaces;
        assert.ok(wb);
        const wbRaw = (path: string) =>
          `${url}${API_PREFIX}/projects/${project.id}/files/raw?workspace=${wb.key}&relPath=${encodeURIComponent(path)}`;
        const snapshot = { "X-File-Snapshot": "1" };
        const plain = await fetch(wbRaw("notes.md"));
        assert.equal(plain.headers.has("X-File-Sha256"), false);
        assert.equal(await plain.text(), "old");
        const slice = await fetch(wbRaw("notes.md"), {
          headers: { ...snapshot, Range: "bytes=0-1" },
        });
        assert.equal(slice.headers.has("X-File-Sha256"), false);
        assert.equal(await slice.text(), "ol");
        await writeFile(join(wbWorkspace, "large.txt"), Buffer.alloc(1024 * 1024 + 1));
        const large = await fetch(wbRaw("large.txt"), { headers: snapshot });
        assert.equal(large.headers.has("X-File-Sha256"), false);
        assert.equal((await large.arrayBuffer()).byteLength, 1024 * 1024 + 1);
        const read = await fetch(wbRaw("notes.md"), { headers: snapshot });
        const expectedSha256 = read.headers.get("X-File-Sha256");
        assert.equal(expectedSha256, hash("sha256", "old"));
        const mtime = read.headers.get("X-File-Mtime");
        assert.ok(mtime);
        assert.equal(await read.text(), "old");
        const file = { workspace: wb.key, path: "notes.md" };
        const content = "  实验\n\n";
        assert.equal(
          (await fetch(wbRaw("notes.md"), { method: "PUT", body: "missing binding" })).status,
          400,
        );
        const wbUpdated = await client.writeWorkspaceFile(project.id, file, content, {
          binding: wb.binding,
          expectedMtime: Number(mtime),
          expectedSha256,
        });
        assert.equal(wbUpdated.size, Buffer.byteLength(content));
        assert.equal(await readFile(join(wbWorkspace, "notes.md"), "utf8"), content);
        await writeFile(join(wbWorkspace, "notes.md"), "Worker update");
        await utimes(join(wbWorkspace, "notes.md"), new Date(1000), new Date(1000));
        const put = (path: string, body: string | Uint8Array<ArrayBuffer>) =>
          fetch(`${wbRaw(path)}&binding=${wb.binding}&expectedSha256=${hash("sha256", content)}`, {
            method: "PUT",
            body,
            headers: { "If-Match": `"${wbUpdated.mtimeMs}"` },
          });
        assert.equal((await put("notes.md", "stale")).status, 409);
        assert.equal(await readFile(join(wbWorkspace, "notes.md"), "utf8"), "Worker update");
        assert.equal((await put("notes.md", new Uint8Array([255]))).status, 400);
        assert.equal((await put("notes.md", "a".repeat(1024 * 1024 + 1))).status, 413);
        assert.equal((await put("../outside.md", "no")).status, 400);
        assert.equal((await put(".", "no")).status, 400);
        if (process.platform !== "win32") assert.equal((await put("escape.md", "no")).status, 400);
        assert.equal(await readFile(join(dir, "outside.md"), "utf8"), "outside");
        assert.equal(
          (
            await client.writeWorkspaceFile(project.id, file, "", {
              binding: wb.binding,
              expectedMtime: 1000,
              expectedSha256: hash("sha256", "Worker update"),
            })
          ).size,
          0,
        );

        const empty = await fetch(wbRaw("notes.md"), { headers: snapshot });
        assert.equal(empty.headers.get("X-File-Sha256"), hash("sha256", ""));
        assert.equal(await empty.text(), "");
        const serve = `${url}${API_PREFIX}/projects/${project.id}/files/serve/${wb.key}/`;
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
  });
});

test("new delegations preserve the transcripts of failed and closed Workers", async () => {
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
      using work = await createRouterWork(engine, projectId);
      const draft = await work.create({ content: `# Flaky\n` });
      const ticket = async () => (await client.getTicket(projectId, draft.id)).ticket;
      const routerText = async () =>
        JSON.stringify(
          (await client.listAgentEntries(projectId, { kind: "router" })).entries.flatMap(
            (entry) => entry.model ?? [],
          ),
        );
      const failed = await work.send(
        draft.id,
        { kind: "start", profile: "Balanced", title: "First attempt" },
        "first attempt",
      );
      await waitFor(
        async () =>
          (await ticket()).workers.find((w) => w.id === failed.workerId)?.failure !== undefined,
        "Worker failure",
      );
      assert.equal((await client.getProjectState(projectId)).questions.length, 0);
      assert.ok((await ticket()).workers.at(-1)?.failure);
      await waitFor(
        async () => (await routerText()).includes("worker fixture failure"),
        "Router receives the failure notice",
      );

      const recovered = await work.send(
        draft.id,
        { kind: "start", profile: "Balanced", title: "Recovered attempt" },
        "follow up",
      );
      assert.notEqual(recovered.workerId, failed.workerId);
      await waitFor(
        async () =>
          (await ticket()).workers.find((w) => w.id === recovered.workerId)?.reply !== undefined,
        "new Worker report",
      );
      assert.equal(
        (await client.getWorkerResult(projectId, draft.id, recovered.workerId)).text,
        "recovered report",
      );
      const failedTranscript = JSON.stringify(
        (
          await client.listAgentEntries(projectId, {
            kind: "worker",
            ticketId: draft.id,
            workerId: failed.workerId,
          })
        ).entries,
      );
      assert.match(failedTranscript, /first attempt/);
      assert.doesNotMatch(failedTranscript, /recovered report/);
      const recoveredTranscript = JSON.stringify(
        (
          await client.listAgentEntries(projectId, {
            kind: "worker",
            ticketId: draft.id,
            workerId: recovered.workerId,
          })
        ).entries,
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
        { kind: "start", profile: "Balanced", title: "Interruptible attempt" },
        "interrupt me",
      );
      await waitFor(() => entered, "interruptible Worker turn");
      const closing = await client.closeWorker(projectId, draft.id, interrupted.workerId);
      assert.equal(closing.ticket.closedAt, undefined);
      const closedEntry = closing.ticket.workers.find(
        (worker) => worker.id === interrupted.workerId,
      );
      assert.equal(typeof closedEntry?.closedAt, "number");
      assert.equal(closedEntry?.activity, "closed");
      await waitFor(async () => {
        const current = (await ticket()).workers.find(
          (worker) => worker.id === interrupted.workerId,
        );
        return current?.closedAt !== undefined && current.activity === "closed";
      }, "Worker closed");
      const afterStop = await work.send(
        draft.id,
        { kind: "start", profile: "Balanced", title: "Post-stop attempt" },
        "after stop",
      );
      assert.notEqual(afterStop.workerId, interrupted.workerId);
      await waitFor(
        async () =>
          (await ticket()).workers.find((w) => w.id === afterStop.workerId)?.reply !== undefined,
        "report from a new Worker after close",
      );
      assert.equal(
        (await client.getWorkerResult(projectId, draft.id, afterStop.workerId)).text,
        "post-stop report",
      );
      assert.equal((await client.getProjectState(projectId)).questions.length, 0);
    },
    { responseFactory: brain },
  );
});

test("HTTP validation, compaction no-op, Worker profiles, requestId dedupe, Markdown edits, and blobs share one engine", async () => {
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
        body: JSON.stringify({ workspaces: [null] }),
      });
      assert.equal(badSchema.status, 400);
      await assert.rejects(client.getProject(TEST_PROJECT_ID), apiError(404));
      await assert.rejects(
        client.streamProjectEvents(TEST_PROJECT_ID).next(),
        apiError(404, "project_not_found"),
      );

      const projectId = (await client.createProject({ workspaces: [ws], title: "Shared" })).project
        .id;
      for (const window of [{ from: 0 }, { min: 10, max: 5 }]) {
        await assert.rejects(
          client.streamAgent(projectId, { kind: "router" }, window).next(),
          apiError(400, "invalid_request"),
        );
      }
      await assert.rejects(
        client.getTicket(projectId, TicketId.from(99999999)),
        apiError(404, "ticket_not_found"),
      );

      const compacted = await client.compactRouter(projectId);
      assert.equal(compacted.ok, true);
      assert.equal(compacted.compacted, false);
      assert.equal(compacted.reason, "too_short");
      await client.patchSettings({ models: { router: model } });
      using work = await createRouterWork(engine, projectId);
      const draft = await work.create({ content: `# Work\n` });
      const profiled = await work.send(
        draft.id,
        { kind: "start", title: "Do work", profile: "Balanced" },
        "Do work",
      );
      assert.equal(profiled.ticket.workers[0]?.profile, "Balanced");
      const { ticket: fetched } = await client.getTicket(projectId, draft.id);
      assert.ok(!("profile" in fetched));
      assert.equal(fetched.workers[0]?.profile, "Balanced");
      await assert.rejects(
        work.send(draft.id, { kind: "start", title: "More", profile: "Precise" }, "Do more"),
        /Worker profile "Precise" has no model/,
      );
      const dedupeProject = (await client.createProject({ workspaces: [ws], title: "Dedupe" }))
        .project.id;
      using dedupeLease = await engine.acquireProject(dedupeProject);
      const dedupeHandle = dedupeLease.handle;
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
      const { entries } = await client.listAgentEntries(dedupeProject, { kind: "router" });
      assert.deepEqual(
        entries.flatMap((entry) => routerInputData(entry)?.text ?? []),
        ["idempotent hello"],
      );
      const ticket = await work.create({ content: "# Ship it\n" });
      assert.equal(ticket.content, "# Ship it\n");
      const updated = await work.edit(ticket.id, {
        revision: ticket.revision,
        edits: [{ oldText: "Ship it", newText: "Ship it well" }],
      });
      assert.equal(updated.content, "# Ship it well\n");
      const ticketGet = await fetch(
        `${url}${API_PREFIX}/projects/${projectId}/tickets/${ticket.id}`,
      );
      assert.equal(ticketGet.headers.get("etag"), null);
      assert.equal(
        (await client.getTicket(projectId, ticket.id)).ticket.content,
        "# Ship it well\n",
      );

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

test("HTTP controls: settings patch, project merge, env validation, and diagnostics shape", async () => {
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

      using work = await createRouterWork(engine, projectId);
      const worker = await work.create({ content: `# Work item\n` });
      await work.send(
        worker.id,
        { kind: "start", profile: "Balanced", title: "Work item" },
        "Work item",
      );
      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        return state.tickets[0]?.lastWorker?.text !== undefined;
      }, "ticket to settle idle");
      using lease = await engine.acquireProject(projectId);
      const { handle } = lease;
      const question = await handle.questions.create({
        ticketId: worker.id,
        items: [{ question: "Review me?" }],
      });
      const diagActive = await client.getDiagnostics();
      const p1Active = diagActive.projects.find((p) => p.id === projectId);
      assert.equal(p1Active?.state, "active");
      assert.equal(p1Active?.totalTickets, 1);
      assert.equal(p1Active?.pendingQuestions, 1);
      await client.answerQuestion(projectId, question.id, { answers: ["Proceed."] });

      const patchedSlice = await client.patchSettings({
        backgroundAfterMs: 5,
        models: {
          router: { provider: "faux", modelId: MODEL_ID },
        },
        tools: { worker: { powershell: true } },
        merge: false,
      });
      assert.equal(patchedSlice.backgroundAfterMs, 5);
      assert.deepEqual(patchedSlice.models?.router, { provider: "faux", modelId: MODEL_ID });
      const clearedRouter = await client.patchSettings({ models: { router: null } });
      assert.equal(clearedRouter.models, undefined);
      assert.equal((await client.patchSettings({ genui: false })).genui, false);
      assert.equal((await client.patchSettings({ backgroundAfterMs: 5 })).genui, false);
      assert.equal((await client.patchSettings({ genui: true })).genui, true);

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
        sharedInstructions: "Project rule",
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
        sharedInstructions: null,
      });
      assert.equal(clearedProject.project.env, undefined);
      assert.equal(clearedProject.project.sharedInstructions, undefined);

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

test("Router retries a real failure with Pi continue without duplicating input or dropping history", async () => {
  let retryMessages: Message[] = [];
  let calls = 0;
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const {
        project: { id },
      } = await client.createProject({ workspaces: [dir] });
      using lease = await engine.acquireProject(id);
      const project = lease.handle;
      await client.sendRouterMessage(id, { text: "Retry this turn" });
      await project.root.waitForIdle(BACKGROUND_CONTEXT);
      assert.equal(
        (await project.harness.snapshot(LiveDoc, project.root.id, BACKGROUND_CONTEXT))?.runFailure
          ?.reason,
        "model_error",
      );
      const before = (
        await client.listAgentEntries(id, { kind: "router" }, { order: "ascending", limit: 200 })
      ).entries;

      assert.deepEqual(await client.retryRouter(id), { ok: true });
      await project.root.waitForIdle(BACKGROUND_CONTEXT);

      assert.equal(calls, 2);
      assert.deepEqual(
        retryMessages.findLast((message) => message.role === "user")?.content,
        "Retry this turn",
      );
      assert.ok(!retryMessages.some((message) => message.role === "assistant"));
      const after = (
        await client.listAgentEntries(id, { kind: "router" }, { order: "ascending", limit: 200 })
      ).entries;
      assert.deepEqual(after.slice(0, before.length), before);
      assert.equal(
        after.some((entry) => (entry.edits?.length ?? 0) > 0),
        false,
      );
      const messages = after.flatMap((entry) => entry.model ?? []);
      assert.equal(messages.filter((message) => message.content === "Retry this turn").length, 1);
      assert.equal(
        messages.find((message) => JSON.stringify(message.content)?.includes("new reply"))
          ?.stopReason,
        "stop",
      );
    },
    {
      responseFactory: (context) => {
        calls += 1;
        if (calls === 1)
          return fauxAssistantMessage("failed answer", {
            stopReason: "error",
            errorMessage: "fixture error",
          });
        retryMessages = [...context.messages];
        return fauxAssistantMessage("new reply");
      },
    },
  );
});

test("Router retry endpoint refuses completed, stopped, and running turns without new answers", async () => {
  const stopStarted = Promise.withResolvers<void>();
  const busyStarted = Promise.withResolvers<void>();
  const busyFinish = Promise.withResolvers<void>();
  let calls = 0;
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const make = async (title: string) => {
        const { project } = await client.createProject({ workspaces: [dir], title });
        return project.id;
      };
      const completed = await make("completed");
      await client.sendRouterMessage(completed, { text: "Finish normally" });
      using completedLease = await engine.acquireProject(completed);
      await completedLease.handle.root.waitForIdle(BACKGROUND_CONTEXT);
      await assert.rejects(client.retryRouter(completed), apiError(409, "nothing_to_retry"));

      const stopped = await make("stopped");
      using stoppedLease = await engine.acquireProject(stopped);
      await client.sendRouterMessage(stopped, { text: "Stop me" });
      await stopStarted.promise;
      await client.stopRouter(stopped);
      await stoppedLease.handle.root.waitForIdle(BACKGROUND_CONTEXT);
      const stoppedEntries = (
        await client.listAgentEntries(stopped, { kind: "router" }, { limit: 200 })
      ).entries;
      await assert.rejects(client.retryRouter(stopped), apiError(409, "nothing_to_retry"));
      assert.deepEqual(
        (await client.listAgentEntries(stopped, { kind: "router" }, { limit: 200 })).entries,
        stoppedEntries,
      );

      const busy = await make("busy");
      using busyLease = await engine.acquireProject(busy);
      await client.sendRouterMessage(busy, { text: "Busy work" });
      await busyStarted.promise;
      try {
        await assert.rejects(client.retryRouter(busy), apiError(409, "router_busy"));
      } finally {
        busyFinish.resolve();
      }
      await busyLease.handle.root.waitForIdle(BACKGROUND_CONTEXT);
      assert.ok(
        (await client.listAgentEntries(busy, { kind: "router" }, { limit: 200 })).entries.some(
          (entry) => JSON.stringify(entry.model ?? []).includes("Busy answer"),
        ),
      );
      assert.equal(calls, 3);
    },
    {
      responseFactory: async (context: TranscriptContext, options) => {
        calls += 1;
        const last = lastMessage(context);
        const text = last ? messageText(last) : "";
        if (text === "Finish normally") return fauxAssistantMessage("Completed answer");
        if (text === "Stop me") {
          stopStarted.resolve();
          const signal = options?.signal;
          if (signal && !signal.aborted)
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
          return fauxAssistantMessage("", { stopReason: "aborted" });
        }
        busyStarted.resolve();
        await busyFinish.promise;
        return fauxAssistantMessage("Busy answer");
      },
    },
  );
});

test("stopping a streaming reply keeps its partial text as aborted and refuses a retry", async () => {
  const faux = fauxProvider({ models: [{ id: MODEL_ID }], tokensPerSecond: 200 });
  const full = "streamed words ".repeat(400);
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const {
        project: { id },
      } = await client.createProject({ workspaces: [dir] });
      using lease = await engine.acquireProject(id);
      const { harness, root } = lease.handle;
      await client.sendRouterMessage(id, { text: "Write at length" });
      await waitFor(async () => {
        const live = await harness.snapshot(LiveDoc, root.id, BACKGROUND_CONTEXT);
        return JSON.stringify(live?.generation?.message?.content ?? "").includes("streamed");
      }, "part of the reply streamed");
      assert.deepEqual(await client.stopRouter(id), { restored: [] });
      await root.waitForIdle(BACKGROUND_CONTEXT);

      const read = async () =>
        (await client.listAgentEntries(id, { kind: "router" }, { limit: 200 })).entries;
      const stopped = await read();
      const [partial, ...others] = stopped
        .flatMap(({ model }) => model ?? [])
        .filter(({ role }) => role === "assistant");
      assert.equal(others.length, 0);
      assert.equal(partial?.stopReason, "aborted");
      const text = extractContentText(partial?.content);
      assert.ok(text.startsWith("streamed") && text.length < full.length);

      await assert.rejects(client.retryRouter(id), apiError(409, "nothing_to_retry"));
      assert.deepEqual(await read(), stopped);
    },
    { faux, responseFactory: () => fauxAssistantMessage(full) },
  );
});

test("explicit workspace keys skip origin lookup while missing keys never guess", async () => {
  await withTestEngine(async ({ client, dir, url }) => {
    const { project } = await client.createProject({ workspaces: [dir] });
    const {
      id,
      workDir,
      workspaces: [root],
    } = project;
    assert.ok(root);
    await writeFile(join(dir, "exact.txt"), "external exact");
    await writeFile(join(workDir, "exact.txt"), "work exact");
    const ref = { workspace: root.key, path: "exact.txt" };
    const result = await client.resolveProjectFile(id, { ...ref, origin: { entryId: 9999 } });
    assert.ok("file" in result && result.file.workspace === root.key);
    const workFile = await client.resolveProjectFile(id, {
      workspace: "work",
      path: "exact.txt",
    });
    assert.ok("file" in workFile && workFile.file.workspace === "work");
    assert.deepEqual(await client.resolveProjectFile(id, { workspace: root.key, path: "" }), {
      directory: { workspace: root.key, path: "" },
    });
    await assert.rejects(
      client.resolveProjectFile(id, { path: ref.path }),
      apiError(400, "invalid_request"),
    );
    await assert.rejects(
      client.resolveProjectFile(id, { path: ref.path, origin: { entryId: 9999 } }),
      apiError(404, "file_not_found"),
    );
    await assert.rejects(
      client.resolveProjectFile(id, { workspace: "ws-999", path: ref.path }),
      apiError(404, "workspace_not_found"),
    );
    for (const query of [
      "path=",
      "path=exact.txt",
      "path=x&path=x",
      "path=x&workspace=0",
      "path=x&origin=bad",
      "path=x&origin={}&origin={}",
      'path=x&origin={"entryId":1,"ticketId":"t-1","revision":2}',
      'path=x&origin={"taskId":1,"attempt":1}',
      'path=x&origin={"ticketId":"t-1","revision":0}',
    ]) {
      const response = await fetch(`${url}${API_PREFIX}/projects/${id}/files/resolve?${query}`);
      assert.equal(response.status, 400, query);
      await response.body?.cancel();
    }
  });
});

test("origin images resolve in work across streaming, stop and root changes while keys never redirect", async () => {
  const paths = ["page.png", "inline.png", "shot.png", "unprinted.png"];
  const faux = fauxProvider({ models: [{ id: MODEL_ID }], tokensPerSecond: 400 });
  const reply = [
    "![Page](page.png)",
    "",
    "See ![Inline](inline.png) and [notes](notes.png).",
    "",
    "```genui",
    '<Image src="eevee:work/shot.png" alt="Shot" />',
    ..."<Text>streamed</Text>\n".repeat(400).split("\n"),
    "```",
  ].join("\n");
  await withTestEngine(
    async ({ client, engine, dir, url }) => {
      const app = join(dir, "app");
      const docs = join(dir, "docs");
      await mkdir(app);
      await mkdir(docs);
      await writeFile(join(app, "page.png"), "app-page");
      await writeFile(join(docs, "page.png"), "docs-page");
      let current = await client.createProject({ workspaces: [app, docs] }).then((r) => r.project);
      const { id, workDir } = current;
      for (const name of ["page", "inline", "notes", "shot", "unprinted"]) {
        await writeFile(join(workDir, `${name}.png`), `work-${name}`);
      }
      const [appRoot, docsRoot] = current.workspaces;
      assert.ok(appRoot && docsRoot);
      const update = async (roots: { key?: Workspace["key"]; path: string }[]) => {
        current = (
          await client.updateProject(id, {
            workspaces: {
              revision: current.workspaceRevision,
              roots: roots.map(({ key, path }) => (key ? { key, path } : { path })),
            },
          })
        ).project;
      };
      const rawText = async (workspace: string, path: string) => {
        const response = await fetch(
          `${url}${API_PREFIX}/projects/${id}/files/raw?workspace=${encodeURIComponent(workspace)}&relPath=${encodeURIComponent(path)}`,
        );
        assert.equal(response.status, 200);
        return response.text();
      };
      const expectedWork = (path: string) => ["work", path, `work-${path.slice(0, -4)}`];
      const readOrigin = async (
        origin: Parameters<typeof client.resolveProjectFile>[1]["origin"],
        path: string,
      ) => {
        const found = await client.resolveProjectFile(id, { path, origin });
        assert.ok("file" in found);
        const { workspace, path: relPath } = found.file;
        return [workspace, relPath, await rawText(workspace, relPath)];
      };

      using lease = await engine.acquireProject(id);
      const { harness, root } = lease.handle;
      await client.sendRouterMessage(id, { text: "Show the page" });
      await waitFor(async () => {
        const live = await harness.snapshot(LiveDoc, root.id, BACKGROUND_CONTEXT);
        return JSON.stringify(live?.generation?.message?.content ?? "").includes("streamed");
      }, "the image streamed");
      const live = await harness.snapshot(LiveDoc, root.id, BACKGROUND_CONTEXT);
      assert.ok(live?.run && live.generation);
      const liveOrigin = {
        conversationId: root.id,
        taskId: live.run.taskId,
        attempt: live.generation.attempt,
      };
      await update([docsRoot, appRoot]);
      for (const path of paths) {
        assert.deepEqual(await readOrigin(liveOrigin, path), expectedWork(path), path);
      }
      assert.equal(await rawText(appRoot.key, "page.png"), "app-page");
      await assert.rejects(
        client.resolveProjectFile(id, { path: "page.png" }),
        apiError(400, "invalid_request"),
      );
      await client.stopRouter(id);
      await root.waitForIdle(BACKGROUND_CONTEXT);

      const { entries } = await client.listAgentEntries(id, { kind: "router" }, { limit: 200 });
      const stopped = entries.find(({ model }) =>
        model?.some(({ role, stopReason }) => role === "assistant" && stopReason === "aborted"),
      );
      assert.ok(stopped);
      const origin = { entryId: stopped.id };
      for (const items of [
        [appRoot, docsRoot],
        [docsRoot, appRoot],
      ]) {
        await update(items.map(({ key, path }) => ({ key, path })));
        for (const path of paths) {
          assert.deepEqual(await readOrigin(origin, path), expectedWork(path), path);
        }
      }
      const explicitApp = await client.resolveProjectFile(id, {
        workspace: appRoot.key,
        path: "page.png",
      });
      assert.ok("file" in explicitApp && explicitApp.file.workspace === appRoot.key);

      await update([{ key: docsRoot.key, path: docs }]);
      await assert.rejects(
        client.resolveProjectFile(id, { workspace: appRoot.key, path: "page.png" }),
        apiError(404, "workspace_not_found"),
      );
      assert.deepEqual(await readOrigin(origin, "page.png"), expectedWork("page.png"));

      await update([{ key: docsRoot.key, path: docs }, { path: app }]);
      const replacement = current.workspaces.at(-1);
      assert.ok(replacement && replacement.key !== appRoot.key);
      await assert.rejects(
        client.resolveProjectFile(id, { workspace: appRoot.key, path: "page.png" }),
        apiError(404, "workspace_not_found"),
      );
      const replacedFile = await client.resolveProjectFile(id, {
        workspace: replacement.key,
        path: "page.png",
      });
      assert.ok("file" in replacedFile && replacedFile.file.workspace === replacement.key);
      assert.equal(await rawText(replacedFile.file.workspace, replacedFile.file.path), "app-page");
      assert.deepEqual(await readOrigin(origin, "page.png"), expectedWork("page.png"));
    },
    { faux, responseFactory: () => fauxAssistantMessage(reply) },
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
    async ({ client, engine, dir, url }) => {
      const ws = join(dir, "workspace");
      await mkdir(ws);
      const originalReady = engine.ready.bind(engine);
      engine.ready = async () => {
        throw new Error(failure);
      };
      try {
        const response = await fetch(`${url}${API_PREFIX}/ready?secret=${secret}`, {
          method: "GET",
          headers: { Authorization: auth },
        });
        assert.equal(response.status, 500);
        await response.text();
      } finally {
        engine.ready = originalReady;
      }
      const projectId = (
        await client.createProject({
          workspaces: [ws],
          title: "Logging",
          env: { TEST_SECRET: envValue },
        })
      ).project.id;
      (await engine.acquireProject(projectId)).release();
      await client.compactRouter(projectId);
      using work = await createRouterWork(engine, projectId);
      const start = async (title: string, content: string) => {
        const ticket = await work.create({ content: `# ${title}\n` });
        return (
          await work.send(
            ticket.id,
            { kind: "start", profile: "Balanced", title: `Worker: ${title}` },
            content,
          )
        ).ticket;
      };
      const done = await start("Finish", "Finish the Worker");
      await waitFor(
        async () =>
          (await client.getTicket(projectId, done.id)).ticket.workers.some(
            (worker) => worker.reply !== undefined,
          ),
        "completed Worker reply",
      );
      const failed = await start("Fail", "Fail the Worker");
      await waitFor(
        async () =>
          (await client.getTicket(projectId, failed.id)).ticket.workers.some(
            (worker) => worker.failure !== undefined,
          ),
        "failed Worker recorded",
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
    "worker.running",
    "worker.replied",
    "worker.failed",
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
  assert.equal(http?.route, "/ready");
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

test("decodeCursor enforces base64 JSON and scope while ignoring extra fields", () => {
  const scope = "project:worker";
  assert.deepEqual(decodeCursor(encodeCursor({ after: 42, order: "descending" }, scope), scope), {
    after: 42,
    order: "descending",
  });
  assert.deepEqual(decodeCursor(encodeCursor({ after: 7 }, scope), scope), { after: 7 });
  const scoped = encodeCursor({ after: 9, order: "ascending" }, "project:worker");
  assert.throws(() => decodeCursor(scoped, "project:other"), /another conversation/);
  const encodedCases = [
    "",
    "not!base64",
    ...[null, [], "cursor", 123, { after: 7 }, { after: 7, scope: 1 }].map((payload) =>
      Buffer.from(JSON.stringify(payload), "utf8").toString("base64url"),
    ),
  ];
  for (const encoded of encodedCases) {
    assert.throws(
      () => decodeCursor(encoded, scope),
      (err: unknown) => err instanceof EngineError && err.status === 400,
    );
  }
  const withExtra = Buffer.from(JSON.stringify({ after: 5, scope, extra: true }), "utf8").toString(
    "base64url",
  );
  assert.deepEqual(decodeCursor(withExtra, scope), { after: 5 });
});

test("Pi storage rejects invalid cursor scan fields and order mismatches with 400", async () => {
  await withTestEngine(async ({ client, dir }) => {
    const project = await client.createProject({ workspaces: [dir] });
    const scope = JSON.stringify([project.project.id, "router"]);
    const rawCursor = (value: unknown) =>
      Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    const invalidCursors = [
      {},
      { after: 1.5 },
      { after: 9007199254740992 },
      { after: "1" },
      { after: 1, order: "sideways" },
    ].map((fields) => rawCursor({ ...fields, scope }));
    for (const cursor of invalidCursors) {
      await assert.rejects(
        client.listAgentEntries(project.project.id, { kind: "router" }, { cursor }),
        apiError(400),
      );
    }
    const descending = rawCursor({ after: 1, order: "descending", scope });
    await assert.rejects(
      client.listAgentEntries(
        project.project.id,
        { kind: "router" },
        { cursor: descending, order: "ascending" },
      ),
      apiError(400),
    );
  });
});

test("HTTP maps invalid project fields to 400 while surfacing genuine SQLite failures as 500", async () => {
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
