import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { formatEeveeRef, parseEeveeRef, WorkerId } from "@eevee/protocol";
import { WorkerRunDoc } from "../src/docs.ts";
import { requireTicketInTx, workerForId } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  openTestProject,
  routerCloseTicket,
  routerCloseWorker,
  routerCreateTicket,
  routerEditTicket,
  routerOpenTicket,
  routerSendTicket,
  startTicket,
  waitFor,
  waitForTicketWorkerCleanup,
  workerOf,
} from "./project-fixture.ts";

test("WorkerId reverse lookup validates membership, rejects cross-Ticket operations and retires on delete", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => reply("Worker reply body."), 30),
  });
  t.after(() => f.close());
  const { project } = f;
  const a = await startTicket(project, { title: "Alpha", prompt: "Work A." });
  const b = await startTicket(project, { title: "Beta", prompt: "Work B." });
  await waitFor(() => isProjectQuiet(project), "both replies");

  assert.notEqual(a.workerId, b.workerId);
  assert.equal(WorkerId.from(workerConversationId(a.workerId)), a.workerId);
  assert.equal(await project.tickets.workerTicket(a.workerId), a.id);
  assert.equal(await project.tickets.workerTicket(b.workerId), b.id);
  assert.deepEqual(parseEeveeRef(formatEeveeRef({ kind: "worker", workerId: a.workerId })), {
    kind: "worker",
    workerId: a.workerId,
  });
  assert.deepEqual(
    parseEeveeRef(formatEeveeRef({ kind: "message", workerId: a.workerId, entryId: 3 })),
    { kind: "message", workerId: a.workerId, entryId: 3 },
  );

  await assert.rejects(project.tickets.result(b.id, a.workerId), { code: "ticket_not_found" });
  await assert.rejects(
    project.agents.entries({ kind: "worker", ticketId: b.id, workerId: a.workerId }, {}, 10),
    {
      code: "ticket_not_found",
    },
  );
  await assert.rejects(
    project.agents.watch({ kind: "worker", ticketId: b.id, workerId: a.workerId }),
    { code: "ticket_not_found" },
  );
  await assert.rejects(project.tickets.closeWorker(b.id, a.workerId), { code: "ticket_not_found" });
  await assert.rejects(
    routerSendTicket(project, b.id, { kind: "send", workerId: a.workerId }, "Cross message"),
    { code: "ticket_not_found" },
  );
  await assert.rejects(
    project.backgroundTasks.list({ kind: "worker", ticketId: b.id, workerId: a.workerId }),
    { code: "ticket_not_found" },
  );
  await assert.rejects(project.tickets.workerTicket(WorkerId.from(ROOT_CONVERSATION_ID)), {
    code: "ticket_not_found",
  });

  const aWorker = await workerOf(project, a.id, a.workerId);
  assert.ok(aWorker.reply);
  assert.equal("description" in aWorker.reply, false);
  assert.equal((await project.tickets.result(a.id, a.workerId)).text, "Worker reply body.");

  await project.tickets.closeWorker(b.id, b.workerId);
  await waitForTicketWorkerCleanup(project, await project.tickets.get(b.id));
  await project.tickets.close(b.id);
  assert.ok((await project.tickets.get(b.id)).closedAt !== undefined);
  await project.tickets.delete(b.id);
  await assert.rejects(project.tickets.workerTicket(b.workerId), { code: "ticket_not_found" });
  assert.equal(await workerForId(project.harness, b.workerId, BACKGROUND_CONTEXT), undefined);
  await assert.rejects(
    project.agents.entries({ kind: "worker", ticketId: b.id, workerId: b.workerId }, {}, 10),
    { code: "ticket_not_found" },
  );
  assert.equal(await project.tickets.workerTicket(a.workerId), a.id);
});

test("results, history, watches and tasks require consistent Worker membership", async (t) => {
  const f = await openTestProject({ responses: fauxResponses(() => reply("Ready.")) });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Owner", prompt: "Go." });
  const other = await routerCreateTicket(p, { content: "# Other" });
  await waitFor(() => isProjectQuiet(p), "initial reply");
  await p.harness.commit(async (tx) => {
    const source = await requireTicketInTx(tx, id);
    const target = await requireTicketInTx(tx, other.id);
    const member = source.workers.find((w) => w.id === workerId);
    assert.ok(member);
    target.workers.push({ ...member });
  }, BACKGROUND_CONTEXT);
  const missing = { code: "ticket_not_found" };
  const spoofedRef = { kind: "worker", ticketId: other.id, workerId } as const;
  await assert.rejects(p.tickets.result(other.id, workerId), missing);
  await assert.rejects(p.agents.entries(spoofedRef, {}, 10), missing);
  await assert.rejects(p.agents.watch(spoofedRef), missing);
  await assert.rejects(p.backgroundTasks.list(spoofedRef), missing);
  await assert.rejects(
    routerSendTicket(p, other.id, { kind: "send", workerId }, "Cross membership"),
    missing,
  );
  assert.ok(
    (await p.agents.entries({ kind: "worker", ticketId: id, workerId }, {}, 10)).items.length > 0,
  );

  await p.harness.commit(async (tx) => {
    (await tx.doc(WorkerRunDoc, workerConversationId(workerId))).ticketId = other.id;
  }, BACKGROUND_CONTEXT);
  await assert.rejects(
    p.agents.entries({ kind: "worker", ticketId: id, workerId }, {}, 10),
    missing,
  );
});

test("out-of-order completion preserves dispatch order, exact Worker attribution and curated Markdown links", async (t) => {
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = ctx.messages.at(-1);
      const text =
        last?.role === "user" ? (typeof last.content === "string" ? last.content : "") : "";
      const label = ["First", "Second", "Third"].find((name) => text.split("\n").at(-1) === name);
      const gate = label ? gates.get(label) : undefined;
      if (gate) {
        await gate.promise;
        return reply(`Evidence from ${label}.`);
      }
      return reply("Noted.");
    }),
  });
  t.after(async () => {
    for (const gate of gates.values()) gate.resolve();
    await f.close();
  });
  const { project } = f;
  const { id } = await routerCreateTicket(project, {
    content: "# Parallel audit\n\nAudit rows.\n\n## Reports\n",
  });
  for (const label of ["First", "Second"]) gates.set(label, Promise.withResolvers<void>());
  const first = await routerSendTicket(
    project,
    id,
    { kind: "start", profile: "Balanced", title: "First" },
    "First",
  );
  const second = await routerSendTicket(
    project,
    id,
    { kind: "start", profile: "Balanced", title: "Second" },
    "Second",
  );
  gates.get("Second")?.resolve();
  await waitFor(
    async () => (await workerOf(project, id, second.workerId)).activity === "idle",
    "Second first",
  );
  gates.get("First")?.resolve();
  await waitFor(() => isProjectQuiet(project), "First second");

  assert.deepEqual(
    (await project.tickets.get(id)).workers.map((worker) => [worker.id, worker.reply?.summary]),
    [
      [first.workerId, "Evidence from First."],
      [second.workerId, "Evidence from Second."],
    ],
  );
  assert.ok((await project.tickets.get(id)).workers.every((w) => w.closedAt === undefined));

  const w1 = await workerOf(project, id, first.workerId);
  const w2 = await workerOf(project, id, second.workerId);
  const link1 = `eevee:${first.workerId}/m-${w1.reply?.entryId}`;
  const link2 = `eevee:${second.workerId}/m-${w2.reply?.entryId}`;
  const curated = `- [Second first](${link2}) — later finisher\n- [First](${link1}) — earlier dispatched\n`;
  await routerEditTicket(project, id, {
    oldText: "## Reports\n",
    newText: `## Reports\n${curated}`,
  });
  assert.ok((await project.tickets.get(id)).content.includes(curated));

  await routerCloseWorker(project, first.workerId);
  await routerCloseWorker(project, second.workerId);
  await waitForTicketWorkerCleanup(project, await project.tickets.get(id));
  const closed = await routerCloseTicket(project, id);
  assert.ok(closed.closedAt !== undefined);
  await assert.rejects(routerEditTicket(project, id, { oldText: curated, newText: "other" }), {
    code: "invalid_request",
  });

  const reopened = await routerOpenTicket(project, id);
  assert.equal(reopened.closedAt, undefined);
  assert.ok(reopened.content.includes(link1) && reopened.content.includes(link2));
  const third = await routerSendTicket(
    project,
    id,
    { kind: "start", profile: "Balanced", title: "Third" },
    "Third",
  );
  await waitFor(() => isProjectQuiet(project), "third Worker after reopen");
  assert.notEqual(third.workerId, first.workerId);
  assert.equal((await project.tickets.get(id)).workers.length, 3);
});
