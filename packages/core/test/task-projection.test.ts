import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import type { TaskId, Tx } from "@earendil-works/pi-durable";
import { LiveDoc } from "@earendil-works/pi-durable";
import {
  BACKGROUND_SHELL_TASK_NAME,
  durableTaskIdOf,
  getConversationTask,
  isOwnedShellTask,
  pendingTasksInTx,
  ShellTaskCountsDoc,
} from "@eevee/agent";
import { BackgroundTaskId } from "@eevee/protocol";
import { TicketDoc, TicketIndexDoc } from "../src/docs.ts";
import { ProjectStateTracker } from "../src/project-state.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCloseTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("cold tracker open with 38 closed worker Tickets performs no per-worker task history scans or duplicate Ticket reads", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => reply("Closed work done."), 200),
  });
  t.after(() => f.close());
  for (let i = 1; i <= 38; i++) {
    const started = await startTicket(f.project, { title: `Closed ${i}`, prompt: `Work ${i}.` });
    await waitFor(
      async () =>
        (await f.project.tickets.result(started.id, started.workerId)).text === "Closed work done.",
      `worker ${i} replied`,
    );
    await waitFor(async () => {
      try {
        return (await routerCloseTicket(f.project, started.id)).closedAt !== undefined;
      } catch {
        return false;
      }
    }, `ticket ${i} closed`);
  }
  await f.restart();
  const harness = f.project.harness;
  const expected = await f.project.snapshot();
  assert.equal(expected.tickets.length, 32);

  const storage = f.storage as unknown as {
    scanTasks: (...args: unknown[]) => Promise<unknown>;
  };
  const originalScan = storage.scanTasks.bind(f.storage);
  const originalSnapshot = harness.snapshot.bind(harness);
  let taskScans = 0;
  let unfilteredScans = 0;
  let ticketSnapshots = 0;
  let ticketIndexSnapshots = 0;
  const countsReads = new Set<unknown>();
  let sealedRuns = 0;
  storage.scanTasks = (...args: unknown[]) => {
    taskScans++;
    const query = args[0] as { status?: string } | undefined;
    if (!query?.status) unfilteredScans++;
    return originalScan(...args);
  };
  harness.snapshot = ((token: unknown, ...rest: unknown[]) => {
    if (token === ShellTaskCountsDoc) {
      assert.ok(
        !countsReads.has(rest[0]),
        "cold views must reuse the same per-worker count snapshot",
      );
      countsReads.add(rest[0]);
    }
    if (token === LiveDoc && rest[0] !== f.project.root.id) sealedRuns++;
    if (token === TicketDoc) ticketSnapshots++;
    if (token === TicketIndexDoc) ticketIndexSnapshots++;
    return Reflect.apply(originalSnapshot, harness, [token, ...rest]);
  }) as typeof harness.snapshot;
  try {
    const tracker = await ProjectStateTracker.open(harness, expected.projectId);
    try {
      const state = tracker.snapshot();
      assert.equal(state.tickets.length, 32);
      for (const row of state.tickets) {
        assert.equal(row.activeTasks, 0);
        assert.equal(row.failedTasks, 0);
      }
    } finally {
      await tracker.close();
    }
  } finally {
    storage.scanTasks = originalScan;
    harness.snapshot = originalSnapshot;
  }
  assert.equal(sealedRuns, 0, "a sealed Worker has no current run to load");
  assert.equal(unfilteredScans, 0, `expected 0 unfiltered task scans, got ${unfilteredScans}`);
  assert.equal(taskScans, 0, `expected 0 task scans on cold open, got ${taskScans}`);
  assert.equal(
    ticketSnapshots,
    38,
    `expected each stored Ticket read once, got ${ticketSnapshots}`,
  );
  assert.equal(
    ticketIndexSnapshots,
    1,
    `expected one TicketIndex snapshot, got ${ticketIndexSnapshots}`,
  );
});

test("Pi fault bypassing finish converges counts across doc, detail, overview, and task facts and does not block close", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      return last && messageText(last).endsWith("Start target")
        ? reply([call("bash", { command: "echo SHOULD_NOT_RUN", async: true })], {
            stopReason: "toolUse",
          })
        : reply("Submitted.");
    }, 10),
    project: {
      taskLogPath: () => {
        throw new Error("injected path failure");
      },
    },
  });
  t.after(() => f.close());
  const p = f.project;
  const started = await startTicket(p, { title: "Fault counts", prompt: "Start target" });
  const convId = workerConversationId(started.workerId);
  await waitFor(() => isProjectQuiet(p), "worker settles after a task fault");
  const [fact] = await p.backgroundTasks.listProject({ ticketId: started.id });
  assert.equal(fact?.status, "failed");
  assert.match(fact?.error ?? "", /injected path failure/);
  assert.deepEqual(await p.backgroundTasks.listProject({ status: "active" }), []);

  await waitFor(async () => {
    const [detail, doc, snapshot] = await Promise.all([
      p.tickets.get(started.id),
      p.harness.snapshot(ShellTaskCountsDoc, convId, BACKGROUND_CONTEXT),
      p.snapshot(),
    ]);
    const row = snapshot.tickets.find((item) => item.id === started.id);
    return (
      detail.activeTasks === 0 &&
      detail.failedTasks === 1 &&
      doc?.activeTaskIds.length === 0 &&
      doc.failedTasks === 1 &&
      row?.activeTasks === 0 &&
      row.failedTasks === 1
    );
  }, "counts converge to 0 active / 1 failed on detail, doc, and overview");

  const closed = await p.tickets.close(started.id);
  assert.ok(closed.closedAt, "converged counts do not permanently block Ticket close");

  const reopened = await f.restart();
  const coldSnapshot = await reopened.snapshot();
  const coldRow = coldSnapshot.tickets.find((item) => item.id === started.id);
  assert.equal(coldRow?.activeTasks, 0);
  assert.equal(coldRow?.failedTasks, 1);
  const coldDetail = await reopened.tickets.get(started.id);
  assert.equal(coldDetail.activeTasks, 0);
  assert.equal(coldDetail.failedTasks, 1);

  const [before, , racing] = await Promise.all([
    reopened.backgroundTasks.listProject({ ticketId: started.id }),
    reopened.tickets.delete(started.id),
    reopened.backgroundTasks.listProject({ ticketId: started.id }),
  ]);
  assert.deepEqual(before, [fact]);
  assert.deepEqual(racing, racing.length === 0 ? [] : before);

  assert.deepEqual(await reopened.backgroundTasks.listProject(), []);
  assert.deepEqual(await reopened.backgroundTasks.listProject({ ticketId: started.id }), []);
  assert.equal(
    await reopened.harness.snapshot(TicketDoc, started.id, BACKGROUND_CONTEXT),
    undefined,
    "listing past tasks must not create a new document at a retired Ticket address",
  );
});

test("counts, summaries, task lists, and close protection agree across async, handoff, failure, cancel, and restart", async (t) => {
  const nodeBin = JSON.stringify(process.execPath.replaceAll("\\", "/"));
  const okCmd = `${nodeBin} -e 'console.log("OK_ASYNC")'`;
  const failCmd = `${nodeBin} -e 'process.exit(7)'`;
  const longCmd = `${nodeBin} -e 'setInterval(() => {}, 1000)'`;
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.includes("Run ok async"))
        return reply([call("bash", { command: okCmd, async: true })], { stopReason: "toolUse" });
      if (text.includes("Run fail async"))
        return reply([call("bash", { command: failCmd, async: true })], { stopReason: "toolUse" });
      if (text.includes("Run long sync"))
        return reply([call("bash", { command: longCmd })], { stopReason: "toolUse" });
      if (text.includes("Run restart bg"))
        return reply([call("bash", { command: longCmd, async: true })], { stopReason: "toolUse" });
      return reply("Handled.");
    }, 60),
  });
  t.after(() => f.close());
  const p = f.project;

  const a = await startTicket(p, { title: "Lifecycle A", prompt: "Warm up" });
  const b = await startTicket(p, { title: "Restart B", prompt: "Warm up B" });
  await waitFor(() => isProjectQuiet(p), "both workers warm idle");

  const assertCounts = async (
    ticketId: typeof a.id,
    workerId: typeof a.workerId,
    activeTasks: number,
    failedTasks: number,
    label: string,
  ) => {
    const convId = workerConversationId(workerId);
    const owner = { kind: "worker" as const, ticketId, workerId };
    await waitFor(async () => {
      const [snapshot, detail, doc, projectActive, workerActive, pending] = await Promise.all([
        p.snapshot(),
        p.tickets.get(ticketId),
        p.harness.snapshot(ShellTaskCountsDoc, convId, BACKGROUND_CONTEXT),
        p.backgroundTasks.listProject({ status: "active", ticketId }),
        p.backgroundTasks.list(owner, { status: "active" }),
        p.harness.commit((tx) => pendingTasksInTx(tx, convId), BACKGROUND_CONTEXT),
      ]);
      const row = snapshot.tickets.find((item) => item.id === ticketId);
      return (
        row?.activeTasks === activeTasks &&
        row.failedTasks === failedTasks &&
        detail.activeTasks === activeTasks &&
        detail.failedTasks === failedTasks &&
        doc?.activeTaskIds.length === activeTasks &&
        doc.failedTasks === failedTasks &&
        projectActive.length === activeTasks &&
        workerActive.length === activeTasks &&
        pending.length === activeTasks
      );
    }, `${label}: consistent ${activeTasks}/${failedTasks}`);
  };

  const ownerA = { kind: "worker" as const, ticketId: a.id, workerId: a.workerId };
  const conv = await p.harness.conversation(workerConversationId(a.workerId), BACKGROUND_CONTEXT);
  assert.ok(conv);

  await conv.submit({ type: "input", content: "Run ok async" }, BACKGROUND_CONTEXT);
  await waitFor(
    async () =>
      (await p.backgroundTasks.list(ownerA, { status: "finished" })).some(
        (item) => item.command.includes("OK_ASYNC") && item.status === "completed",
      ),
    "async success finished",
  );
  await assertCounts(a.id, a.workerId, 0, 0, "async success");

  await conv.submit({ type: "input", content: "Run fail async" }, BACKGROUND_CONTEXT);
  await waitFor(async () => {
    const failed = await p.backgroundTasks.list(ownerA, { status: "finished" });
    return failed.some((item) => item.status === "failed" && item.exitCode === 7);
  }, "async failure finished");
  await assertCounts(a.id, a.workerId, 0, 1, "async failure");

  await conv.submit({ type: "input", content: "Run long sync" }, BACKGROUND_CONTEXT);
  const attachedId = await (async () => {
    let found: TaskId | undefined;
    await waitFor(async () => {
      const running = await p.harness.commit(
        (tx) =>
          tx.scanTasks(
            {
              conversationId: conv.id,
              kind: BACKGROUND_SHELL_TASK_NAME,
              status: "running",
            },
            50,
          ),
        BACKGROUND_CONTEXT,
      );
      const raw = running.items.find((task) => {
        if (!isOwnedShellTask(task, conv.id, task.id)) return false;
        return task.state.status === "running" && !task.state.checkpoint.detached;
      });
      found = raw?.id;
      return found !== undefined;
    }, "attached foreground running");
    assert.ok(found);
    return BackgroundTaskId.from(found);
  })();
  await waitFor(async () => {
    const tools = await p.harness.snapshot(LiveDoc, conv.id, BACKGROUND_CONTEXT);
    return (
      tools?.run !== undefined && tools.tools?.some((slot) => slot.status === "running") === true
    );
  }, "worker turn waiting on foreground tool");

  await assertCounts(a.id, a.workerId, 0, 1, "foreground attached hidden from counts");
  const handed = await p.backgroundTasks.handoff(ownerA, attachedId);
  assert.equal(handed.status === "running" || handed.status === "queued", true);
  await assertCounts(a.id, a.workerId, 1, 1, "foreground handed off counted once");
  await assert.rejects(p.tickets.close(a.id), { code: "ticket_busy" });

  const killed = await p.backgroundTasks.kill(ownerA, attachedId);
  assert.equal(killed.status, "cancelled");
  await assertCounts(a.id, a.workerId, 0, 1, "user kill cancels without new failure");

  const convB = await p.harness.conversation(workerConversationId(b.workerId), BACKGROUND_CONTEXT);
  assert.ok(convB);
  await convB.submit({ type: "input", content: "Run restart bg" }, BACKGROUND_CONTEXT);
  const bgB = await (async () => {
    let id: string | undefined;
    await waitFor(async () => {
      const active = await p.backgroundTasks.list(
        { kind: "worker", ticketId: b.id, workerId: b.workerId },
        { status: "active" },
      );
      const running = active.find((item) => item.status === "running");
      if (running) id = running.id;
      return running !== undefined;
    }, "restart candidate running");
    return BackgroundTaskId.parse(id);
  })();
  await assertCounts(b.id, b.workerId, 1, 0, "before restart running");

  const reopened = await f.restart();
  await waitFor(async () => {
    const record = await getConversationTask(
      reopened.harness,
      workerConversationId(b.workerId),
      bgB,
      BACKGROUND_CONTEXT,
    );
    if (record?.status !== "cancelled" || record.cancelReason !== "shutdown") return false;
    const [row, detail, doc] = await Promise.all([
      reopened.snapshot(),
      reopened.tickets.get(b.id),
      reopened.harness.snapshot(
        ShellTaskCountsDoc,
        workerConversationId(b.workerId),
        BACKGROUND_CONTEXT,
      ),
    ]);
    const summary = row.tickets.find((item) => item.id === b.id);
    return (
      summary?.activeTasks === 0 &&
      summary.failedTasks === 0 &&
      detail.activeTasks === 0 &&
      detail.failedTasks === 0 &&
      doc?.activeTaskIds.length === 0 &&
      doc.failedTasks === 0
    );
  }, "restart shutdown cancel settles cleanly with matching counts");
});

test("project subscriptions publish task phase changes even while active count is unchanged", async (t) => {
  const nodeBin = JSON.stringify(process.execPath.replaceAll("\\", "/"));
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Run phase task"))
        return reply(
          [call("bash", { command: `${nodeBin} -e 'setInterval(()=>{},1000)'`, async: true })],
          { stopReason: "toolUse" },
        );
      return reply("Started.");
    }, 10),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "Phase refresh", prompt: "Run phase task" });
  await waitFor(async () => (await p.tickets.get(a.id)).activeTasks === 1, "task counted active");
  const owner = { kind: "worker" as const, ticketId: a.id, workerId: a.workerId };
  const [active] = await p.backgroundTasks.list(owner, { status: "active" });
  assert.ok(active);
  await waitFor(async () => {
    const record = await getConversationTask(
      p.harness,
      workerConversationId(a.workerId),
      active.id,
      BACKGROUND_CONTEXT,
    );
    return record?.status === "running";
  }, "task running");

  const seen: { seq: number; activeTasks: number }[] = [];
  const unsubscribe = p.subscribe((state) => {
    const row = state.tickets.find((item) => item.id === a.id);
    if (row) seen.push({ seq: state.seq, activeTasks: row.activeTasks });
  });
  try {
    const before = await p.snapshot();
    await p.harness.abortTask(durableTaskIdOf(active.id), BACKGROUND_CONTEXT);
    await p.harness.waitForTask(durableTaskIdOf(active.id), BACKGROUND_CONTEXT);
    await waitFor(
      () =>
        seen.some((item) => item.seq > before.seq && item.activeTasks === 1) &&
        seen.some((item) => item.activeTasks === 0),
      "phase change and terminal count update both published",
    );
  } finally {
    unsubscribe();
  }
});

test("cold open reconciles stale activeTaskIds against point task facts with zero task scans", async (t) => {
  const nodeBin = JSON.stringify(process.execPath.replaceAll("\\", "/"));
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Run stale."))
        return reply([call("bash", { command: `${nodeBin} -e 'process.exit(0)'`, async: true })], {
          stopReason: "toolUse",
        });
      return reply("Done stale.");
    }, 10),
  });
  t.after(() => f.close());
  const started = await startTicket(f.project, { title: "Stale doc", prompt: "Run stale." });
  const convId = workerConversationId(started.workerId);
  const owner = { kind: "worker" as const, ticketId: started.id, workerId: started.workerId };
  let finishedId = "";
  await waitFor(async () => {
    const finished = await f.project.backgroundTasks.list(owner, { status: "finished" });
    finishedId = finished[0]?.id ?? "";
    return finishedId !== "";
  }, "task finished");
  const taskDurableId = durableTaskIdOf(BackgroundTaskId.parse(finishedId));
  await f.project.harness.commit(async (tx) => {
    const counts = await tx.doc(ShellTaskCountsDoc, convId);
    counts.activeTaskIds = [taskDurableId];
    counts.failedTasks = 0;
  }, BACKGROUND_CONTEXT);

  const harness = f.project.harness;
  const originalCommit = harness.commit.bind(harness);
  let scans = 0;
  let pointTaskReads = 0;
  const patchedCommit = (change: (tx: Tx) => unknown, context: Context) =>
    originalCommit((tx) => {
      const wrapped = new Proxy(tx, {
        get(targetTx, key) {
          if (key === "task") {
            return (...args: unknown[]) => {
              pointTaskReads++;
              return Reflect.apply(targetTx.task, targetTx, args as [TaskId]);
            };
          }
          if (key === "scanTasks") {
            return (...args: unknown[]) => {
              scans++;
              return Reflect.apply(targetTx.scanTasks, targetTx, args as never);
            };
          }
          const value = Reflect.get(targetTx, key, targetTx);
          return typeof value === "function" ? value.bind(targetTx) : value;
        },
      });
      return change(wrapped);
    }, context);
  harness.commit = patchedCommit as typeof harness.commit;
  try {
    const tracker = await ProjectStateTracker.open(harness, (await f.project.snapshot()).projectId);
    try {
      const row = tracker.snapshot().tickets.find((item) => item.id === started.id);
      assert.equal(row?.activeTasks, 0);
      assert.equal(row?.failedTasks, 0);
    } finally {
      await tracker.close();
    }
  } finally {
    harness.commit = originalCommit;
  }
  assert.equal(scans, 0, `expected zero task scans during stale reconcile, got ${scans}`);
  assert.equal(pointTaskReads, 1, `expected one point task read, got ${pointTaskReads}`);
  const doc = await harness.snapshot(ShellTaskCountsDoc, convId, BACKGROUND_CONTEXT);
  assert.deepEqual(doc?.activeTaskIds, []);
  assert.equal(doc?.activeTaskIds.length, 0);
});
