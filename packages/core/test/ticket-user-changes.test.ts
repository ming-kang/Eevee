import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { InboxDoc } from "@earendil-works/pi-durable";
import { parseNoticeData, SPEC_CHANGED_NOTE, WorkerId } from "@eevee/protocol";
import { WorkerRunDoc, WorkQueueDoc } from "../src/docs.ts";
import {
  enqueueReplyNoticeInTx,
  enqueueTicketUpdateInTx,
  RouterOutboxDoc,
} from "../src/router-outbox.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  type ProjectFixture,
  routerCloseTicket,
  routerCloseWorker,
  routerCreateTicket,
  routerEditTicket,
  routerSendTicket,
  startTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";

const nodeCommand = (script: string) =>
  `${JSON.stringify(process.execPath.replaceAll("\\", "/"))} -e '${script}'`;

async function routerNotices(p: ProjectFixture["project"]) {
  const { items } = await p.root.entries(
    { order: "ascending" },
    200,
    undefined,
    BACKGROUND_CONTEXT,
  );
  return items.flatMap((entry) => parseNoticeData(entry.data) ?? []);
}

async function ticketUpdates(p: ProjectFixture["project"]) {
  return (await routerNotices(p)).flatMap((n) => (n.type === "ticket_update" ? [n.body] : []));
}

test("a Ticket with a running background task cannot be deleted until the task stops", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      return last && messageText(last).endsWith("Start service.")
        ? reply(
            [call("bash", { command: nodeCommand("setTimeout(()=>{},30000)"), background: true })],
            { stopReason: "toolUse" },
          )
        : reply("Ready.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Service", prompt: "Start service." });
  await waitFor(async () => (await workerOf(p, id, workerId)).reply !== undefined, "reply");
  const owner = { kind: "ticket" as const, ticketId: id, workerId };
  const [task] = await p.backgroundTasks.list(owner, { status: "active" });
  assert.ok(task);
  await routerCloseWorker(p, workerId);
  await assert.rejects(p.tickets.delete(id), { code: "ticket_busy" });
  await p.backgroundTasks.kill(owner, task.id);
  await p.tickets.delete(id);
  const queue = await p.harness.snapshot(WorkQueueDoc, BACKGROUND_CONTEXT);
  assert.deepEqual(queue, { ticketIds: [], taskTicketIds: [] });
});

test("a task that outlives its Worker's reply reports back to that Worker, not as a Router ticket update", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Run tests.")) {
        return reply(
          [
            call("bash", {
              command: nodeCommand("setTimeout(()=>process.exit(3),500)"),
              background: true,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult") return reply("Tests are still running.");
      if (text.startsWith("Background task ")) return reply("Owner handled exit 3.");
      return reply("Router ack.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Tests", prompt: "Run tests." });
  await waitFor(
    async () => (await p.tickets.result(id, workerId)).text === "Tests are still running.",
    "initial reply",
  );
  assert.equal((await p.tickets.get(id)).activeTasks, 1);
  await waitFor(
    async () => (await p.tickets.result(id, workerId)).text === "Owner handled exit 3.",
    "owner received task end and replied",
  );
  await waitFor(() => isProjectQuiet(p), "quiet after owner task turn");
  assert.deepEqual(await ticketUpdates(p), []);
});

test("editing a Ticket neither interrupts a running Worker nor replaces its reply; the next send carries it", async (t) => {
  const gate = Promise.withResolvers<void>();
  let held = false;
  const inputs: string[] = [];
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Router]")) inputs.push(text);
      if (text.endsWith("Work.")) {
        held = true;
        await gate.promise;
        return reply("Real result.");
      }
      return reply(text.endsWith("Next.") ? "Follow-up." : "Noted.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const { id } = await routerCreateTicket(p, { content: "# Plan\n\n- [ ] Step\n" });
  const { workerId } = await routerSendTicket(p, id, { kind: "start", title: "Doer" }, "Work.");
  await waitFor(() => held, "Worker running");
  await routerEditTicket(p, id, { oldText: "- [ ]", newText: "- [x]" });
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "reply settled");
  assert.equal((await p.tickets.result(id, workerId)).text, "Real result.");
  assert.equal(inputs.length, 1);
  await routerSendTicket(p, id, { kind: "send", workerId }, "Next.");
  await waitFor(() => isProjectQuiet(p), "follow-up settled");
  assert.equal(inputs.length, 2);
  assert.ok(inputs[1]?.includes(SPEC_CHANGED_NOTE) && inputs[1].includes("- [x] Step"));
});

test("the Router is told once about each user edit, reopen and delete, but not about its own", async (t) => {
  const f = await openTestProject({ responses: fauxResponses(() => reply("Noted.")) });
  t.after(() => f.close());
  const p = f.project;
  const { id } = await routerCreateTicket(p, { content: "# Plan\n" });
  await routerEditTicket(p, id, { oldText: "Plan", newText: "Router plan" });
  await p.tickets.edit(id, { oldText: "Router plan", newText: "Router plan" });
  await waitFor(() => isProjectQuiet(p), "quiet");
  assert.deepEqual(await ticketUpdates(p), []);

  const steps = [
    {
      act: () => p.tickets.edit(id, { oldText: "Router plan", newText: "User plan" }),
      says: "edited",
    },
    { act: () => p.tickets.close(id), says: "closed" },
    { act: () => p.tickets.open(id), says: "reopened" },
    { act: () => p.tickets.delete(id), says: "deleted" },
  ];
  for (const [index, { act, says }] of steps.entries()) {
    await act();
    await waitFor(async () => (await ticketUpdates(p)).length === index + 1, says);
    assert.ok((await ticketUpdates(p))[index]?.startsWith(`User ${says} Ticket ${id}.`));
  }
});

test("user edits and reopens while idle enter Router context with zero model calls", async (t) => {
  const f = await openTestProject({ responses: fauxResponses(() => reply("Unexpected run."), 20) });
  t.after(() => f.close());
  const p = f.project;
  const { id } = await routerCreateTicket(p, { content: "# Plan\n" });
  await routerCloseTicket(p, id);
  await p.settled();
  const callsBefore = f.faux.state.callCount;

  await p.tickets.open(id);
  await waitFor(async () => (await ticketUpdates(p)).length === 1, "reopen update in transcript");
  await p.settled();
  await p.root.waitForIdle(BACKGROUND_CONTEXT);

  await p.tickets.edit(id, { oldText: "Plan", newText: "User plan" });
  await waitFor(async () => (await ticketUpdates(p)).length === 2, "edit update in transcript");
  await p.settled();
  await p.root.waitForIdle(BACKGROUND_CONTEXT);

  assert.equal(f.faux.state.callCount, callsBefore);
  const contextTexts = (await p.root.context(BACKGROUND_CONTEXT)).messages.map(messageText);
  assert.ok(contextTexts.some((text) => text.includes(`User reopened Ticket ${id}.`)));
  assert.ok(contextTexts.some((text) => text.includes(`User edited Ticket ${id}.`)));
});

test("a user edit during a running Router does not add a model turn", async (t) => {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user" && messageText(last) === "hold") {
        entered.resolve();
        await gate.promise;
        return reply("Held run finished.");
      }
      return reply("Unexpected extra model turn.");
    }, 20),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const { id } = await routerCreateTicket(p, { content: "# Draft\n" });
  await p.router.send("hold");
  await entered.promise;
  const callsBefore = f.faux.state.callCount;

  await p.tickets.edit(id, { oldText: "Draft", newText: "Updated draft" });
  await waitFor(async () => {
    const inbox = await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT);
    return (
      inbox?.items.some((item) => JSON.stringify(item).includes("User edited Ticket")) ?? false
    );
  }, "edit delivered to Router inbox or context");
  assert.equal(f.faux.state.callCount, callsBefore);

  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "Router settled after held run");
  assert.equal(f.faux.state.callCount, callsBefore);
  assert.equal(
    (await ticketUpdates(p)).filter((body) => body.startsWith("User edited Ticket")).length,
    1,
  );
});

test("user close steers a busy Router but an idle close adds no model run", async (t) => {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const requests: string[][] = [];
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const users = ctx.messages.filter((message) => message.role === "user").map(messageText);
      requests.push(users);
      const last = lastNonSystem(ctx);
      if (last?.role === "user" && messageText(last) === "hold") {
        entered.resolve();
        await gate.promise;
        return reply("Held run finished.");
      }
      return reply("Direction noted.");
    }, 20),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const busyTicket = await routerCreateTicket(p, { content: "# Busy close\n" });
  await p.router.send("hold");
  await entered.promise;

  const closed = await p.tickets.close(busyTicket.id);
  assert.ok(closed.closedAt !== undefined);
  await waitFor(async () => {
    const inbox = await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT);
    return (
      inbox?.items.some(
        (item) => item.mode === "steer" && JSON.stringify(item).includes("User closed Ticket"),
      ) ?? false
    );
  }, "close queued as steer");

  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "busy close steer handled");
  assert.ok(
    requests.some((messages) =>
      messages.some((text) => text.includes(`User closed Ticket ${busyTicket.id}.`)),
    ),
    "a model request saw the close direction",
  );

  const idleTicket = await routerCreateTicket(p, { content: "# Idle close\n" });
  const callsBeforeIdleClose = f.faux.state.callCount;
  await p.tickets.close(idleTicket.id);
  await waitFor(async () => {
    const entries = await p.root.context(BACKGROUND_CONTEXT);
    return entries.messages.some((message) =>
      messageText(message).includes(`User closed Ticket ${idleTicket.id}.`),
    );
  }, "idle close in model context");
  await p.settled();
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal(f.faux.state.callCount, callsBeforeIdleClose);
});

test("consecutive undelivered user edits coalesce into the latest direction", async (t) => {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user" && messageText(last) === "hold") {
        entered.resolve();
        await gate.promise;
      }
      return reply("Done.");
    }, 20),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const { id } = await routerCreateTicket(p, { content: "v0" });
  await p.router.send("hold");
  await entered.promise;
  const callsBefore = f.faux.state.callCount;

  await p.tickets.edit(id, { oldText: "v0", newText: "v1" });
  await p.tickets.edit(id, { oldText: "v1", newText: "v2" });
  await p.tickets.edit(id, { oldText: "v2", newText: "v3" });
  await waitFor(async () => {
    const outbox = await p.harness.snapshot(RouterOutboxDoc, BACKGROUND_CONTEXT);
    return (outbox?.pending.length ?? 0) === 0;
  }, "edits moved out of Router outbox");

  const inbox = await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT);
  const editItems = (inbox?.items ?? []).filter((item) =>
    JSON.stringify(item).includes(`User edited Ticket ${id}.`),
  );
  assert.equal(editItems.length, 1, "only one undelivered edit update is queued");

  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "Router settled after coalesced edits");
  assert.equal(f.faux.state.callCount, callsBefore);
  assert.equal(
    (await ticketUpdates(p)).filter((body) => body.startsWith(`User edited Ticket ${id}.`)).length,
    1,
  );
  assert.equal((await p.tickets.get(id)).content, "v3");
});

test("a passive edit and a Worker reply batch into at most one model run", async (t) => {
  const seenUserMessages: string[][] = [];
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      seenUserMessages.push(
        ctx.messages.filter((message) => message.role === "user").map(messageText),
      );
      return reply("Handled the batch.");
    }, 20),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id } = await routerCreateTicket(p, { content: "# Batch\n" });
  await p.settled();

  await p.harness.commit(async (tx) => {
    await enqueueTicketUpdateInTx(
      tx,
      id,
      `User edited Ticket ${id}. Read it before continuing.`,
      Date.now(),
      "passive",
    );
    await enqueueReplyNoticeInTx(
      tx,
      {
        ticketId: id,
        workerId: WorkerId.from(77),
        status: "replied",
        title: "Batch",
        body: "Worker finished the batch.",
        answerEntryId: 1,
        editedPaths: [],
      },
      Date.now(),
      false,
    );
  }, BACKGROUND_CONTEXT);

  await waitFor(() => isProjectQuiet(p), "batched edit and reply delivered");
  assert.equal(f.faux.state.callCount, 1);
  assert.equal(seenUserMessages.length, 1);
  assert.ok(
    seenUserMessages[0]?.some((text) => text.includes(`User edited Ticket ${id}.`)),
    "the Worker reply run also received the passive edit",
  );
  assert.ok(seenUserMessages[0]?.some((text) => text.includes("Worker finished the batch.")));
});

test("outbox passive updates never merge across an intervening close steer", async (t) => {
  let verifiedUsers: string[] = [];
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last && messageText(last) === "Verify FIFO sequence") {
        verifiedUsers = ctx.messages.filter((m) => m.role === "user").map(messageText);
      }
      return reply("Verified.");
    }, 20),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id } = await routerCreateTicket(p, { content: "# FIFO\n" });
  await p.settled();
  const editBody = `User edited Ticket ${id}. Edit-before-close marker.`;
  const closeBody = `User closed Ticket ${id}. Do not reopen it unless the user asks.`;
  const reopenBody = `User reopened Ticket ${id}. Reopen-after-close marker.`;

  await p.harness.commit(async (tx) => {
    await enqueueTicketUpdateInTx(tx, id, editBody, Date.now(), "passive");
    await enqueueTicketUpdateInTx(tx, id, closeBody, Date.now(), "steer");
    await enqueueTicketUpdateInTx(tx, id, reopenBody, Date.now(), "passive");
  }, BACKGROUND_CONTEXT);
  await p.settled();
  await p.root.waitForIdle(BACKGROUND_CONTEXT);

  await p.router.send("Verify FIFO sequence");
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  const editIndex = verifiedUsers.findIndex((text) => text.includes(editBody));
  const closeIndex = verifiedUsers.findIndex((text) => text.includes(closeBody));
  const reopenIndex = verifiedUsers.findIndex((text) => text.includes(reopenBody));
  assert.ok(
    editIndex >= 0 && closeIndex >= 0 && reopenIndex >= 0,
    `context missing notices: ${verifiedUsers.join("\n")}`,
  );
  assert.ok(
    editIndex < closeIndex && closeIndex < reopenIndex,
    `context out of order: ${editIndex}, ${closeIndex}, ${reopenIndex}`,
  );
});

test("a reopen after a busy close steer waits for placement and stays after close in context", async (t) => {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let verifiedUsers: string[] = [];
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text === "hold") {
        entered.resolve();
        await gate.promise;
        return reply("Held run finished.");
      }
      if (text === "Verify close reopen order") {
        verifiedUsers = ctx.messages.filter((m) => m.role === "user").map(messageText);
      }
      return reply("Noted.");
    }, 20),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const { id } = await routerCreateTicket(p, { content: "# Order\n" });
  await p.router.send("hold");
  await entered.promise;

  await p.tickets.close(id);
  await waitFor(async () => {
    const inbox = await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT);
    return (
      inbox?.items.some(
        (item) =>
          item.mode === "steer" && JSON.stringify(item).includes(`User closed Ticket ${id}.`),
      ) ?? false
    );
  }, "close steer queued in InboxDoc");
  await p.settled();

  await p.tickets.open(id);
  await p.settled();
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "close and reopen delivered");

  await p.router.send("Verify close reopen order");
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  const closeIndex = verifiedUsers.findIndex((text) => text.includes(`User closed Ticket ${id}.`));
  const reopenIndex = verifiedUsers.findIndex((text) =>
    text.includes(`User reopened Ticket ${id}.`),
  );
  assert.ok(closeIndex >= 0 && reopenIndex >= 0, verifiedUsers.join("\n"));
  assert.ok(
    closeIndex < reopenIndex,
    `close/reopen context order wrong: ${closeIndex}, ${reopenIndex}`,
  );
  assert.equal((await p.tickets.get(id)).closedAt, undefined);
});

test("an idle close with queued non-write inputs rides their run without cutting ahead", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(async (ctx, options) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text === "hold") {
        await new Promise<void>((resolve) => {
          if (options?.signal?.aborted) resolve();
          else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return reply("Aborted.");
      }
      return reply("Handled.");
    }, 20),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id } = await routerCreateTicket(p, { content: "# Idle queued\n" });
  await p.router.send("hold");
  await waitFor(async () => {
    const inbox = await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT);
    return inbox?.items.length === 0;
  }, "initial input placed");
  await p.harness.commit(async (tx) => {
    await p.root.admit(tx, {
      type: "input",
      content: "Earlier queued follow-up",
      whenBusy: "followUp",
      onAbort: "keep",
    });
  }, BACKGROUND_CONTEXT);
  await p.root.abort(BACKGROUND_CONTEXT);
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.ok((await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT))?.items.length);

  const callsBeforeClose = f.faux.state.callCount;
  await p.tickets.close(id);
  await waitFor(() => isProjectQuiet(p), "idle close delivered with existing queued input");
  const callsForCloseAndQueue = f.faux.state.callCount - callsBeforeClose;
  assert.equal(callsForCloseAndQueue, 1);

  const modelContext = (await p.root.context(BACKGROUND_CONTEXT)).messages.map(messageText);
  const followUpIndex = modelContext.findIndex((text) => text.includes("Earlier queued follow-up"));
  const closeIndex = modelContext.findIndex((text) => text.includes(`User closed Ticket ${id}.`));
  assert.ok(followUpIndex >= 0 && closeIndex >= 0, modelContext.join("\n"));
  assert.ok(
    followUpIndex < closeIndex,
    `queued follow-up/close context order wrong: ${followUpIndex}, ${closeIndex}`,
  );
});

test("an edit cannot empty a Ticket", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { id } = await routerCreateTicket(f.project, { content: "# Plan" });
  await assert.rejects(routerEditTicket(f.project, id, { oldText: "# Plan", newText: " \n" }), {
    code: "invalid_request",
  });
  assert.equal((await f.project.tickets.get(id)).content, "# Plan");
});

test("a closed running Worker stays in the work queue until its run and tasks have stopped", async (t) => {
  let running = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx, options) => {
      const last = lastNonSystem(ctx);
      if (last && messageText(last).endsWith("Go."))
        return reply(
          [call("bash", { command: nodeCommand("setTimeout(()=>{},30000)"), background: true })],
          { stopReason: "toolUse" },
        );
      if (last?.role !== "toolResult") return reply("Noted.");
      running = true;
      await new Promise<void>((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      return reply("Late.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Stop", prompt: "Go." });
  await waitFor(() => running, "run with a task");
  await routerCloseWorker(p, workerId, { stopTasks: true });
  const queue = async () => p.harness.snapshot(WorkQueueDoc, BACKGROUND_CONTEXT);
  await waitFor(async () => (await queue())?.ticketIds.length === 0, "teardown finished");
  const run = await p.harness.snapshot(
    WorkerRunDoc,
    workerConversationId(workerId),
    BACKGROUND_CONTEXT,
  );
  assert.equal(run?.stopping, undefined);
  assert.equal((await p.tickets.get(id)).activeTasks, 0);
  await p.tickets.delete(id);
});
