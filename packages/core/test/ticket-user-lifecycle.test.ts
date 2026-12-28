import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { InboxDoc } from "@earendil-works/pi-durable";
import { parseNoticeData, type TicketId } from "@eevee/protocol";
import { WorkerRunDoc } from "../src/docs.ts";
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
  userCloseTicket,
  userDeleteTicket,
  userOpenTicket,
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

test("a Ticket with a running background task cannot be closed or deleted until the task stops", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      return last && messageText(last).endsWith("Start service.")
        ? reply([call("bash", { command: nodeCommand("setTimeout(()=>{},30000)"), async: true })], {
            stopReason: "toolUse",
          })
        : reply("Ready.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Service", prompt: "Start service." });
  await waitFor(async () => (await workerOf(p, id, workerId)).reply !== undefined, "reply");
  const owner = { kind: "worker" as const, ticketId: id, workerId };
  const [task] = await p.backgroundTasks.list(owner, { status: "active" });
  assert.ok(task);
  await routerCloseWorker(p, workerId);
  await assert.rejects(userDeleteTicket(p, id), { code: "ticket_busy" });
  await assert.rejects(userCloseTicket(p, id), { code: "ticket_busy" });
  await p.backgroundTasks.kill(owner, task.id);
  await waitFor(() => isProjectQuiet(p), "Worker processed the task cancellation");
  await userCloseTicket(p, id);
  await userDeleteTicket(p, id);
  await assert.rejects(p.tickets.get(id), { code: "ticket_not_found" });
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
              async: true,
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

test("Router edit neither interrupts a running Worker nor sets pendingTicketChange or auto briefs", async (t) => {
  const gate = Promise.withResolvers<void>();
  let held = false;
  const inputs: string[] = [];
  let ticketId: TicketId | undefined;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.endsWith("Edit via tool.") && ticketId) {
        return reply(
          [
            call("ticket", {
              action: "edit",
              ticketId,
              revision: 1,
              edits: [{ oldText: "- [ ]", newText: "- [x]" }],
            }),
          ],
          {
            stopReason: "toolUse",
          },
        );
      }
      if (last?.role === "toolResult" && last.toolName === "ticket") return reply("Edited Ticket.");
      if (text.endsWith("Work.") || text.endsWith("Next.")) inputs.push(text);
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
  ticketId = id;
  const { workerId } = await routerSendTicket(
    p,
    id,
    { kind: "start", profile: "Balanced", title: "Doer" },
    "Work.",
  );
  await waitFor(() => held, "Worker running");
  await p.router.send("Edit via tool.");
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.match((await p.tickets.get(id)).content, /- \[x\] Step/);
  const runState = await p.harness.snapshot(
    WorkerRunDoc,
    workerConversationId(workerId),
    BACKGROUND_CONTEXT,
  );
  assert.ok(runState);
  assert.equal("pendingTicketChange" in runState, false);
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "reply settled");
  assert.equal((await p.tickets.result(id, workerId)).text, "Real result.");
  assert.deepEqual(await ticketUpdates(p), []);
  assert.equal(inputs.length, 1);

  await routerSendTicket(p, id, { kind: "send", workerId }, "Next.");
  await waitFor(() => isProjectQuiet(p), "follow-up settled");
  assert.equal(inputs[1], "[Router]\nNext.");
  assert.deepEqual(await ticketUpdates(p), []);
});

test("user lifecycle notifications cover close, reopen and delete while Router edit is silent", async (t) => {
  const f = await openTestProject({ responses: fauxResponses(() => reply("Noted.")) });
  t.after(() => f.close());
  const p = f.project;
  assert.equal("edit" in p.tickets, false);
  const { id } = await routerCreateTicket(p, { content: "# Plan\n" });
  await routerEditTicket(p, id, { oldText: "Plan", newText: "Router plan" });
  await p.settled();
  assert.deepEqual(await ticketUpdates(p), []);

  const steps = [
    { act: () => userCloseTicket(p, id), says: "closed" },
    { act: () => userOpenTicket(p, id), says: "reopened" },
    { act: () => userCloseTicket(p, id), says: "closed" },
    { act: () => userDeleteTicket(p, id), says: "deleted" },
  ];
  for (const [index, { act, says }] of steps.entries()) {
    await act();
    await waitFor(async () => (await ticketUpdates(p)).length === index + 1, says);
    assert.ok((await ticketUpdates(p))[index]?.startsWith(`User ${says} Ticket ${id}.`));
  }
});

test("user reopen while idle enters Router context with zero model calls", async (t) => {
  const f = await openTestProject({ responses: fauxResponses(() => reply("Unexpected run."), 20) });
  t.after(() => f.close());
  const p = f.project;
  const { id } = await routerCreateTicket(p, { content: "# Plan\n" });
  await routerCloseTicket(p, id);
  await p.settled();
  const callsBefore = f.faux.state.callCount;

  await userOpenTicket(p, id);
  await waitFor(async () => (await ticketUpdates(p)).length === 1, "reopen update in transcript");
  await p.settled();
  await p.root.waitForIdle(BACKGROUND_CONTEXT);

  assert.equal(f.faux.state.callCount, callsBefore);
  const contextTexts = (await p.root.context(BACKGROUND_CONTEXT)).messages.map(messageText);
  assert.ok(contextTexts.some((text) => text.includes(`User reopened Ticket ${id}.`)));
  assert.ok(!contextTexts.some((text) => text.includes("User edited Ticket")));
});

test("Router edit during a running Router adds no Router inbox item or model turn", async (t) => {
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

  await routerEditTicket(p, id, { oldText: "Draft", newText: "Updated draft" });
  const inbox = await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT);
  assert.equal(inbox?.items.length ?? 0, 0);
  assert.equal(f.faux.state.callCount, callsBefore);

  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "Router settled after held run");
  assert.equal(f.faux.state.callCount, callsBefore);
  assert.deepEqual(await ticketUpdates(p), []);
  assert.equal((await p.tickets.get(id)).content, "# Updated draft\n");
});

test("busy close is placed without an extra model run and an idle close adds no model run", async (t) => {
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

  const callsBeforeBusyClose = f.faux.state.callCount;
  const closed = await userCloseTicket(p, busyTicket.id);
  assert.ok(closed.closedAt !== undefined);
  await waitFor(async () => {
    const inbox = await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT);
    return (
      inbox?.items.some(
        (item) => item.mode === "write" && JSON.stringify(item).includes("User closed Ticket"),
      ) ?? false
    );
  }, "close queued as write");

  gate.resolve();
  await waitFor(async () => {
    const context = await p.root.context(BACKGROUND_CONTEXT);
    return context.messages.some((m) =>
      messageText(m).includes(`User closed Ticket ${busyTicket.id}.`),
    );
  }, "busy close write placed in context");
  await p.settled();
  assert.equal(
    f.faux.state.callCount,
    callsBeforeBusyClose,
    "busy close write does not start an extra model turn",
  );

  await p.router.send("After close check");
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.ok(
    requests.at(-1)?.some((text) => text.includes(`User closed Ticket ${busyTicket.id}.`)),
    "next real model request sees the close fact",
  );

  const idleTicket = await routerCreateTicket(p, { content: "# Idle close\n" });
  const callsBeforeIdleClose = f.faux.state.callCount;
  await userCloseTicket(p, idleTicket.id);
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

test("user facts across Tickets record without outbox or cross-Ticket FIFO blocking", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => reply("Noted.")),
  });
  t.after(() => f.close());
  const p = f.project;
  const first = await routerCreateTicket(p, { content: "# First\n" });
  const second = await routerCreateTicket(p, { content: "# Second\n" });
  await p.settled();

  await userCloseTicket(p, first.id);
  await userOpenTicket(p, first.id);
  await userCloseTicket(p, second.id);

  const entries = (await p.root.entries({ order: "ascending" }, 300, undefined, BACKGROUND_CONTEXT))
    .items;
  const texts = entries.flatMap((entry) => entry.model ?? []).map(messageText);
  const firstClose = texts.findIndex((t) => t.includes(`User closed Ticket ${first.id}`));
  const firstReopen = texts.findIndex((t) => t.includes(`User reopened Ticket ${first.id}`));
  const secondClose = texts.findIndex((t) => t.includes(`User closed Ticket ${second.id}`));
  assert.ok(
    firstClose >= 0 && firstReopen > firstClose && secondClose > firstReopen,
    texts.join("\n"),
  );
  assert.equal(f.faux.state.callCount, 0, "idle user facts start no model runs");
});

test("busy close then reopen keeps close-then-reopen order without extra model runs", async (t) => {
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

  const callsBefore = f.faux.state.callCount;
  await userCloseTicket(p, id);
  await userOpenTicket(p, id);
  await waitFor(async () => {
    const inbox = await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT);
    return (inbox?.items.filter((item) => item.mode === "write").length ?? 0) >= 2;
  }, "both close and reopen queued as ordered writes");

  gate.resolve();
  await waitFor(async () => {
    const context = await p.root.context(BACKGROUND_CONTEXT);
    const texts = context.messages.map(messageText);
    return (
      texts.some((text) => text.includes(`User closed Ticket ${id}.`)) &&
      texts.some((text) => text.includes(`User reopened Ticket ${id}.`))
    );
  }, "close and reopen placed in context");
  await p.settled();
  assert.equal(f.faux.state.callCount, callsBefore, "neither user fact starts an extra model run");

  await p.router.send("Verify close reopen order");
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  const closeIndex = verifiedUsers.findIndex((text) => text.includes(`User closed Ticket ${id}.`));
  const reopenIndex = verifiedUsers.findIndex((text) =>
    text.includes(`User reopened Ticket ${id}.`),
  );
  assert.ok(
    closeIndex >= 0 && reopenIndex > closeIndex,
    `close must precede reopen in context (${closeIndex}, ${reopenIndex}): ${verifiedUsers.join("\n")}`,
  );
  assert.equal((await p.tickets.get(id)).closedAt, undefined);
});

test("an idle close writes context directly without flushing kept queued inputs or starting a model run", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(async (_ctx, options) => {
      await new Promise<void>((resolve) => {
        if (options?.signal?.aborted) resolve();
        else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return reply("Aborted.");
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
  await userCloseTicket(p, id);
  await p.settled();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(f.faux.state.callCount, callsBeforeClose, "idle close started no model run");
  assert.ok(
    (await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT))?.items.length,
    "kept queued inputs not flushed by idle close",
  );
  const rawEntries = (
    await p.root.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT)
  ).items;
  assert.ok(
    rawEntries.some((e) =>
      e.model?.some((m) => messageText(m).includes(`User closed Ticket ${id}.`)),
    ),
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
          [call("bash", { command: nodeCommand("setTimeout(()=>{},30000)"), async: true })],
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
  await waitFor(async () => {
    const state = await p.harness.snapshot(
      WorkerRunDoc,
      workerConversationId(workerId),
      BACKGROUND_CONTEXT,
    );
    return state?.stopping === undefined;
  }, "teardown finished");
  const run = await p.harness.snapshot(
    WorkerRunDoc,
    workerConversationId(workerId),
    BACKGROUND_CONTEXT,
  );
  assert.equal(run?.stopping, undefined);
  assert.equal((await p.tickets.get(id)).activeTasks, 0);
  await userCloseTicket(p, id);
  await userDeleteTicket(p, id);
});
