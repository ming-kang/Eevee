import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { type TicketId, type TicketStatus, ticketActivity } from "@eevee/protocol";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  routerSendTicket,
  routerUpdateTicket,
  saveReport,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

type Project = Awaited<ReturnType<typeof openTestProject>>["project"];

const blocked = { status: "blocked", reason: "Waiting for the signing key." } as const;
const stopAll = { status: "stopped", allWorkers: true } as const;

function workers(hold?: Promise<void>, held?: () => void) {
  return fauxResponses(async (ctx) => {
    const last = lastNonSystem(ctx);
    const text = last ? messageText(last) : "";
    if (text.endsWith("Fail.")) return reply("Partial", { stopReason: "length" });
    if (ctx.messages.some((m) => messageText(m).endsWith("Fail.")))
      return reply("Partial", { stopReason: "length" });
    if (text.endsWith("Block."))
      return reply([fauxToolCall("ticket", { action: "outcome", value: "blocked" })], {
        stopReason: "toolUse",
      });
    if (text.endsWith("Hold.")) {
      held?.();
      await hold;
    }
    return reply("Done.");
  }, 200);
}

async function statusChanges(p: Project, id: TicketId): Promise<TicketStatus[]> {
  const { events } = await p.tickets.events(id);
  return events.flatMap((event) => (event.type === "ticket.status" ? [event.data.to] : []));
}

test("nothing a Worker does changes the Ticket's status", async (t) => {
  const f = await openTestProject({ responses: workers() });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Publish", prompt: "Go." });
  const quiet = () => waitFor(() => isProjectQuiet(p), "Workers settle");
  await quiet();
  await saveReport(p, id, workerId);
  const activities = [ticketActivity(await p.tickets.get(id))];
  for (const prompt of ["Fail.", "Block."]) {
    await routerSendTicket(p, id, { kind: "start", title: prompt }, prompt);
    await quiet();
    activities.push(ticketActivity(await p.tickets.get(id)));
  }
  const last = (await p.tickets.get(id)).workers.at(-1);
  assert.ok(last);
  await p.tickets.stop(id, { status: "stopped", workerId: last.id });
  const ticket = await p.tickets.get(id);
  activities.push(ticketActivity(ticket));
  assert.deepEqual(activities, ["reported", "failed", "replied", "reported"]);
  assert.equal(ticket.status, "open");
  assert.deepEqual(await statusChanges(p, id), []);
});

test("the Router blocks a Ticket with a reason, and moving it forward clears the reason", async (t) => {
  const f = await openTestProject({ responses: workers() });
  t.after(() => f.close());
  const p = f.project;
  const { id } = await routerCreateTicket(p, { title: "Sign the installer" });
  for (const reason of ["", "  ", "Two\nlines"])
    await assert.rejects(routerUpdateTicket(p, id, { status: "blocked", reason }), {
      code: "invalid_request",
    });

  const first = await routerUpdateTicket(p, id, blocked);
  assert.equal(first.status, "blocked");
  assert.equal(first.blockedReason, blocked.reason);
  assert.equal((await routerUpdateTicket(p, id, blocked)).revision, first.revision);
  const row = (await p.snapshot()).tickets.find((ticket) => ticket.id === id);
  assert.equal(row?.blockedReason, blocked.reason);

  const reopened = await routerUpdateTicket(p, id, { status: "open" });
  assert.equal(reopened.status, "open");
  assert.equal(reopened.blockedReason, undefined);

  await routerUpdateTicket(p, id, blocked);
  const started = await routerSendTicket(p, id, { kind: "start", title: "Sign" }, "Go.");
  assert.equal(started.ticket.status, "open");
  assert.equal(started.ticket.blockedReason, undefined);
  await waitFor(() => isProjectQuiet(p), "Worker replies");

  await routerUpdateTicket(p, id, blocked);
  const sent = await routerSendTicket(
    p,
    id,
    { kind: "send", workerId: started.workerId },
    "The key arrived.",
  );
  assert.equal(sent.ticket.status, "open");
  await waitFor(() => isProjectQuiet(p), "Worker replies again");
  await saveReport(p, id, started.workerId);

  await routerUpdateTicket(p, id, blocked);
  const done = await routerUpdateTicket(p, id, {
    status: "done",
    acceptance: { reportWorkers: [started.workerId] },
  });
  assert.equal(done.blockedReason, undefined);
  await assert.rejects(routerUpdateTicket(p, id, blocked), { code: "invalid_request" });
  assert.deepEqual(await statusChanges(p, id), [
    "blocked",
    "open",
    "blocked",
    "open",
    "blocked",
    "open",
    "blocked",
    "done",
  ]);
});

test("stopping a Ticket closes it at once and shows its Workers stopping until they end", async (t) => {
  const gate = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const f = await openTestProject({ responses: workers(gate.promise, held.resolve) });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const { id } = await startTicket(p, { title: "Long check", prompt: "Hold." });
  await held.promise;
  await assert.rejects(routerUpdateTicket(p, id, blocked), { code: "ticket_busy" });

  const stopped = await p.tickets.stop(id, stopAll);
  assert.equal(stopped.status, "stopped");
  assert.equal(ticketActivity(stopped), "stopping");
  await assert.rejects(routerUpdateTicket(p, id, { status: "open" }), { code: "ticket_busy" });
  await assert.rejects(p.tickets.delete(id), { code: "ticket_busy" });

  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "the Worker ends");
  const ended = await p.tickets.get(id);
  assert.equal(ended.status, "stopped");
  assert.equal(ticketActivity(ended), undefined);
  assert.equal((await routerUpdateTicket(p, id, { status: "open" })).status, "open");
  const { events } = await p.tickets.events(id);
  assert.deepEqual(
    events
      .map((event) => event.type)
      .filter((type) => /^(run\.(stopping|ended)|ticket\.status)$/.test(type)),
    ["ticket.status", "run.stopping", "run.ended", "ticket.status"],
  );
});
