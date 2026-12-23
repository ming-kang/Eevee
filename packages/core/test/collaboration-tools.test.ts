import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { TicketId, WorkerId } from "@eevee/protocol";
import { TicketDoc } from "../src/docs.ts";
import { routerTicketViewInTx } from "../src/router-tickets.ts";
import { TicketResultsDoc } from "../src/ticket-results.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  routerSendTicket,
  waitFor,
} from "./project-fixture.ts";

test("a Router creates, delegates, approves and accepts without rereading, then revises before starting a new Worker", async (t) => {
  const actions: string[] = [];
  let ticketId = TicketId.from(1);
  let workerId = WorkerId.from(1);
  let revision = 0;
  let answer = "";
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      const use = (name: string, args: Parameters<typeof call>[1] & { action: string }) => {
        actions.push(`${name} ${args.action}`);
        return reply([call(name, args)], { stopReason: "toolUse" });
      };
      if (text === "Start.")
        return use("ticket", { action: "create", title: "Input", body: "Keep focus." });
      if (text.startsWith("Created draft")) {
        ticketId = TicketId.parse(text.match(/t-\d+/)?.[0]);
        return use("worker", {
          action: "start",
          profile: "Balanced",
          ticketId,
          title: "Edge",
          prompt: "Verify Edge.",
        });
      }
      if (text.startsWith("Started Worker ")) workerId = WorkerId.parse(text.match(/w-\d+/)?.[0]);
      if (text.endsWith("Verify Edge.")) return reply("Edge passed.");
      if (last?.role === "user" && text.includes("Edge passed."))
        return use("report", {
          action: "approve",
          ticketId,
          workerId,
          description: "Edge passed.",
        });
      if (last?.role === "toolResult" && last.toolName === "report") {
        answer = text;
        const expectedRevision = Number(text.match(/revision (\d+)/)?.[1]);
        return use("ticket", {
          action: "accept",
          ticketId,
          reportWorkers: [workerId],
          expectedRevision,
        });
      }
      if (text === "Reopen.")
        return use("ticket", { action: "reopen", ticketId, expectedRevision: revision });
      if (text === "Revise.")
        return use("ticket", { action: "edit", ticketId, body: "Also verify Safari." });
      return reply("Noted.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const ask = async (text: string) => {
    await p.router.send(text);
    await waitFor(() => isProjectQuiet(p), text);
  };
  await ask("Start.");
  assert.deepEqual(actions, ["ticket create", "worker start", "report approve", "ticket accept"]);
  const done = await p.tickets.get(ticketId);
  assert.equal(done.status, "done");
  assert.deepEqual(done.acceptance?.reportWorkers, [workerId]);
  assert.match(answer, /Keep focus\./);
  revision = done.revision;
  await ask("Reopen.");
  await ask("Revise.");
  const revised = await p.tickets.get(ticketId);
  assert.equal(revised.status, "draft");
  assert.equal(revised.body, "Also verify Safari.");
  assert.equal(revised.workers.length, 1);
  const stopped = await p.tickets.stop(ticketId, { status: "stopped", allWorkers: true });
  revision = stopped.revision;
  await ask("Reopen.");
  assert.equal((await p.tickets.get(ticketId)).status, "draft");
  assert.deepEqual((await p.tickets.acceptances(ticketId)).acceptances, [done.acceptance]);
});

test("Worker progress, outcome and section reads reject mixed arguments without side effects", async (t) => {
  const rejected: boolean[] = [];
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user" && messageText(last).endsWith("Test actions."))
        return reply(
          [
            call("ticket", { action: "read", text: "not progress" }),
            call("ticket", { action: "progress", text: "ignored", value: "blocked" }),
            call("ticket", { action: "outcome", value: "blocked", section: "todos" }),
          ],
          { stopReason: "toolUse" },
        );
      if (last?.role === "toolResult") {
        for (const m of ctx.messages) if (m.role === "toolResult") rejected.push(!!m.isError);
      }
      return reply("Done.");
    }),
  });
  t.after(() => f.close());
  const { tickets } = f.project;
  const { id } = await routerCreateTicket(f.project, { title: "Fields" });
  await routerSendTicket(f.project, id, { kind: "start", title: "Check" }, "Test actions.");
  await waitFor(() => isProjectQuiet(f.project), "regular report");
  assert.deepEqual(rejected, [true, true, true]);
  const ticket = await tickets.get(id);
  assert.equal(ticket.status, "review");
  assert.equal(ticket.workers[0]?.progress, undefined);
});

test("a long Ticket shows pending reports beyond the first page without listing every past Worker", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { id } = await routerCreateTicket(f.project, { title: "Long history" });
  const summary = await f.project.harness.commit(async (tx) => {
    const ticket = (await tx.doc(TicketDoc, id, null)).ticket;
    assert.ok(ticket);
    const doc = await tx.doc(TicketResultsDoc, id, null);
    for (let n = 1; n <= 100; n++) {
      const id = WorkerId.from(n + 10);
      ticket.workers.push({
        id,
        dispatchNo: n,
        title: `Old ${n}`,
        cwd: ".",
        status: "review",
        activeTasks: 0,
        startedAt: 1,
        updatedAt: 2,
        reportSpecVersion: 1,
      });
      doc.results.push({
        workerId: id,
        dispatchNo: n,
        at: 2,
        outcome: "review",
        entryRef: { conversationId: n + 10, entryId: n },
        specVersion: 1,
        editedPaths: [],
        description: `Result ${n}`,
        ...(n > 1 && { accepted: true }),
      });
    }
    ticket.status = "review";
    return routerTicketViewInTx(tx, ticket);
  }, BACKGROUND_CONTEXT);
  assert.match(summary, /Pending review: w-11/);
  assert.match(summary, /w-110\/report Result 100/);
  assert.match(summary, /report list before=w-91/);
  assert.doesNotMatch(summary, /Old \d|w-12\/report|Result 80/);
});
