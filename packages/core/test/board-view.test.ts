import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import type { ProjectState, TicketId } from "@eevee/protocol";
import { deriveProjectActivitySummary } from "../src/views.ts";
import {
  fauxResponses,
  isProjectQuiet,
  messageText,
  openTestProject,
  routerCloseTicket,
  routerCreateTicket,
  routerOpenTicket,
  routerSendTicket,
  startTicket,
  userDeleteTicket,
  waitFor,
  waitForTicketWorkerCleanup,
  workerOf,
} from "./project-fixture.ts";

type Project = Awaited<ReturnType<typeof openTestProject>>["project"];

const ids = (state: Pick<ProjectState, "tickets">) => new Set(state.tickets.map(({ id }) => id));

async function closedTicket(project: Project, title: string): Promise<TicketId> {
  const { id } = await routerCreateTicket(project, { content: `# ${title}\n` });
  await routerCloseTicket(project, id);
  return id;
}

async function closeMany(project: Project, count: number): Promise<TicketId[]> {
  const closed: TicketId[] = [];
  for (let i = 1; i <= count; i++) closed.push(await closedTicket(project, `Closed ${i}`));
  return closed;
}

const workerReplies = () =>
  fauxResponses((ctx) => {
    const last = ctx.messages.at(-1);
    const text = last ? messageText(last) : "";
    if (text.startsWith("[Worker ")) return reply("Noted.");
    if (last?.role === "toolResult") return reply("Follow-up result with **bold** text.");
    if (text.endsWith("At length.")) return reply(`Plain lead. ${"x".repeat(400)}`);
    const lastTask = ctx.messages
      .filter(
        (m) => m.role === "user" && !messageText(m).startsWith("The previous reply was empty"),
      )
      .at(-1);
    if (lastTask && messageText(lastTask).endsWith("Fail.")) return reply("");
    return reply("## Findings\n\n- The **certificate** is checked.");
  }, 400);

test("every open Ticket and every Ticket with a pending question stays in view, however old", async (t) => {
  const f = await openTestProject({ responses: workerReplies() });
  t.after(() => f.close());
  const p = f.project;
  const openWithWorker = await startTicket(p, { title: "Open work", prompt: "Work." });
  await waitFor(() => isProjectQuiet(p), "Worker reply");
  const idle = await routerCreateTicket(p, { content: "# Not started\n" });
  const closedRejected = await closedTicket(p, "Closed question rejected");
  await assert.rejects(
    p.questions.create({ ticketId: closedRejected, items: [{ question: "Too late?" }] }),
    { code: "ticket_busy" },
  );
  const asked = await routerCreateTicket(p, { content: "# Asked open\n" });
  const reopened = await closedTicket(p, "Reopened later");
  await closeMany(p, 40);
  const question = await p.questions.create({
    ticketId: asked.id,
    items: [{ question: "Keep it?" }],
  });
  for (let i = 0; i < 40; i++) await p.questions.create({ items: [{ question: `Later ${i}?` }] });
  await routerOpenTicket(p, reopened);

  const state = await p.snapshot();
  for (const id of [openWithWorker.id, idle.id, asked.id, reopened]) {
    assert.ok(ids(state).has(id), `${id} is in view`);
  }
  assert.ok(!state.questions.some((item) => item.ticketId === closedRejected));
  assert.ok(state.questions.some(({ id }) => id === question.id));
  assert.equal(state.counts.openTickets, 4);
  assert.equal(state.counts.totalTickets, 45);
  assert.equal("blockedTickets" in state.counts, false);
  const openRow = state.tickets.find(({ id }) => id === openWithWorker.id);
  assert.equal(openRow?.closedAt, undefined);
  assert.equal(openRow?.activity, "idle");

  const cold = await (await f.restart()).snapshot();
  assert.deepEqual(ids(cold), ids(state));
  assert.deepEqual(cold.counts, state.counts);
  assert.deepEqual(cold.history, state.history);
});

test("closing, reopening and deleting Tickets keeps the view and its pages complete", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const p = f.project;
  const old = await routerCreateTicket(p, { content: "# Finished last\n" });
  const reopened = await closedTicket(p, "Reopened");
  const closed = await closeMany(p, 40);
  assert.ok(!ids(await p.snapshot()).has(reopened));

  await routerOpenTicket(p, reopened);
  await routerCloseTicket(p, old.id);
  const state = await p.snapshot();
  assert.ok(ids(state).has(reopened), "a reopened Ticket returns");
  assert.ok(ids(state).has(old.id), "the latest closed Ticket is recent however old its id");
  assert.equal(state.counts.openTickets, 1);

  await routerCloseTicket(p, reopened);
  await userDeleteTicket(p, reopened);
  await userDeleteTicket(p, closed[39] as TicketId);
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

test("the project view shows open Worker activity, latest reply summary and failure without closing Workers", async (t) => {
  const f = await openTestProject({ responses: workerReplies() });
  t.after(() => f.close());
  const p = f.project;
  const row = async (id: TicketId) => {
    const found = (await p.snapshot()).tickets.find((ticket) => ticket.id === id);
    assert.ok(found);
    return found;
  };
  const settled = () => waitFor(() => isProjectQuiet(p), "Workers settle");

  const fresh = await routerCreateTicket(p, { content: "# Fresh\n\n- [ ] todo\n- [x] done\n" });
  assert.equal((await row(fresh.id)).activity, undefined);
  assert.deepEqual((await row(fresh.id)).todoProgress, { total: 2, completed: 1 });

  const signing = await startTicket(p, { title: "Sign", prompt: "Work." });
  assert.equal((await row(signing.id)).activity, "running");
  await settled();
  const replied = await row(signing.id);
  assert.equal(replied.closedAt, undefined);
  assert.equal(replied.activity, "idle");
  assert.equal(replied.lastWorker?.workerId, signing.workerId);
  assert.ok(replied.lastWorker?.text?.includes("certificate"));
  assert.doesNotMatch(replied.lastWorker?.text ?? "", /\*\*|##/);
  const worker = await workerOf(p, signing.id, signing.workerId);
  assert.equal(worker.closedAt, undefined);
  assert.equal(worker.activity, "idle");
  assert.ok(worker.reply?.entryId);

  const long = await startTicket(p, { title: "Publish", prompt: "At length." });
  await settled();
  const cut = (await row(long.id)).lastWorker?.text ?? "";
  assert.equal(Array.from(cut).length, 160);
  assert.ok(cut.endsWith("…"));

  const building = await startTicket(p, { title: "Build", prompt: "Fail." });
  await settled();
  const failed = await row(building.id);
  assert.equal(failed.closedAt, undefined);
  assert.equal(failed.lastWorker?.workerId, building.workerId);
  assert.equal(failed.lastWorker?.failure?.reason, "empty_reply");
  const failedWorker = await workerOf(p, building.id, building.workerId);
  assert.equal(failedWorker.closedAt, undefined);
  assert.equal(failedWorker.failure?.reason, "empty_reply");

  const target = { kind: "send", workerId: building.workerId } as const;
  await routerSendTicket(p, building.id, target, "Work again.");
  await settled();
  const retriedWorker = await workerOf(p, building.id, building.workerId);
  assert.equal(retriedWorker.closedAt, undefined);
  assert.equal(retriedWorker.failure, undefined);
  assert.equal(retriedWorker.id, building.workerId);
  assert.equal((await row(building.id)).lastWorker?.failure, undefined);

  await p.tickets.closeWorker(building.id, building.workerId);
  assert.equal((await workerOf(p, building.id, building.workerId)).activity, "closed");
  await waitForTicketWorkerCleanup(p, await p.tickets.get(building.id));
  await routerCloseTicket(p, building.id);
  const closedRow = await row(building.id);
  assert.ok(typeof closedRow.closedAt === "number");
  assert.equal(closedRow.activity, undefined);
});

test("search covers content, Worker summaries and questions and reports when it is cut", async (t) => {
  const f = await openTestProject({ responses: workerReplies() });
  t.after(() => f.close());
  const p = f.project;
  const find = async (q: string, limit?: number) => {
    const { tickets, more } = await p.tickets.search({ q, ...(limit ? { limit } : {}) });
    return { ids: tickets.map(({ id }) => id), more };
  };
  const matched = async (q: string) => (await p.tickets.search({ q })).matches;
  const body = await routerCreateTicket(p, {
    content: `# Import\n\n${"Filler. ".repeat(100)}Use the Postgres dump.\n\n- [ ] Verify checksums\n`,
  });
  const closedRejected = await closedTicket(p, "Closed Export");
  await assert.rejects(
    p.questions.create({
      ticketId: closedRejected,
      items: [{ question: "Keep the **archive**?" }],
    }),
    { code: "ticket_busy" },
  );
  const asked = await routerCreateTicket(p, { content: "# Export\n" });
  await p.questions.create({
    ticketId: asked.id,
    items: [{ question: "Keep the **archive**?" }],
  });
  const worked = await startTicket(p, {
    title: "Release",
    prompt: "Work.",
    workerTitle: "Sign the installer",
  });
  await waitFor(() => isProjectQuiet(p), "Worker settles");
  await closeMany(p, 40);

  assert.deepEqual(await find("postgres DUMP"), { ids: [body.id], more: false });
  assert.deepEqual((await find("checksums")).ids, [body.id]);
  assert.deepEqual((await find("archive")).ids, [asked.id]);
  assert.ok(!(await matched("archive")).some((m) => m.ticketId === closedRejected));
  assert.deepEqual((await find("installer")).ids, [worked.id]);
  assert.deepEqual((await find("certificate")).ids, [worked.id]);
  const contentMatches = await matched("checksums");
  assert.equal(contentMatches.length, 1);
  assert.equal(contentMatches[0]?.ticketId, body.id);
  assert.equal(contentMatches[0]?.where, "content");
  assert.match(contentMatches[0]?.text ?? "", /Verify checksums/);
  assert.deepEqual(await matched("export archive"), [
    { ticketId: asked.id, where: "question", text: "Keep the archive?" },
  ]);
  const [contentMatch] = await matched("postgres");
  assert.equal(contentMatch?.where, "content");
  assert.match(contentMatch?.text ?? "", /Use the Postgres dump\./);
  assert.deepEqual(await matched("import"), []);
  assert.equal((await find("t-1")).ids[0], "t-1");
  assert.equal((await find("4")).ids[0], "t-4");
  assert.deepEqual((await find("nothing here")).ids, []);
  const cut = await find("closed", 5);
  assert.equal(cut.ids.length, 5);
  assert.equal(cut.more, true);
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
