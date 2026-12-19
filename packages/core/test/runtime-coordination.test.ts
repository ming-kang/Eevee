import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { parseNoticeData, type WorkerId } from "@eevee/protocol";
import { SPEC_CHANGED_NOTE } from "../src/worker-input.ts";
import {
  compactTicketWorker,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  routerSendTicket,
  routerUpdateTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("parallel report notice attributes outcome to the Worker and reports active Ticket status", async (t) => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const notices: string[] = [];
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 2 } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Worker ") || text.startsWith("Ticket t-")) {
        notices.push(text);
        return reply([call("end_turn", {})], { stopReason: "toolUse" });
      }
      if (text.endsWith("First task.")) {
        started.resolve();
        await release.promise;
        return reply("First done.");
      }
      return reply("Second done.");
    }),
  });
  t.after(async () => {
    release.resolve();
    await f.close();
  });
  const p = f.project;
  const { id } = await startTicket(p, { title: "Check results", prompt: "First task." });
  await started.promise;
  const second = await routerSendTicket(p, id, { kind: "start", title: "Second" }, "Second task.");
  await waitFor(() => notices.length >= 1, "first report notice");
  const notice = notices[0] ?? "";
  assert.ok(notice.startsWith(`[Worker report: ${second.workerId} on ${id}]`), notice);
  assert.equal(notice.includes(`Ticket ${id} [review]`), false, notice);
  assert.match(
    notice,
    new RegExp(`Ticket ${id} status: running \\(1 active Worker still running\\)`),
  );
  release.resolve();
  await waitFor(() => isProjectQuiet(p), "quiet");
});

test("user-stopped Worker notice instructs the Router not to restart or replace it", async (t) => {
  const waiting = Promise.withResolvers<void>();
  const notices: string[] = [];
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Hold here?")) {
        waiting.resolve();
        return reply([call("end_turn", {})], { stopReason: "toolUse" });
      }
      if (text.startsWith("[Worker ") || text.startsWith("Ticket t-")) {
        notices.push(text);
        return reply([call("end_turn", {})], { stopReason: "toolUse" });
      }
      if (text.endsWith("Run long check.")) {
        return reply([call("ask_router", { question: "Hold here?" })], { stopReason: "toolUse" });
      }
      return reply("Done.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, {
    title: "Long check",
    prompt: "Run long check.",
  });
  await waiting.promise;
  await p.tickets.stop(id, { status: "stopped", workerId });
  await waitFor(() => notices.length >= 1, "user stop notice");
  const notice = notices[0] ?? "";
  assert.ok(notice.startsWith(`[Worker stopped by user: ${workerId} on ${id}]`), notice);
  assert.match(notice, /Do not restart or replace it unless the user asks/i);
});

test("report approve stays compact while other reports remain pending and returns the full Ticket on the final approval", async (t) => {
  const gate = Promise.withResolvers<void>();
  let started = 0;
  const workerIds: WorkerId[] = [];
  const receipts: string[] = [];
  const body = Array.from(
    { length: 24 },
    (_, i) => `Requirement ${i + 1}: compare value to row ${i + 3} of data.csv without editing.`,
  ).join("\n");
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 3 } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text === "Review all.") {
        const next = workerIds.shift();
        if (next) {
          return reply(
            [
              call("report", {
                action: "approve",
                ticketId: id,
                workerId: next,
                description: "Checked.",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
      }
      if (last?.role === "toolResult" && last.toolName === "report") {
        receipts.push(text);
        const next = workerIds.shift();
        if (next) {
          return reply(
            [
              call("report", {
                action: "approve",
                ticketId: id,
                workerId: next,
                description: "Checked.",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        return reply([call("end_turn", {})], { stopReason: "toolUse" });
      }
      if (text.startsWith("[Worker ") || text.startsWith("Ticket t-")) {
        return reply([call("end_turn", {})], { stopReason: "toolUse" });
      }
      started++;
      await gate.promise;
      return reply("Verified item.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const { id } = await routerCreateTicket(p, { title: "Audit", body });
  for (const label of ["A", "B", "C"]) {
    const sent = await routerSendTicket(p, id, { kind: "start", title: label }, `Check ${label}.`);
    workerIds.push(sent.workerId);
  }
  await waitFor(() => started === 3, "all active");
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "reports delivered");
  await p.router.send("Review all.");
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal(receipts.length, 3);
  assert.equal(receipts[0]?.includes(body), false);
  assert.equal(receipts[1]?.includes(body), false);
  assert.match(receipts[0] ?? "", /Pending review:/);
  assert.equal(receipts[2]?.includes(body), true);
});

test("Worker opening prompt separates Ticket from Assignment, marks independent checks across compaction, and versions spec updates", async (t) => {
  const openings: Record<string, string> = {};
  let continuedMessages: string[] = [];
  let specNotice = "";
  let asked = false;
  const f = await openTestProject({
    project: { settings: { compaction: { keepRecentTokens: 12, backgroundTokens: 0 } } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("Stop working on the current task.")) {
        return reply("Initial check paused on range question.");
      }
      if (text.includes(SPEC_CHANGED_NOTE)) {
        continuedMessages = ctx.messages.filter((m) => m.role === "user").map(messageText);
        specNotice = text;
        return reply([call("ticket", { action: "read" })], { stopReason: "toolUse" });
      }
      if (last?.role === "toolResult" && last.toolName === "ticket") {
        return reply("Refreshed brief.");
      }
      if (text.endsWith("Own check.")) {
        openings.own = text;
        return reply(
          [
            { type: "text", text: "Completed initial inspection of rows 1 to 10. ".repeat(4) },
            call("ask_router", { question: "Confirm range?" }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (text.endsWith("Confirm range?")) {
        asked = true;
        return reply([call("end_turn", {})], { stopReason: "toolUse" });
      }
      if (text.endsWith("Shared check.")) {
        openings.shared = text;
        return reply("Shared done.");
      }
      if (text.endsWith("Proceed.")) return reply("Own done.");
      return reply("Noted.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id } = await routerCreateTicket(p, { title: "Verify table", body: "Check rows 1-10." });
  await routerSendTicket(
    p,
    id,
    { kind: "start", title: "Shared", history: "ticket" },
    "Shared check.",
  );
  await waitFor(() => isProjectQuiet(p), "shared finished");
  const own = await routerSendTicket(
    p,
    id,
    { kind: "start", title: "Blind", history: "own" },
    "Own check.",
  );
  await waitFor(() => asked, "own waiting");
  assert.match(openings.shared ?? "", /<\/ticket>\n\n\[Assignment\]\nShared check\.$/);
  assert.doesNotMatch(openings.shared ?? "", /Independent check/);
  assert.match(
    openings.own ?? "",
    /<\/ticket>\n\n\[Independent check:[\s\S]*Workspace files are still shared\.\]\n\n\[Assignment\]\nOwn check\.$/,
  );

  assert.equal(await compactTicketWorker(p, own.workerId), true);
  const routerEntries = (await p.router.entries({ order: "ascending" }, 50)).items;
  const questionNotice = routerEntries.find(
    (entry) => parseNoticeData(entry.data)?.type === "ticket_message",
  );
  const questionText = questionNotice?.model?.map(messageText).join("") ?? "";
  assert.match(
    questionText,
    new RegExp(
      `^\\[Worker question: ${own.workerId} on ${id} · waiting for reply via worker send\\]`,
    ),
  );

  await routerUpdateTicket(p, id, { body: "Check rows 1-20." });
  await routerSendTicket(p, id, { kind: "send", workerId: own.workerId }, "Proceed.");
  await waitFor(() => isProjectQuiet(p), "own finished");
  const summaryText = continuedMessages.find((msg) => msg.includes("Initial check paused")) ?? "";
  assert.match(summaryText, /Independent check:[\s\S]*Workspace files are still shared/);
  assert.match(summaryText, /<directions>\n\[Router\]\nOwn check\.\n<\/directions>/);
  assert.match(specNotice, /\(spec v1 -> v2\)/);
  assert.match(specNotice, /without a section/);
});
