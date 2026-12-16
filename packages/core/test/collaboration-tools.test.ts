import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { TicketResultsDoc, TicketsDoc } from "../src/index.ts";
import { routerTicketViewInTx } from "../src/router-tickets.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  waitFor,
} from "./project-fixture.ts";

test("a Router creates, delegates, approves and accepts without rereading, then revises before starting a new Worker", async (t) => {
  const actions: string[] = [];
  let ticketId = "";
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
        ticketId = text.match(/tk-\w+/)?.[0] ?? "";
        return use("worker", { action: "start", ticketId, title: "Edge", prompt: "Verify Edge." });
      }
      if (text.endsWith("Verify Edge.")) return reply("Edge passed.");
      if (last?.role === "user" && text.includes("Edge passed."))
        return use("report", {
          action: "approve",
          ticketId,
          reportId: "R-00001",
          description: "Edge passed.",
        });
      if (last?.role === "toolResult" && last.toolName === "report") {
        answer = text;
        const expectedRevision = Number(text.match(/revision (\d+)/)?.[1]);
        return use("ticket", {
          action: "accept",
          ticketId,
          reports: ["R-00001"],
          expectedRevision,
        });
      }
      if (text === "Reopen.")
        return use("ticket", { action: "reopen", ticketId, expectedRevision: revision });
      if (text === "Revise.")
        return use("ticket", { action: "edit", ticketId, body: "Also verify Safari." });
      if (text.startsWith("Check Worker "))
        return use("worker", { action: "read", id: Number(text.slice(13)) });
      if (last?.role === "toolResult" && last.toolName === "worker") answer = text;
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
  assert.deepEqual(done.acceptance?.runs, [1]);
  assert.match(answer, /Keep focus\./);
  assert.match(answer, /Pending review: none/);
  revision = done.revision;
  await ask("Reopen.");
  await ask("Revise.");
  const revised = await p.tickets.get(ticketId);
  assert.equal(revised.status, "draft");
  assert.equal(revised.body, "Also verify Safari.");
  assert.equal(revised.workers.length, 1);
  await ask(`Check Worker ${done.workers[0]?.conversationId}`);
  assert.match(answer, /R-00001/);
  const stopped = await p.tickets.update(ticketId, { status: "stopped", allWorkers: true });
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
            call("ticket", { action: "progress" }),
            call("ticket", { action: "outcome" }),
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
  const { id } = await tickets.create({ title: "Fields" });
  await tickets.send(id, { kind: "start", title: "Check" }, "Test actions.");
  await waitFor(() => isProjectQuiet(f.project), "regular report");
  assert.deepEqual(rejected, [true, true, true, true, true]);
  const ticket = await tickets.get(id);
  assert.equal(ticket.status, "review");
  assert.equal(ticket.workers[0]?.progress, undefined);
});

test("a long Ticket shows pending reports beyond the first page without listing every past Worker", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { id } = await f.project.tickets.create({ title: "Long history" });
  const summary = await f.project.harness.commit(async (tx) => {
    const ticket = (await tx.doc(TicketsDoc)).tickets[0];
    assert.ok(ticket);
    const doc = await tx.doc(TicketResultsDoc, id, null);
    for (let n = 1; n <= 100; n++) {
      const conversationId = n + 10;
      ticket.workers.push({
        n,
        conversationId,
        title: `Old ${n}`,
        cwd: ".",
        status: "review",
        activeTasks: 0,
        startedAt: 1,
        updatedAt: 2,
        reportSpecVersion: 1,
      });
      doc.results.push({
        run: n,
        conversationId,
        at: 2,
        outcome: "review",
        entryRef: { conversationId, entryId: n },
        specVersion: 1,
        editedPaths: [],
        description: `Result ${n}`,
        ...(n > 1 && { accepted: true }),
      });
    }
    ticket.status = "review";
    return routerTicketViewInTx(tx, ticket);
  }, BACKGROUND_CONTEXT);
  assert.match(summary, /Pending review: R-00001/);
  assert.match(summary, /R-00100 Result 100/);
  assert.match(summary, /report list before=R-00081/);
  assert.doesNotMatch(summary, /Old \d|R-00002|Result 80/);
});
