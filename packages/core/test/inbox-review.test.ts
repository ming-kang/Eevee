import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxToolCall as call,
  type FauxResponseFactory,
  fauxAssistantMessage as reply,
} from "@earendil-works/pi-ai";
import { type CreateInboxItemInput, ProjectError, TicketResultsDoc } from "../src/index.ts";
import { routerOpening } from "../src/router-opening.ts";
import {
  conversationEntries,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  type ProjectFixture,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

type Project = ProjectFixture["project"];

const quiet = (p: Project, label: string) => waitFor(() => isProjectQuiet(p), label);
const asInput = (value: Record<string, unknown>) => value as unknown as CreateInboxItemInput;
const review = (ticketId: string | undefined, summary: string, reportRun?: number) => ({
  kind: "review" as const,
  ...(ticketId === undefined ? {} : { ticketId }),
  summary,
  ...(reportRun === undefined ? {} : { reportRun }),
});
const statusesOf = async (p: Project, ids: readonly string[]) => {
  const statuses = new Map((await p.inbox.list()).map(({ id, status }) => [id, status]));
  return ids.map((id) => statuses.get(id));
};
const routerMessages = async (p: Project) =>
  (await conversationEntries(p.root)).flatMap((entry) => entry.model ?? []);
const userNotice = async (p: Project, needle: string) =>
  (await routerMessages(p))
    .filter((message) => message.role === "user")
    .map(messageText)
    .find((text) => text.includes(needle));
const reviewBySummary = async (p: Project, summary: string) =>
  (await p.inbox.list()).find(
    (item) => item.payload.kind === "review" && item.payload.summary === summary,
  );
const pendingMix = ["pending", "pending", "pending", "pending", "answered", "dismissed"];
const closedMix = ["answered", "dismissed", "dismissed", "dismissed", "answered", "dismissed"];

test("explicit reviews bind saved runs through real Router ask_user and fresh Worker boundaries", async (t) => {
  let ticketId = "";
  const responder: FauxResponseFactory = (context) => {
    const last = lastNonSystem(context);
    const text = last ? messageText(last) : "";
    if (last?.role === "user" && (text.startsWith("Ticket tk-") || text.startsWith("The user ")))
      return reply("Noted.");
    if (last?.role === "user" && text.includes("review historical")) {
      return reply(
        [
          call("ask_user", {
            kind: "review",
            summary: "Approve Edge",
            ticketId,
            reportId: "R-00001",
          }),
          call("ask_user", {
            kind: "question",
            ticketId,
            questions: [{ question: "Proceed?" }],
            reportId: "R-00001",
          }),
          call("ask_user", { kind: "failure", ticketId, message: "Bad", reportId: "R-00001" }),
        ],
        { stopReason: "toolUse" },
      );
    }
    if (last?.role === "toolResult" && last.toolName === "ask_user") return reply("Requested.");
    const label = ["A1.", "B2.", "A3.", "A4."].find((item) => text.endsWith(item));
    if (last?.role === "user" && label) return reply(`Report ${label.slice(0, -1)}.`);
    return reply("Noted.");
  };
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 2 } },
    responses: fauxResponses(responder, 80),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "First work", prompt: "A1." });
  ticketId = a.id;
  await quiet(p, "A1");
  const b = await p.tickets.send(a.id, { kind: "start", title: "Peer work" }, "B2.");
  assert.notEqual(b.conversationId, a.conversationId);
  await quiet(p, "B2");
  const a1 = await p.inbox.create(review(a.id, "Review A1", 1));
  const b2 = await p.inbox.create(review(a.id, "Review B2", 2));
  const whole = await p.inbox.create(review(a.id, "Whole Ticket"));
  const ask = await p.inbox.create({
    kind: "question",
    ticketId: a.id,
    items: [{ question: "Scope?" }],
  });
  const accepted = await p.inbox.create(review(a.id, "Answered A1", 1));
  await p.inbox.answer(accepted.id, { response: "Accepted." });
  const dismissed = await p.inbox.create(review(a.id, "Dismissed B2", 2));
  await p.inbox.dismiss(dismissed.id);
  await waitFor(
    async () => (await userNotice(p, "The user dismissed your review request")) !== undefined,
    "dismiss notice",
  );
  const dismissNotice = await userNotice(p, "The user dismissed your review request");
  assert.ok(dismissNotice);
  assert.match(dismissNotice, new RegExp(`Ticket ${a.id}`));
  assert.match(dismissNotice, /R-00002/);
  const a3Run = await p.tickets.send(a.id, { kind: "start", title: "Follow-up A3" }, "A3.");
  assert.equal(a3Run.run, 3);
  assert.notEqual(a3Run.conversationId, a.conversationId);
  const firstIds = [a1.id, b2.id, whole.id, ask.id, accepted.id, dismissed.id];
  assert.deepEqual(await statusesOf(p, firstIds), pendingMix);
  await quiet(p, "A3");
  await p.router.send("review historical");
  await waitFor(
    async () => (await reviewBySummary(p, "Approve Edge")) !== undefined,
    "historical review",
  );
  await quiet(p, "Router idle");
  const history = await reviewBySummary(p, "Approve Edge");
  assert.ok(history?.payload.kind === "review");
  assert.equal(history.ticketId, a.id);
  assert.equal(history.payload.reportRun, 1);
  const opening = await routerOpening(p.harness, BACKGROUND_CONTEXT);
  assert.ok(opening.includes(`${history.id} review about ${a.id} (R-00001)`));
  assert.ok(opening.includes(`${b2.id} review about ${a.id} (R-00002)`));
  assert.ok(opening.includes(`${a1.id} review about ${a.id} (R-00001)`));
  const askUser = (await routerMessages(p))
    .filter((message) => message.role === "toolResult")
    .filter((message) => message.toolName === "ask_user");
  const errors = askUser.filter((message) => message.isError);
  const created = askUser.find((message) => !message.isError);
  assert.equal(askUser.length, 3);
  assert.equal(errors.length, 2);
  assert.ok(errors.every((message) => messageText(message).includes("reportId is only valid")));
  assert.ok(created);
  assert.match(messageText(created), new RegExp(`Ticket ${a.id}`));
  assert.match(messageText(created), /R-00001/);
  const a3 = await p.inbox.create(review(a.id, "Review A3", 3));
  const a4Run = await p.tickets.send(a.id, { kind: "start", title: "Follow-up A4" }, "A4.");
  assert.equal(a4Run.run, 4);
  assert.notEqual(a4Run.conversationId, a3Run.conversationId);
  const laterIds = [a3.id, history.id, b2.id, whole.id, accepted.id, dismissed.id];
  assert.deepEqual(await statusesOf(p, laterIds), pendingMix);
  await quiet(p, "A4");
  await p.inbox.answer(history.id, { response: "Approved." });
  await waitFor(async () => (await userNotice(p, "Approved.")) !== undefined, "answer notice");
  const answerNotice = await userNotice(p, "Approved.");
  assert.ok(answerNotice);
  assert.match(answerNotice, new RegExp(`Ticket ${a.id}`));
  assert.match(answerNotice, /R-00001/);
  assert.equal((await p.tickets.result(a.id, a4Run.run)).text, "Report A4.");
  await p.tickets.update(a.id, { status: "stopped", allWorkers: true });
  const closeIds = [history.id, b2.id, whole.id, ask.id, accepted.id, dismissed.id];
  assert.deepEqual(await statusesOf(p, [a1.id, a3.id, ...closeIds]), [
    "dismissed",
    "dismissed",
    ...closedMix,
  ]);
  for (const [run, text] of [
    [1, "Report A1."],
    [2, "Report B2."],
    [3, "Report A3."],
  ] as const)
    assert.equal((await p.tickets.result(a.id, run)).text, text);
});

test("review reportRun validates saved readable reports without dangling Inbox entries", async (t) => {
  const gate = Promise.withResolvers<void>();
  let held = false;
  const responder: FauxResponseFactory = async (context) => {
    const last = lastNonSystem(context);
    const text = last ? messageText(last) : "";
    if (last?.role === "toolResult" && last.toolName === "ticket")
      return reply("Blocked by missing secret.");
    if (last?.role === "user" && (text.startsWith("Ticket tk-") || text.startsWith("The user ")))
      return reply("Noted.");
    if (
      context.messages.some(
        (message) => message.role === "user" && messageText(message).endsWith("failed."),
      )
    )
      return reply("Unfinished", { stopReason: "length" });
    if (last?.role === "user" && text.endsWith("hold.")) {
      held = true;
      await gate.promise;
      return reply("Held.");
    }
    if (last?.role === "user" && text.endsWith("blocked."))
      return reply([call("ticket", { action: "outcome", value: "blocked" })], {
        stopReason: "toolUse",
      });
    if (last?.role === "user" && text.endsWith("success.")) return reply("Delivered.");
    if (last?.role === "user" && text.endsWith("second.")) return reply("Second delivered.");
    return reply("Noted.");
  };
  const f = await openTestProject({ responses: fauxResponses(responder, 100) });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const blocked = await startTicket(p, { title: "Blocked", prompt: "blocked." });
  const failed = await startTicket(p, { title: "Failed", prompt: "failed." });
  const stopped = await startTicket(p, { title: "Stopped", prompt: "hold." });
  await waitFor(() => held, "held Worker");
  const stopTarget = {
    status: "stopped",
    conversationId: stopped.conversationId,
    run: stopped.worker.n,
  } as const;
  await p.tickets.update(stopped.id, stopTarget);
  const good = await startTicket(p, { title: "Good", prompt: "success." });
  const two = await startTicket(p, { title: "Two", prompt: "success." });
  const unreadable = await startTicket(p, { title: "Unreadable", prompt: "success." });
  gate.resolve();
  await quiet(p, "initial reports");
  await p.tickets.send(two.id, { kind: "start", title: "Second report" }, "second.");
  await quiet(p, "two second");
  await p.harness.commit(async (tx) => {
    const row = (await tx.doc(TicketResultsDoc, unreadable.id, null)).results[0];
    assert.ok(row?.entryRef);
    row.entryRef.entryId = Number.MAX_SAFE_INTEGER;
  }, BACKGROUND_CONTEXT);
  for (const [ticket, outcome] of [
    [blocked, "blocked"],
    [failed, "failed"],
    [stopped, "stopped"],
  ] as const)
    assert.equal((await p.tickets.result(ticket.id, 1)).outcome, outcome);
  for (const ticket of [failed, stopped])
    await assert.rejects(
      p.tickets.send(
        ticket.id,
        { kind: "send", conversationId: ticket.conversationId },
        "Retry ended Worker.",
      ),
      { code: "ticket_busy" },
    );
  assert.equal((await p.tickets.result(two.id, 2)).text, "Second delivered.");
  const blockedReview = await p.inbox.create(review(blocked.id, "Blocked report", 1));
  assert.ok(blockedReview.payload.kind === "review");
  assert.equal(blockedReview.payload.reportRun, 1);
  const before = await p.inbox.list();
  const invalid: readonly (readonly [CreateInboxItemInput, RegExp])[] = [
    [review(undefined, "Missing ticket", 1), /requires ticketId/],
    [
      asInput({ kind: "question", ticketId: good.id, items: [{ question: "?" }], reportRun: 1 }),
      /only valid for review/,
    ],
    [
      asInput({ kind: "failure", ticketId: good.id, message: "Bad", reportRun: 1 }),
      /only valid for review/,
    ],
    [review("tk-missing", "Unknown Ticket", 1), /Unknown Ticket tk-missing/],
    [review(good.id, "Missing run", 99), /Unknown report R-00099/],
    [review(good.id, "Wrong Ticket", 2), /Unknown report R-00002/],
    [review(failed.id, "Failed run", 1), /ended failed/],
    [review(stopped.id, "Stopped run", 1), /ended stopped/],
    [review(unreadable.id, "Unreadable report", 1), /unavailable/],
    [review(good.id, "Zero run", 0), /positive integer/],
  ];
  for (const [input, message] of invalid)
    await assert.rejects(p.inbox.create(input), (error: unknown) => {
      assert.ok(error instanceof ProjectError && message.test(error.message));
      return true;
    });
  assert.deepEqual(await p.inbox.list(), before);
});
