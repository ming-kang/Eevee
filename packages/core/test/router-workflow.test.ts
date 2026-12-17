import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { annotationBlock, splitAnnotations } from "@eevee/protocol";
import {
  conversationEntries,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  waitFor,
} from "./project-fixture.ts";

function tool(name: string, args: Parameters<typeof call>[1] = {}) {
  return reply([call(name, args)], { stopReason: "toolUse" });
}

test("a user can correct an ongoing check and resume it after restart through the Router alone", async (t) => {
  let ticketId = "";
  let workerId = 0;
  let asked = false;
  const briefs: string[] = [];
  const errors: string[] = [];
  const f = await openTestProject({
    setup: (dir) => writeFile(join(dir, "paper.md"), "# Paper\n\nFigure 6\n"),
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "toolResult") {
        if (last.isError) {
          errors.push(text);
          return reply("Tool failed.");
        }
        if (text.startsWith("Created draft ")) {
          ticketId = /tk-\w+/.exec(text)?.[0] ?? "";
          return tool("worker", {
            action: "start",
            ticketId,
            title: "Data",
            prompt: "Compare Figure 6.",
          });
        }
        if (text.startsWith("Started Worker"))
          workerId = Number(/Started Worker (\d+)/.exec(text)?.[1]);
        if (text.startsWith("Updated tk-") && text.includes("[running]"))
          return tool("worker", {
            action: "send",
            id: workerId,
            message: "Use the updated brief.",
          });
        if (text.startsWith("<ticket ")) {
          briefs.push(text);
          return reply("Figure 6 differs from v3. No data changed.");
        }
        if (last.toolName === "report") {
          const expectedRevision = Number(/revision (\d+)/.exec(text)?.[1]);
          return tool("ticket", {
            action: "accept",
            ticketId,
            expectedRevision,
            reports: ["R-00001"],
            artifacts: [{ title: "Figure 6", reportId: "R-00001", path: "paper.md", line: 3 }],
          });
        }
        if (text.includes("Delivery: eevee:"))
          return reply(
            `Check complete. [Figure 6](${/Figure 6: (eevee:\S+)/.exec(text)?.[1]}) differs from the data.`,
          );
        if (text.includes("Accepted by router"))
          return tool("ticket", {
            action: "reopen",
            ticketId,
            expectedRevision: Number(/revision (\d+)/.exec(text)?.[1]),
          });
        if (text.startsWith("Updated tk-") && text.includes("[draft]"))
          return tool("worker", {
            action: "start",
            ticketId,
            title: "Recheck",
            prompt: "Verify correction.",
          });
        return tool("end_turn");
      }
      if (text === "Check my paper.")
        return tool("ticket", { action: "create", title: "Paper", body: "Compare v1." });
      if (text.endsWith("Compare Figure 6."))
        return tool("ask_router", { question: "Which dataset?" });
      if (text.endsWith("Which dataset?")) asked = true;
      const note = splitAnnotations(text).annotations[0];
      if (note?.source?.kind === "ticket" && note.feedback)
        return tool("ticket", {
          action: "edit",
          ticketId: note.source.ticketId,
          body: note.feedback,
        });
      if (text.endsWith("Use the updated brief.")) return tool("ticket", { action: "read" });
      if (text.includes("R-00001") && text.includes("No data changed."))
        return tool("report", {
          action: "approve",
          ticketId,
          reportId: "R-00001",
          description: "Checked the discrepancy.",
        });
      if (text === "I fixed Figure 6. Check again.")
        return tool("ticket", { action: "read", ticketId });
      if (text.endsWith("Verify correction.")) return reply("Figure 6 now matches.");
      return tool("end_turn");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  await p.router.send("Check my paper.");
  await waitFor(
    async () => asked && (await p.snapshot()).router.activity === "idle",
    "internal question",
  );
  const ticket = await p.tickets.get(ticketId);
  assert.equal(ticket.workers[0]?.phase, "waiting");
  assert.deepEqual(await p.questions.list(), []);
  await p.router.send(
    annotationBlock([
      {
        source: { kind: "ticket", ticketId, title: ticket.title, specVersion: ticket.specVersion },
        excerpt: ticket.body,
        feedback: "Compare v3.",
      },
    ]),
  );
  await waitFor(() => isProjectQuiet(p), "Router delivery");
  assert.deepEqual(errors, []);
  assert.match(briefs[0] ?? "", /Compare v3/);
  const first = await p.tickets.get(ticketId);
  assert.equal(first.status, "done");
  const accepted = first.acceptance;
  assert.ok(accepted?.artifacts?.[0]);
  assert.equal(accepted.specVersion, 2);
  const link = `eevee:${ticketId}/${accepted.revision}/${accepted.artifacts[0].id}`;
  const replies = (await conversationEntries(p.root))
    .flatMap((entry) => entry.model ?? [])
    .filter((m) => m.role === "assistant")
    .map(messageText)
    .filter(Boolean);
  assert.deepEqual(replies, [`Check complete. [Figure 6](${link}) differs from the data.`]);
  const resumed = await f.restart();
  await resumed.router.send("I fixed Figure 6. Check again.");
  await waitFor(() => isProjectQuiet(resumed), "recheck on a fresh Worker");
  assert.deepEqual(errors, []);
  const second = await resumed.tickets.get(ticketId);
  assert.equal(second.status, "review");
  assert.equal(second.acceptance, undefined);
  assert.equal(second.workers.length, 2);
  assert.notEqual(second.workers[0]?.conversationId, second.workers[1]?.conversationId);
  assert.deepEqual((await resumed.tickets.acceptances(ticketId)).acceptances, [accepted]);
});
