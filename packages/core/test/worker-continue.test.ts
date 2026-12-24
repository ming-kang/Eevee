import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import type { WorkerId } from "@eevee/protocol";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  routerUpdateTicket,
  saveReport,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("a message to a reported Worker is picked up by a new one that remembers the work", async (t) => {
  const contexts: string[] = [];
  const receipts: string[] = [];
  let first: WorkerId | undefined;
  let second: WorkerId | undefined;
  let originals = "";
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Worker ")) return reply("Noted.");
      if (text === "Make it shorter.")
        return reply([call("ticket", { action: "reopen", ticketId: "t-1", body: "100 words." })], {
          stopReason: "toolUse",
        });
      const resumed = last?.role === "toolResult" && last.toolName;
      if (resumed === "ticket" || resumed === "worker") receipts.push(text);
      if (resumed === "worker") return reply("Noted.");
      if (resumed === "ticket" || text === "Fix a typo.")
        return reply(
          [call("worker", { action: "send", workerId: second ?? "", message: "Next change." })],
          { stopReason: "toolUse" },
        );
      contexts.push(ctx.messages.map(messageText).join("\n"));
      if (text.endsWith("Draft the opening."))
        return reply([call("write", { path: "opening.md", content: "Fog." })], {
          stopReason: "toolUse",
        });
      if (text.endsWith("Write the rest."))
        return reply([call("history", { action: "read", workerId: first ?? "" })], {
          stopReason: "toolUse",
        });
      if (last?.role === "toolResult" && last.toolName === "history") {
        originals = text;
        return reply("Finished.");
      }
      return reply("Opening: fog over the harbor.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, {
    title: "Essay",
    workerTitle: "Opening B",
    prompt: "Draft the opening.",
    history: "own",
  });
  first = workerId;
  await waitFor(() => isProjectQuiet(p), "opening");
  await saveReport(p, id, workerId, "Opening B");
  const report = await p.tickets.result(id, workerId);
  assert.deepEqual(report.editedPaths, ["opening.md"]);

  const sent = await routerSendTicket(p, id, { kind: "send", workerId }, "Write the rest.");
  assert.notEqual(sent.workerId, workerId);
  assert.equal(sent.dispatchNo, 2);
  await waitFor(() => isProjectQuiet(p), "continuation");
  const continued = (await p.tickets.get(id)).workers[1];
  assert.equal(continued?.id, sent.workerId);
  assert.equal(continued?.continues, workerId);
  assert.equal(continued?.title, "Opening B");
  assert.equal(continued?.history, "own");
  assert.equal(continued?.status, "review");
  assert.match(originals, /Draft the opening\.[\s\S]*fog over the harbor/);
  assert.match(
    contexts[2] ?? "",
    /Draft the opening\.[\s\S]*fog over the harbor[\s\S]*Write the rest\.$/,
  );
  assert.deepEqual((await p.tickets.result(id, sent.workerId)).editedPaths, []);
  assert.deepEqual(await p.tickets.result(id, workerId), report);
  assert.equal((await p.tickets.get(id)).workers[0]?.status, "reported");

  const { daily, byRole } = await p.usageReport();
  assert.equal(
    daily.reduce((total, day) => total + day.totalTokens, 0),
    byRole.router.totalTokens + byRole.worker.totalTokens,
  );

  await saveReport(p, id, sent.workerId, "Whole essay");
  await routerUpdateTicket(p, id, {
    status: "done",
    acceptance: { reportWorkers: [sent.workerId] },
  });

  second = sent.workerId;
  await p.router.send("Fix a typo.");
  await waitFor(() => receipts.length === 1, "sent to an accepted Ticket");
  await waitFor(() => isProjectQuiet(p), "typo fixed");
  const reopened = await p.tickets.get(id);
  assert.equal(reopened.status, "review");
  assert.equal(reopened.acceptance, undefined);
  assert.equal(reopened.closedThrough, 2);
  const fixer = reopened.workers[2];
  assert.ok(fixer);
  assert.equal(fixer.continues, second);
  assert.match(
    receipts[0] ?? "",
    new RegExp(`report was already saved, so .* continues on ${id}[^]*${id} is open again`),
  );

  await saveReport(p, id, fixer.id, "Typo fixed");
  await routerUpdateTicket(p, id, { status: "done", acceptance: { reportWorkers: [fixer.id] } });
  await p.router.send("Make it shorter.");
  await waitFor(() => receipts.length === 3, "reopened and sent");
  await waitFor(() => isProjectQuiet(p), "shortened");
  assert.match(receipts[1] ?? "", /Use worker send to continue with an earlier Worker/);
  assert.equal((await p.tickets.get(id)).workers[3]?.continues, second);
  assert.doesNotMatch(receipts[2] ?? "", /open again/);
});

test("a failed or stopped Worker can be continued without repeating its brief", async (t) => {
  const contexts: string[] = [];
  let started = false;
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 1 } },
    project: { settings: { retry: { enabled: false } } },
    responses: fauxResponses(async (ctx, options) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Worker ")) return reply("Noted.");
      if (text.endsWith("Survey the cellar."))
        return reply("", { stopReason: "error", errorMessage: "quota exhausted" });
      if (text.endsWith("Hold the line.")) {
        started = true;
        await new Promise((resolve) => options?.signal?.addEventListener("abort", resolve));
        return reply("", { stopReason: "aborted" });
      }
      contexts.push(ctx.messages.map(messageText).join("\n"));
      return reply("Recovered.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const failed = await startTicket(p, { title: "Survey", prompt: "Survey the cellar." });
  await waitFor(
    async () => (await p.tickets.get(failed.id)).workers[0]?.status === "failed",
    "failure",
  );
  await waitFor(() => isProjectQuiet(p), "failure notice");
  const target = { kind: "send", workerId: failed.workerId } as const;
  const resumed = await routerSendTicket(p, failed.id, target, "Try again.");
  assert.notEqual(resumed.workerId, failed.workerId);
  await waitFor(() => isProjectQuiet(p), "recovery");
  assert.match(contexts[0] ?? "", /Survey the cellar\.[\s\S]*Try again\.$/);
  await saveReport(p, failed.id, resumed.workerId, "Cellar surveyed");
  assert.equal((await p.tickets.get(failed.id)).status, "review");

  const held = await startTicket(p, { title: "Hold", prompt: "Hold the line." });
  const queued = await startTicket(p, { title: "Later", prompt: "Never starts." });
  await waitFor(() => started, "running Worker");
  for (const { id, workerId } of [queued, held])
    await p.tickets.stop(id, { status: "stopped", workerId });
  await waitFor(() => isProjectQuiet(p), "stop");
  await routerSendTicket(p, held.id, { kind: "send", workerId: held.workerId }, "Carry on.");
  await waitFor(() => isProjectQuiet(p), "continued after stop");
  assert.match(contexts[1] ?? "", /Hold the line\.[\s\S]*Carry on\.$/);
  await p.tickets.stop(held.id, { status: "stopped", allWorkers: true });
  await waitFor(() => isProjectQuiet(p), "Ticket stopped");
  await assert.rejects(
    routerSendTicket(p, held.id, { kind: "send", workerId: held.workerId }, "Once more."),
    { code: "ticket_busy", message: /[Rr]eopen/ },
  );
  await assert.rejects(
    routerSendTicket(p, queued.id, { kind: "send", workerId: queued.workerId }, "Carry on."),
    { code: "ticket_busy", message: /never started/ },
  );
});
