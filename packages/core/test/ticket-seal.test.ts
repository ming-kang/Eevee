import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { type Cursor, type Harness, InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { AgentScheduleDoc, WorkerRunDoc } from "../src/docs.ts";
import type { ProjectError } from "../src/errors.ts";
import { closeTicketInTx } from "../src/ticket-closure.ts";
import { requireTicketInTx } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCloseTicket,
  routerCloseWorker,
  routerCreateTicket,
  routerOpenTicket,
  routerSendTicket,
  startTicket,
  userCloseTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";

const nodeBin = JSON.stringify(process.execPath.replaceAll("\\", "/"));

function cleanupTaskCount(harness: Harness): Promise<number> {
  return harness.commit(async (tx) => {
    let count = 0;
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanTasks({ kind: "eevee.worker-cleanup" }, 100, cursor);
      count += page.items.length;
      cursor = page.next;
    } while (cursor);
    return count;
  }, BACKGROUND_CONTEXT);
}

test("normal Ticket close seals all idle Workers in one commit without cleanup tasks, reopen never revives and data stays readable", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => reply("Findings preserved."), 30),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "Alpha", prompt: "Alpha work." });
  const b = await routerSendTicket(
    p,
    a.id,
    { kind: "start", profile: "Balanced", title: "Beta" },
    "Beta work.",
  );
  const other = await startTicket(p, { title: "Other", prompt: "Other work." });
  await waitFor(() => isProjectQuiet(p), "all Workers replied and idle");

  assert.equal(await cleanupTaskCount(p.harness), 0);
  const closed = await routerCloseTicket(p, a.id);
  assert.ok(closed.closedAt !== undefined);
  assert.deepEqual(
    closed.workers.map((w) => w.closedAt),
    [closed.closedAt, closed.closedAt],
  );
  assert.ok(closed.workers.every((w) => w.activity === "closed"));
  assert.equal(await cleanupTaskCount(p.harness), 0, "idle sealing creates no cleanup tasks");

  for (const wid of [a.workerId, b.workerId]) {
    const convId = workerConversationId(wid);
    const runState = await p.harness.snapshot(WorkerRunDoc, convId, BACKGROUND_CONTEXT);
    assert.equal(runState?.stopping, undefined);
    assert.equal(await p.tickets.result(a.id, wid).then((r) => r.text), "Findings preserved.");
    const entries = await p.agents.entries(
      { kind: "worker", ticketId: a.id, workerId: wid },
      { order: "ascending" },
      100,
    );
    assert.ok(entries.items.some((e) => e.model?.some((m) => m.role === "assistant")));
  }
  assert.equal((await workerOf(p, other.id, other.workerId)).closedAt, undefined);
  assert.deepEqual(await userCloseTicket(p, a.id), closed);

  const reopened = await routerOpenTicket(p, a.id);
  assert.equal(reopened.closedAt, undefined);
  assert.deepEqual(
    reopened.workers.map((w) => w.closedAt !== undefined),
    [true, true],
  );
  const historyAfterReopen = await p.agents.entries(
    { kind: "worker", ticketId: a.id, workerId: a.workerId },
    { order: "ascending" },
    100,
  );
  assert.ok(historyAfterReopen.items.some((e) => e.model?.some((m) => m.role === "assistant")));
  await assert.rejects(
    routerSendTicket(p, a.id, { kind: "send", workerId: a.workerId }, "Resume old Worker?"),
    /closed/,
  );

  const fresh = await routerSendTicket(
    p,
    a.id,
    { kind: "start", profile: "Balanced", title: "Fresh" },
    "Fresh work.",
  );
  assert.notEqual(fresh.workerId, a.workerId);
  await waitFor(() => isProjectQuiet(p), "fresh Worker replied");
  const userClosed = await userCloseTicket(p, a.id);
  assert.ok(userClosed.closedAt !== undefined);
  assert.ok(userClosed.workers.every((w) => w.closedAt !== undefined));
  assert.equal(await cleanupTaskCount(p.harness), 0);
});

test("normal Ticket close refuses a running Worker atomically without sealing idle peers", async (t) => {
  const gate = Promise.withResolvers<void>();
  let entered = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user" && messageText(last).endsWith("Hold B.")) {
        entered = true;
        await gate.promise;
      }
      return reply("Worker reply.");
    }, 30),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const a = await startTicket(p, { title: "IdleA", prompt: "Quick A." });
  const b = await routerSendTicket(
    p,
    a.id,
    { kind: "start", profile: "Balanced", title: "BusyB" },
    "Hold B.",
  );
  await waitFor(() => entered, "B model running");
  await waitFor(async () => (await workerOf(p, a.id, a.workerId)).activity === "idle", "A idle");

  await assert.rejects(userCloseTicket(p, a.id), { code: "ticket_busy" });
  const after = await p.tickets.get(a.id);
  assert.equal(after.closedAt, undefined);
  assert.equal(after.workers.find((w) => w.id === a.workerId)?.closedAt, undefined);
  assert.equal(after.workers.find((w) => w.id === b.workerId)?.closedAt, undefined);

  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "B finished and quiet");
  const closed = await userCloseTicket(p, a.id);
  assert.ok(closed.workers.every((w) => w.closedAt !== undefined));
});

test("normal Ticket close refuses queued schedule items and preserves queue.items", async (t) => {
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses(() => reply("Never started."), 10),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Queued", prompt: "Wait for quota." });
  const second = await routerSendTicket(
    p,
    id,
    { kind: "start", profile: "Balanced", title: "Also queued" },
    "Wait too.",
  );
  const beforeItems = (await p.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT))?.items ?? [];
  assert.ok(beforeItems.some((item) => item.conversationId === workerConversationId(workerId)));

  await assert.rejects(userCloseTicket(p, id), (error: Error & { code?: string }) => {
    assert.equal(error.code, "ticket_busy");
    const blockers = (error as unknown as ProjectError).toApiError().blockers ?? [];
    for (const blocked of [workerId, second.workerId])
      assert.ok(
        blockers.some((item) => item.workerId === blocked && item.reasons.includes("queued_work")),
        JSON.stringify(blockers),
      );
    return true;
  });
  assert.equal((await p.tickets.get(id)).closedAt, undefined);
  assert.equal((await workerOf(p, id, workerId)).closedAt, undefined);
  const afterItems = (await p.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT))?.items ?? [];
  assert.deepEqual(afterItems, beforeItems, "queued schedule items are not dropped on refusal");
});

test("normal Ticket close refuses an idle-looking Worker with active background tasks", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Run service.")) {
        return reply(
          [
            call("bash", {
              command: `${nodeBin} -e "setInterval(()=>{},1000)"`,
              async: true,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult") return reply("Service running in background.");
      return reply("Noted.");
    }, 30),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Svc", prompt: "Run service." });
  const owner = { kind: "worker" as const, ticketId: id, workerId };
  await waitFor(async () => {
    const w = await workerOf(p, id, workerId);
    return (
      w.activity === "idle" &&
      (await p.backgroundTasks.list(owner, { status: "active" })).length === 1
    );
  }, "Worker idle with active background service");

  await assert.rejects(userCloseTicket(p, id), { code: "ticket_busy" });
  assert.equal((await p.tickets.get(id)).closedAt, undefined);
  assert.equal((await workerOf(p, id, workerId)).closedAt, undefined);

  for (const task of await p.backgroundTasks.list(owner, { status: "active" })) {
    await p.backgroundTasks.kill(owner, task.id);
  }
  await waitFor(
    async () => (await isProjectQuiet(p)) && (await p.tickets.get(id)).activeTasks === 0,
    "task stopped",
  );
  const closed = await userCloseTicket(p, id);
  assert.ok(closed.closedAt !== undefined);
  assert.equal(closed.workers[0]?.closedAt, closed.closedAt);
  assert.equal(await cleanupTaskCount(p.harness), 0);
});

test("normal Ticket close protects undelivered deliveryFrom cursor until delivered", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => reply("Done."), 20),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "CursorA", prompt: "A." });
  const b = await routerSendTicket(
    p,
    a.id,
    { kind: "start", profile: "Balanced", title: "CursorB" },
    "B.",
  );
  await waitFor(() => isProjectQuiet(p), "both replied");
  const convB = workerConversationId(b.workerId);
  assert.ok((await workerOf(p, a.id, b.workerId)).reply !== undefined);

  let cursorValue = 0;
  await p.harness.commit(async (tx) => {
    const entryId = await tx.latestEntryId(convB);
    assert.ok(entryId !== undefined);
    (await tx.doc(AgentScheduleDoc)).deliveryFrom[convB] = entryId;
    const stored = await requireTicketInTx(tx, a.id);
    await assert.rejects(closeTicketInTx(tx, stored, Date.now()), { code: "ticket_busy" });
    assert.ok(stored.workers.every((w) => w.closedAt === undefined));
    cursorValue = entryId;
  }, BACKGROUND_CONTEXT);
  assert.equal((await p.tickets.get(a.id)).closedAt, undefined);
  assert.equal(
    (await p.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT))?.deliveryFrom[convB],
    cursorValue,
  );

  await p.harness.commit(async (tx) => {
    delete (await tx.doc(AgentScheduleDoc)).deliveryFrom[convB];
  }, BACKGROUND_CONTEXT);
  const closed = await userCloseTicket(p, a.id);
  assert.ok(closed.closedAt !== undefined);
  assert.ok(closed.workers.every((w) => w.closedAt !== undefined));
});

test("failed Worker with retained Inbox guidance blocks close without swallowing input, explicit worker close terminates it", async (t) => {
  const gate = Promise.withResolvers<void>();
  let held = false;
  const f = await openTestProject({
    project: { settings: { retry: { enabled: false } } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Hold then fail.")) {
        held = true;
        await gate.promise;
        return reply("", { stopReason: "error", errorMessage: "injected failure" });
      }
      return reply("Fine.");
    }, 30),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const { id } = await routerCreateTicket(p, { content: "# Failure retention\n" });
  const failing = await routerSendTicket(
    p,
    id,
    { kind: "start", profile: "Balanced", title: "Failing" },
    "Hold then fail.",
  );
  const peer = await routerSendTicket(
    p,
    id,
    { kind: "start", profile: "Balanced", title: "Peer" },
    "Peer ok.",
  );
  await waitFor(() => held, "failing Worker model held");

  const convId = workerConversationId(failing.workerId);
  const conversation = await p.harness.conversation(convId, BACKGROUND_CONTEXT);
  assert.ok(conversation);
  await p.harness.commit(
    (tx) =>
      conversation.admit(tx, {
        type: "input",
        content: "GUIDANCE_AFTER_FAILURE",
        whenBusy: "followUp",
        onAbort: "keep",
        requestId: "test-retained-guidance",
      }),
    BACKGROUND_CONTEXT,
  );
  gate.resolve();
  await waitFor(async () => {
    const live = await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT);
    const w = await workerOf(p, id, failing.workerId);
    return live?.run === undefined && live?.runFailure !== undefined && w.failure !== undefined;
  }, "run failed and failure delivered to Router");
  await p.settled();
  assert.equal(
    (await p.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT))?.deliveryFrom[convId],
    undefined,
  );
  const inboxBefore = await p.harness.snapshot(InboxDoc, convId, BACKGROUND_CONTEXT);
  assert.ok(
    inboxBefore?.items.some((item) => JSON.stringify(item).includes("GUIDANCE_AFTER_FAILURE")),
  );

  await assert.rejects(userCloseTicket(p, id), (error: Error & { code?: string }) => {
    assert.equal(error.code, "ticket_busy");
    const blockers = (error as unknown as ProjectError).toApiError().blockers ?? [];
    assert.deepEqual(
      blockers
        .filter((item) => item.reasons.includes("unread_guidance"))
        .map((item) => item.workerId),
      [failing.workerId],
    );
    return true;
  });
  assert.equal((await p.tickets.get(id)).closedAt, undefined);
  assert.equal(
    (await workerOf(p, id, peer.workerId)).closedAt,
    undefined,
    "peer not partially sealed",
  );
  const inboxAfter = await p.harness.snapshot(InboxDoc, convId, BACKGROUND_CONTEXT);
  assert.deepEqual(inboxAfter?.items, inboxBefore?.items, "retained guidance not swallowed");

  const terminated = await p.tickets.closeWorker(id, failing.workerId);
  assert.equal(terminated.closed, true);
  await waitFor(async () => {
    const state = await p.harness.snapshot(WorkerRunDoc, convId, BACKGROUND_CONTEXT);
    const inbox = await p.harness.snapshot(InboxDoc, convId, BACKGROUND_CONTEXT);
    return state?.stopping === undefined && (inbox?.items.length ?? 0) === 0;
  }, "explicit worker close cleanup discarded guidance and cleared stopping");

  const closed = await userCloseTicket(p, id);
  assert.ok(closed.closedAt !== undefined);
  assert.ok(closed.workers.every((w) => w.closedAt !== undefined));
});

test("Ticket close refuses a closed Worker whose cleanup marker is still set", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => reply("Ready."), 20),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "SealAfterClean", prompt: "Go." });
  await waitFor(() => isProjectQuiet(p), "Worker replied");
  await routerCloseWorker(p, a.workerId);
  await waitFor(async () => {
    const state = await p.harness.snapshot(
      WorkerRunDoc,
      workerConversationId(a.workerId),
      BACKGROUND_CONTEXT,
    );
    return state?.stopping === undefined;
  }, "initial worker close cleanup settled");

  const convId = workerConversationId(a.workerId);
  await p.harness.commit(async (tx) => {
    (await tx.doc(WorkerRunDoc, convId)).stopping = true;
  }, BACKGROUND_CONTEXT);
  await assert.rejects(userCloseTicket(p, a.id), { code: "ticket_busy" });
  assert.equal((await p.tickets.get(a.id)).closedAt, undefined);
  await p.harness.commit(async (tx) => {
    delete (await tx.doc(WorkerRunDoc, convId)).stopping;
  }, BACKGROUND_CONTEXT);

  const closed = await userCloseTicket(p, a.id);
  assert.ok(closed.closedAt !== undefined);
});

test("concurrent send and close never seal a busy Worker or lose accepted input", async (t) => {
  const gate = Promise.withResolvers<void>();
  let entered = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.endsWith("Initial hold.")) {
        entered = true;
        await gate.promise;
      }
      return reply(`Answered: ${text.split("\n").at(-1)}`);
    }, 30),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Race", prompt: "Initial hold." });
  await waitFor(() => entered, "Worker running");

  const [closeResult, sent] = await Promise.all([
    userCloseTicket(p, id).catch((error: unknown) => error),
    routerSendTicket(p, id, { kind: "send", workerId }, "RACE_GUIDANCE"),
  ]);
  assert.ok(
    closeResult instanceof Error && "code" in closeResult && closeResult.code === "ticket_busy",
  );
  assert.equal(sent.workerId, workerId);
  assert.equal((await p.tickets.get(id)).closedAt, undefined);
  assert.equal((await workerOf(p, id, workerId)).closedAt, undefined);

  gate.resolve();
  await waitFor(async () => {
    if (!(await isProjectQuiet(p))) return false;
    const { items } = await p.agents.entries(
      { kind: "worker", ticketId: id, workerId },
      { order: "ascending" },
      100,
    );
    return JSON.stringify(items).includes("RACE_GUIDANCE");
  }, "accepted racing guidance processed by Worker");
  const closed = await userCloseTicket(p, id);
  assert.ok(closed.closedAt !== undefined);
});
