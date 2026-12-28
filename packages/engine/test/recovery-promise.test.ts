import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  contentText,
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  getSystemMessageText,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { type ConversationId, InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  isCompactionEntry,
  type ProjectId,
  type ProjectState,
  type TicketId,
  WorkerId,
} from "@eevee/protocol";
import { projectPaths } from "../src/data-dir.ts";
import { Engine } from "../src/engine.ts";
import {
  createRouterWork,
  interruptEngine,
  lastMessage,
  MODEL_ID,
  messageText,
  seedWorkerProfile,
  waitFor,
  withTempDir,
} from "./helpers.ts";

const CTX = BACKGROUND_CONTEXT;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function workerCall(ctx: TranscriptContext): boolean {
  const system = ctx.messages[0];
  return system?.role === "system" && getSystemMessageText(system).includes("Eevee Worker");
}

function userTexts(ctx: TranscriptContext): string[] {
  return ctx.messages
    .filter((message) => message.role === "user")
    .map((message) => contentText(message.content));
}

function makeModels(handler: FauxResponseFactory) {
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  faux.setResponses(Array.from({ length: 40 }, () => handler));
  const models = createModels();
  models.setProvider(faux.provider);
  const slot = { provider: faux.provider.id, modelId: MODEL_ID };
  return { models, slot };
}

async function sleepingGenerationUntil(harness: {
  inspect: (context: typeof CTX) => Promise<{
    tasks: readonly {
      record: { kind: string };
      state: { kind: string; until?: number };
    }[];
  }>;
}): Promise<number> {
  let until: number | undefined;
  await waitFor(async () => {
    const inspection = await harness.inspect(CTX);
    const task = inspection.tasks.find(
      (item) => item.record.kind === "pi.generation" && item.state.kind === "sleeping",
    );
    until = task?.state.until;
    return until !== undefined;
  }, "generation sleeping for retry");
  assert.ok(until !== undefined);
  return until;
}

async function expectRecoveredRetry(home: string, prompt: string) {
  const requests: string[][] = [];
  const { models, slot } = makeModels((ctx) => {
    requests.push(userTexts(ctx));
    return fauxAssistantMessage("COLD-RETRY-ANSWER");
  });
  const engine = await Engine.open({
    dataDir: home,
    env: { EEVEE_HOME: home },
    userHomeDir: null,
    models,
    defaultModelSlots: { router: slot },
    projectIdleMs: 100,
  });
  try {
    const projectId = engine.projects.list()[0]?.id;
    assert.ok(projectId);
    const db = await openNodeSqliteStorage(projectPaths(engine.layout, projectId).sessionDb);
    let until: number | undefined;
    try {
      const sleeping = await db.scanTasks({ status: "sleeping" }, 10, undefined, CTX);
      const state = sleeping.items.find((task) => task.kind === "pi.generation")?.state;
      until = state?.status === "sleeping" ? state.until : undefined;
      const liveSubs = await db.scanSubmissions({ status: "placed" }, 10, undefined, CTX);
      assert.ok(liveSubs.items.length > 0, "input still placed for sleeping generation");
    } finally {
      await db.close(CTX);
    }
    assert.ok(until !== undefined, "generation persisted as sleeping");

    await engine.recoverProjects();
    await waitFor(() => requests.length > 0, "retry ran without project API access");
    assert.ok(Date.now() >= until, "retry waited for its deadline");
    await waitFor(
      () => engine.snapshotAllSummaries()[projectId]?.lastRouterReply === "COLD-RETRY-ANSWER",
      "retry delivered without project API access",
    );
    await waitFor(() => !engine.isProjectOpen(projectId), "idle after recovered retry");
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.filter((text) => text.includes(prompt)).length, 1);
  } finally {
    await engine.close();
  }
}

test("hot Router 503 retry survives idle sweeps before backoff and evicts after answering without project access", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    let calls = 0;
    const { models, slot } = makeModels(() => {
      calls++;
      return calls === 1
        ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" })
        : fauxAssistantMessage(`HOT-RETRY-ANSWER-${calls}`);
    });
    seedWorkerProfile(home, slot);
    const engine = await Engine.open({
      dataDir: home,
      env: { EEVEE_HOME: home },
      userHomeDir: null,
      models,
      defaultModelSlots: { router: slot },
      projectIdleMs: 50,
    });
    try {
      const { id } = await engine.projects.create({ workspaces: [ws], title: "Hot retry" });
      const lease = await engine.acquireProject(id);
      await lease.handle.router.send("Retry after transient 503.");
      const until = await sleepingGenerationUntil(lease.handle.harness);
      assert.ok(until - Date.now() > 1_000, "retry backoff is around two seconds");
      lease.release();

      await delay(300);
      assert.equal(calls, 1, "model has not retried before deadline");
      assert.equal(engine.isProjectOpen(id), true, "idle sweep did not evict a promised retry");

      await waitFor(
        () => engine.snapshotAllSummaries()[id]?.lastRouterReply === "HOT-RETRY-ANSWER-2",
        "503 retried and answered without accessing the project",
        8_000,
      );
      assert.equal(calls, 2);
      await waitFor(() => !engine.isProjectOpen(id), "project evicted once retry finished", 5_000);
    } finally {
      await engine.close();
    }
  });
});

test("restarted SQLite Engine recovers a sleeping 503 retry at deadline without opening the project on demand", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });

    const firstModels = makeModels(() =>
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "503 Service Unavailable",
      }),
    );
    seedWorkerProfile(home, firstModels.slot);
    const first = await Engine.open({
      dataDir: home,
      env: { EEVEE_HOME: home },
      userHomeDir: null,
      models: firstModels.models,
      defaultModelSlots: { router: firstModels.slot },
    });
    try {
      const { id: projectId } = await first.projects.create({
        workspaces: [ws],
        title: "Cold retry",
      });
      const lease = await first.acquireProject(projectId);
      await lease.handle.router.send("Persist across restart during 503 backoff.");
      const until = await sleepingGenerationUntil(lease.handle.harness);
      assert.ok(until - Date.now() > 500, "closed with time left before retry deadline");
      lease.release();
      await first.close();
    } finally {
      await first.close().catch(() => undefined);
    }

    await expectRecoveredRetry(home, "Persist across restart during 503 backoff.");
  });
});

test("restarted Engine recovers a sleeping 503 retry after an abrupt process exit", async () => {
  await withTempDir(async (home) => {
    const helpers = new URL("./helpers.ts", import.meta.url);
    interruptEngine(
      home,
      `
      import { fauxAssistantMessage } from "@earendil-works/pi-ai";
      import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
      import { startTestEngine, waitFor } from ${JSON.stringify(helpers.href)};
      const { engine } = await startTestEngine({
        dir: process.env.EEVEE_HOME,
        dataDir: process.env.EEVEE_HOME,
        userHomeDir: null,
        responseFactory: () =>
          fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" }),
      });
      const { id } = await engine.projects.create({ workspaces: [process.env.EEVEE_HOME] });
      const { handle } = await engine.acquireProject(id);
      await handle.router.send("Survive a killed process.");
      await waitFor(async () => {
        const { tasks } = await handle.harness.inspect(BACKGROUND_CONTEXT);
        return tasks.some((task) => task.state.kind === "sleeping");
      });
      process.exit(42);
    `,
    );
    await expectRecoveredRetry(home, "Survive a killed process.");
  });
});

test("cold recovery leaves failed Worker with retained guidance closed and matches demand-open idle projection", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const workerRequests: string[][] = [];
    let workerCalls = 0;
    const { models, slot } = makeModels((ctx) => {
      if (!workerCall(ctx)) return fauxAssistantMessage("Router noted.");
      workerCalls++;
      workerRequests.push(userTexts(ctx));
      if (workerCalls === 1) {
        entered.resolve();
        return gate.promise.then(() =>
          fauxAssistantMessage("", {
            stopReason: "error",
            errorMessage: "Bad request: model rejected input",
          }),
        );
      }
      return fauxAssistantMessage("M3-DONE");
    });
    seedWorkerProfile(home, slot);

    const first = await Engine.open({
      dataDir: home,
      env: { EEVEE_HOME: home },
      userHomeDir: null,
      models,
      defaultModelSlots: { router: slot },
      projectIdleMs: 60_000,
    });
    let projectId: ProjectId;
    let ticketId: TicketId;
    let workerId: WorkerId;
    let hotTickets: ProjectState["tickets"];
    try {
      projectId = (await first.projects.create({ workspaces: [ws], title: "Retained M2" })).id;
      using work = await createRouterWork(first, projectId);
      const ticket = await work.create({ content: "# Needs M2 kept\n" });
      ticketId = ticket.id;
      const sent = await work.send(
        ticket.id,
        { kind: "start", profile: "Balanced", title: "Worker" },
        "Start assignment",
      );
      workerId = sent.workerId;
      assert.ok(workerId);
      await entered.promise;
      await work.send(ticket.id, { kind: "send", workerId }, "M2-ENGINE-RETAINED");
      gate.resolve();
      await waitFor(async () => {
        const current = await work.handle.tickets.get(ticket.id);
        return current.workers[0]?.failure !== undefined;
      }, "failure recorded on worker");
      await work.handle.settled();
      await work.handle.root.waitForIdle(CTX);
      hotTickets = (await work.handle.snapshot()).tickets;
    } finally {
      await first.close();
    }

    const second = await Engine.open({
      dataDir: home,
      env: { EEVEE_HOME: home },
      userHomeDir: null,
      models,
      defaultModelSlots: { router: slot },
      projectIdleMs: 60_000,
    });
    try {
      await second.recoverProjects();
      assert.equal(
        second.isProjectOpen(projectId),
        false,
        "retained M2 alone must not make cold recovery open or run the project",
      );
      await delay(200);
      assert.equal(workerCalls, 1, "no inference ran for retained guidance");

      using lease = await second.acquireProject(projectId);
      const { handle } = lease;
      await handle.settled();
      assert.deepEqual((await handle.snapshot()).tickets, hotTickets);
      const worker = (await handle.tickets.get(ticketId)).workers[0];
      assert.equal(worker?.activity, "idle");
      const convId = WorkerId.number(workerId) as ConversationId;
      assert.ok(
        (await handle.harness.snapshot(InboxDoc, convId, CTX))?.items.some((item) =>
          JSON.stringify(item).includes("M2-ENGINE-RETAINED"),
        ),
      );
      assert.equal((await handle.harness.snapshot(LiveDoc, convId, CTX))?.run, undefined);
    } finally {
      await second.close();
    }
  });
});

async function withCompactionBackoff(
  run: (setup: {
    readonly open: () => Promise<Engine>;
    readonly engine: Engine;
    readonly projectId: ProjectId;
    readonly attempts: number[];
  }) => Promise<void>,
) {
  await withTempDir(async (home) => {
    const attempts: number[] = [];
    const { models, slot } = makeModels((ctx) => {
      const last = lastMessage(ctx);
      if (!last || !messageText(last).startsWith("Stop working on the current task."))
        return fauxAssistantMessage("z".repeat(12_000));
      attempts.push(Date.now());
      return attempts.length === 1
        ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" })
        : fauxAssistantMessage("## Current State\nRecovered handoff.");
    });
    const open = () =>
      Engine.open({
        dataDir: home,
        env: { EEVEE_HOME: home },
        userHomeDir: null,
        models,
        defaultModelSlots: { router: slot },
        projectIdleMs: 50,
      });
    const engine = await open();
    try {
      const { id: projectId } = await engine.projects.create({ workspaces: [home] });
      {
        using lease = await engine.acquireProject(projectId);
        const { router, root, harness } = lease.handle;
        await router.send("Summarize this later.");
        await root.waitForIdle(CTX);
        void (await router.startCompaction())().catch(() => undefined);
        await waitFor(() => attempts.length === 1, "first summary attempt");
        const { tasks } = await harness.inspect(CTX);
        assert.equal(
          tasks.find((task) => task.record.kind === "pi.compaction")?.state.kind,
          "running",
          "cached compaction backs off inside its running task",
        );
      }
      await run({ open, engine, projectId, attempts });
    } finally {
      await engine.close();
    }
  });
}

async function expectCompactedOnce(engine: Engine, projectId: ProjectId) {
  using lease = await engine.acquireProject(projectId);
  const { items } = await lease.handle.root.entries({ order: "ascending" }, 50, undefined, CTX);
  const summaries = items.filter(isCompactionEntry);
  assert.equal(summaries.length, 1);
  assert.match(JSON.stringify(summaries[0]?.model), /Recovered handoff/);
}

test("a compaction backing off after a 503 keeps its project open until the summary is placed", async () => {
  await withCompactionBackoff(async ({ engine, projectId, attempts }) => {
    await waitFor(() => {
      const retried = attempts.length > 1;
      assert.ok(retried || engine.isProjectOpen(projectId), "evicted during compaction backoff");
      return retried;
    }, "summary retried without project access");
    assert.ok((attempts[1] ?? 0) - (attempts[0] ?? 0) > 1_000, "idle sweeps ran during backoff");
    await waitFor(() => !engine.isProjectOpen(projectId), "idle after compaction");
    await expectCompactedOnce(engine, projectId);
    assert.equal(attempts.length, 2);
  });
});

test("restarted SQLite Engine finishes a compaction closed during its 503 backoff without project access", async () => {
  await withCompactionBackoff(async ({ open, engine, projectId, attempts }) => {
    await engine.close();
    assert.equal(attempts.length, 1, "closed before the summary retry");
    const second = await open();
    try {
      await second.recoverProjects();
      await waitFor(() => attempts.length === 2, "summary retried without project access");
      await waitFor(() => !second.isProjectOpen(projectId), "idle after recovered compaction");
      await expectCompactedOnce(second, projectId);
      assert.equal(attempts.length, 2);
    } finally {
      await second.close();
    }
  });
});
