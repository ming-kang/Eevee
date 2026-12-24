import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import type { ProjectState, TicketId } from "@eevee/protocol";
import { deriveProjectActivitySummary } from "../src/views.ts";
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

const ids = (state: Pick<ProjectState, "tickets">) => new Set(state.tickets.map(({ id }) => id));

async function closedTicket(project: Project, title: string): Promise<TicketId> {
  const { id } = await routerCreateTicket(project, { title });
  await routerUpdateTicket(project, id, { status: "stopped", allWorkers: true });
  return id;
}

async function closeMany(project: Project, count: number): Promise<TicketId[]> {
  const closed: TicketId[] = [];
  for (let i = 1; i <= count; i++) closed.push(await closedTicket(project, `Closed ${i}`));
  return closed;
}

const workerReplies = () =>
  fauxResponses((ctx) => {
    const last = lastNonSystem(ctx);
    const text = last ? messageText(last) : "";
    if (text.startsWith("[Worker ")) return reply("Noted.");
    if (last?.role === "user" && text.endsWith("Block."))
      return reply([fauxToolCall("ticket", { action: "outcome", value: "blocked" })], {
        stopReason: "toolUse",
      });
    if (
      last?.role === "toolResult" &&
      ctx.messages.some((m) => messageText(m).includes("At length"))
    )
      return reply(`**No key.**\n\n${"The 证书 is missing. ".repeat(40)}`);
    if (last?.role === "toolResult")
      return reply("## Stuck on signing\n\n- The **certificate** is [missing](https://x.dev).");
    return reply("Partial", { stopReason: "length" });
  }, 400);

test("every open Ticket and every Ticket with a pending question stays in view, however old", async (t) => {
  const f = await openTestProject({ responses: workerReplies() });
  t.after(() => f.close());
  const p = f.project;
  const failed = await startTicket(p, { title: "Failed", prompt: "Fail." });
  const blocked = await startTicket(p, { title: "Blocked", prompt: "Block." });
  await waitFor(() => isProjectQuiet(p), "both Workers settle");
  await routerUpdateTicket(p, blocked.id, { status: "blocked", reason: "No certificate." });
  const idle = await routerCreateTicket(p, { title: "Not started" });
  const asked = await closedTicket(p, "Asked after closing");
  const reopened = await closedTicket(p, "Reopened later");
  const closed = await closeMany(p, 40);
  const question = await p.questions.create({ ticketId: asked, items: [{ question: "Keep it?" }] });
  for (let i = 0; i < 40; i++) await p.questions.create({ items: [{ question: `Later ${i}?` }] });

  const state = await p.snapshot();
  for (const id of [failed.id, blocked.id, idle.id, asked])
    assert.ok(ids(state).has(id), `${id} is in view`);
  assert.ok(state.questions.some(({ id }) => id === question.id));
  assert.ok(!ids(state).has(reopened) && !ids(state).has(closed[0] as TicketId));
  assert.equal(state.counts.openTickets, 3);
  assert.equal(state.counts.blockedTickets, 1);
  assert.equal(state.counts.totalTickets, 45);

  const cold = await (await f.restart()).snapshot();
  assert.deepEqual(ids(cold), ids(state));
  assert.deepEqual(cold.counts, state.counts);
  assert.deepEqual(cold.history, state.history);
});

test("closing, reopening and deleting Tickets keeps the view and its pages complete", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const p = f.project;
  const old = await routerCreateTicket(p, { title: "Finished last" });
  const reopened = await closedTicket(p, "Reopened");
  const closed = await closeMany(p, 40);
  assert.ok(!ids(await p.snapshot()).has(reopened));

  await routerUpdateTicket(p, reopened, { status: "open" });
  await routerUpdateTicket(p, old.id, { status: "stopped", allWorkers: true });
  const state = await p.snapshot();
  assert.ok(ids(state).has(reopened), "a reopened Ticket returns");
  assert.ok(ids(state).has(old.id), "the latest closed Ticket is recent however old its id");
  assert.equal(state.counts.openTickets, 1);

  await p.tickets.delete(reopened);
  await p.tickets.delete(closed[39] as TicketId);
  const after = await p.snapshot();
  assert.equal(after.counts.openTickets, 0);
  const seen = ids(after);
  for (let { history } = after; history?.tickets; ) {
    const page = await p.history({ tickets: history.tickets });
    for (const id of ids(page)) seen.add(id);
    history = page.history;
  }
  assert.deepEqual(seen, new Set([old.id, ...closed.slice(0, 39)]));
});

test("the Board shows what the last Worker did while the Ticket stays open", async (t) => {
  const f = await openTestProject({ responses: workerReplies() });
  t.after(() => f.close());
  const p = f.project;
  const row = async (id: TicketId) => {
    const found = (await p.snapshot()).tickets.find((ticket) => ticket.id === id);
    assert.ok(found);
    return found;
  };
  const settled = () => waitFor(() => isProjectQuiet(p), "Workers settle");

  const signing = await startTicket(p, { title: "Sign", prompt: "Block." });
  assert.equal((await row(signing.id)).activity, "running");
  await settled();
  const text = "Stuck on signing: The certificate is missing.";
  const replied = await row(signing.id);
  assert.equal(replied.status, "open");
  assert.equal(replied.activity, "replied");
  assert.deepEqual(replied.lastWorker, { workerId: signing.workerId, title: "Sign", text });
  await assert.rejects(saveReport(p, signing.id, signing.workerId), { code: "invalid_request" });
  const target = { kind: "start", title: "Second try" } as const;
  await routerSendTicket(p, signing.id, target, "Fail.");
  await settled();
  assert.equal((await row(signing.id)).lastWorker?.text, text, "a later failure hides no reply");

  const long = await startTicket(p, { title: "Publish", prompt: "At length. Block." });
  await settled();
  const cut = (await row(long.id)).lastWorker?.text ?? "";
  assert.equal([...cut].length, 160);
  assert.ok(cut.endsWith("…") && !/[*#\n]/.test(cut));

  const building = await startTicket(p, { title: "Build", prompt: "Fail." });
  await settled();
  const failed = await row(building.id);
  assert.equal(failed.status, "open");
  assert.equal(failed.activity, "failed");
  assert.equal(failed.lastWorker?.workerId, building.workerId);
  assert.equal(failed.lastWorker?.failure?.reason, "truncated_reply");
  const later = await routerSendTicket(p, building.id, target, "Block.");
  await settled();
  const retried = await row(building.id);
  assert.equal(retried.activity, "replied", "a later Worker takes over from a failed one");
  assert.equal(retried.lastWorker?.workerId, later.workerId);

  await routerUpdateTicket(p, building.id, { status: "stopped", allWorkers: true });
  await settled();
  const stopped = await row(building.id);
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.activity, undefined);
  assert.equal(stopped.lastWorker, undefined);
  assert.equal((await p.snapshot()).counts.blockedTickets, 0);
});

test("search covers every Ticket's content, puts an exact id first and reports when it is cut", async (t) => {
  const f = await openTestProject({ responses: workerReplies() });
  t.after(() => f.close());
  const p = f.project;
  const find = async (q: string, limit?: number) => {
    const { tickets, more } = await p.tickets.search({ q, ...(limit && { limit }) });
    return { ids: tickets.map(({ id }) => id), more };
  };
  const matched = async (q: string) => (await p.tickets.search({ q })).matches;
  const body = await routerCreateTicket(p, {
    title: "Import",
    body: `${"Filler. ".repeat(100)}Use the Postgres dump.`,
    todos: [{ text: "Verify checksums" }],
  });
  const asked = await closedTicket(p, "Export");
  await p.questions.create({ ticketId: asked, items: [{ question: "Keep the **archive**?" }] });
  const { id: worked } = await startTicket(p, {
    title: "Release",
    prompt: "Block.",
    workerTitle: "Sign the installer",
  });
  await waitFor(() => isProjectQuiet(p), "Worker settles");
  await closeMany(p, 40);

  assert.deepEqual(await find("postgres DUMP"), { ids: [body.id], more: false });
  assert.deepEqual((await find("checksums")).ids, [body.id]);
  assert.deepEqual((await find("archive")).ids, [asked]);
  assert.deepEqual((await find("installer")).ids, [worked]);
  assert.deepEqual((await find("certificate")).ids, [worked]);
  assert.deepEqual(await matched("checksums"), [
    { ticketId: body.id, where: "todo", todoId: "todo-1", text: "Verify checksums" },
  ]);
  assert.deepEqual(await matched("export archive"), [
    { ticketId: asked, where: "question", text: "Keep the archive?" },
  ]);
  const [requirement] = await matched("postgres");
  assert.equal(requirement?.where, "requirements");
  assert.match(requirement?.text ?? "", /^….*Use the Postgres dump\.$/);
  assert.deepEqual(await matched("import"), []);
  assert.equal((await find("t-1")).ids[0], "t-1");
  assert.equal((await find("4")).ids[0], "t-4");
  assert.deepEqual((await find("nothing here")).ids, []);
  const cut = await find("closed", 5);
  assert.equal(cut.ids.length, 5);
  assert.equal(cut.more, true);
});

test("a blocked Ticket set aside stops counting until its status changes", async (t) => {
  const f = await openTestProject({ responses: workerReplies() });
  t.after(() => f.close());
  const p = f.project;
  const blockedCount = async () => (await p.snapshot()).counts.blockedTickets;
  const { id } = await routerCreateTicket(p, { title: "Blocked" });
  const block = { status: "blocked", reason: "The certificate is missing." } as const;
  assert.equal((await p.tickets.setAside(id, true)).aside, undefined);
  await routerUpdateTicket(p, id, block);
  assert.equal(await blockedCount(), 1);

  assert.equal((await p.tickets.setAside(id, true)).aside, true);
  await p.tickets.setAside(id, true);
  const state = await p.snapshot();
  assert.equal(state.counts.blockedTickets, 0);
  assert.equal(state.tickets.find((ticket) => ticket.id === id)?.aside, true);

  assert.equal((await p.tickets.setAside(id, false)).aside, undefined);
  assert.equal(await blockedCount(), 1);

  await p.tickets.setAside(id, true);
  await routerSendTicket(p, id, { kind: "start", title: "Again" }, "Block.");
  await waitFor(() => isProjectQuiet(p), "the next Worker settles");
  assert.equal((await p.tickets.get(id)).aside, undefined);
  assert.equal(await blockedCount(), 0);
  await routerUpdateTicket(p, id, block);
  assert.equal(await blockedCount(), 1);
  await p.tickets.delete(id);
  assert.equal(await blockedCount(), 0);
});

test("a project's activity quotes its newest pending question as plain text", async (t) => {
  const f = await openTestProject({ responses: workerReplies() });
  t.after(() => f.close());
  const p = f.project;
  const latest = async () => deriveProjectActivitySummary(await p.snapshot()).latestQuestion;
  assert.equal(await latest(), undefined);
  await p.questions.create({ items: [{ question: "First?" }] });
  const { id } = await p.questions.create({
    items: [{ question: `**Ship** it?\n${"x".repeat(300)}` }],
  });
  const quoted = await latest();
  assert.equal(quoted?.id, id);
  assert.match(quoted?.text ?? "", /^Ship it\? x+…$/);
  assert.equal(quoted?.text.length, 160);
});
