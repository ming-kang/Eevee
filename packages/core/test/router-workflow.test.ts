import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { annotationBlock, splitAnnotations, TicketId, WorkerId } from "@eevee/protocol";
import {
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

test("a user can correct an ongoing check, publish a reply link and resume on a fresh Worker after restart", async (t) => {
  let ticketId = TicketId.from(1);
  let revision = 1;
  let workerId = WorkerId.from(1);
  let reopenedOnce = false;
  let asked = false;
  const briefs: string[] = [];
  const errors: string[] = [];
  let replyLink = "";
  const f = await openTestProject({
    setup: (_, workDir) => writeFile(join(workDir, "paper.md"), "# Paper\n\nFigure 6\n"),
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";

      if (last?.role === "user") {
        if (text.endsWith("Compare Figure 6."))
          return tool("message_router", { message: "Which dataset?" });
        if (text.endsWith("Use the updated brief."))
          return tool("read", { path: `eevee:${ticketId}` });
        if (text.endsWith("Verify correction.")) return reply("Figure 6 now matches.");
      }

      if (last?.role === "toolResult") {
        if (last.toolName === "ticket" && !last.isError) {
          const found = /revision (\d+)/.exec(text)?.[1];
          if (found) revision = Number(found);
        }
        if (last.toolName === "message_router" && !last.isError)
          return reply("Asked the Router; waiting for dataset guidance.");
        if (last.toolName === "read" && text.includes("Compare v3.")) {
          briefs.push(text);
          return reply("Figure 6 differs from v3. No data changed.");
        }
        if (last.isError) {
          errors.push(text);
          return reply("Tool failed.");
        }
        if (last.toolName === "ticket" && text.startsWith("Opened t-")) {
          ticketId = TicketId.parse(/t-\d+/.exec(text)?.[0]);
          if (!reopenedOnce) {
            reopenedOnce = true;
            return tool("worker", {
              action: "start",
              profile: "Balanced",
              ticketId,
              title: "Data",
              prompt: "Compare Figure 6.",
            });
          }
          return tool("worker", {
            action: "start",
            profile: "Balanced",
            ticketId,
            title: "Recheck",
            prompt: "Verify correction.",
          });
        }
        if (text.startsWith("Assigned Worker") && text.includes(workerId)) {
          return tool("end_turn");
        }
        if (text.startsWith("Assigned Worker")) {
          workerId = WorkerId.parse(/Assigned Worker (w-\d+)/.exec(text)?.[1]);
          return tool("end_turn");
        }
        if (last.toolName === "ticket" && text.startsWith("Updated t-")) {
          return tool("worker", {
            action: "send",
            workerId,
            message: "Use the updated brief.",
          });
        }
        if (last.toolName === "worker" && text.startsWith("Closed Worker")) {
          return tool("ticket", { action: "close", ticketId, revision });
        }
        if (last.toolName === "ticket" && text.startsWith("Closed t-")) {
          return reply(`Check complete. [Reply](${replyLink}) differs from the data.`);
        }
        return tool("end_turn");
      }

      const note = splitAnnotations(text).annotations[0];
      if (note?.source?.kind === "ticket" && note.feedback) {
        return tool("ticket", {
          action: "edit",
          ticketId: note.source.ticketId,
          revision,
          edits: [{ oldText: "Compare v1.", newText: note.feedback }],
        });
      }
      if (text.startsWith("[Worker message:") && text.includes("Which dataset?")) {
        asked = true;
        return tool("end_turn");
      }
      if (
        text.startsWith("[Worker reply:") &&
        text.includes(workerId) &&
        text.includes("No data changed.")
      ) {
        const link = /\[(eevee:w-\d+\/m-\d+)\]\(eevee:w-\d+\/m-\d+\)/.exec(text)?.[1];
        assert.ok(link, text);
        assert.ok(link.startsWith(`eevee:${workerId}/m-`), text);
        replyLink = link;
        return tool("worker", { action: "close", workerId });
      }
      if (text === "Check my paper.")
        return tool("ticket", { action: "open", content: "# Paper\n\nCompare v1.\n" });
      if (text === "I fixed Figure 6. Check again.")
        return tool("ticket", { action: "open", ticketId, revision });
      return tool("end_turn");
    }, 80),
  });
  t.after(() => f.close());
  const p = f.project;
  await p.router.send("Check my paper.");
  await waitFor(
    async () =>
      asked &&
      (await p.snapshot()).router.activity === "idle" &&
      (await p.tickets.result(ticketId, workerId)).text ===
        "Asked the Router; waiting for dataset guidance.",
    "Worker normal reply and Router notice handling",
  );
  const ticket = await p.tickets.get(ticketId);
  assert.equal(
    ticket.workers[0]?.activity,
    "idle",
    "Worker that replied normally is idle and open",
  );
  assert.equal(ticket.workers[0]?.closedAt, undefined);
  assert.deepEqual(await p.questions.list(), []);

  await p.router.send(
    annotationBlock([
      {
        source: { kind: "ticket", ticketId, title: "Paper" },
        excerpt: "Compare v1.",
        feedback: "Compare v3.",
      },
    ]),
  );
  await waitFor(() => isProjectQuiet(p), "corrected workflow completed");
  assert.deepEqual(errors, []);
  assert.match(briefs[0] ?? "", /Compare v3\./);
  assert.ok(replyLink.startsWith(`eevee:${workerId}/m-`));

  const first = await p.tickets.get(ticketId);
  assert.ok(first.closedAt !== undefined);
  assert.ok(first.workers[0]?.closedAt !== undefined);
  assert.equal(first.workers[0]?.activity, "closed");
  assert.ok(first.workers[0]?.reply?.entryId);
  const replies = (
    await p.root.entries({ order: "ascending" }, 300, undefined, BACKGROUND_CONTEXT)
  ).items
    .flatMap((entry) => entry.model ?? [])
    .filter((m) => m.role === "assistant")
    .map(messageText)
    .filter(Boolean);
  assert.deepEqual(replies, [`Check complete. [Reply](${replyLink}) differs from the data.`]);

  const resumed = await f.restart();
  await resumed.router.send("I fixed Figure 6. Check again.");
  await waitFor(() => isProjectQuiet(resumed), "recheck on a fresh Worker");
  assert.deepEqual(errors, []);
  const second = await resumed.tickets.get(ticketId);
  assert.equal(second.closedAt, undefined);
  assert.equal(second.workers.length, 2);
  assert.notEqual(second.workers[0]?.id, second.workers[1]?.id);
  assert.ok(
    second.workers[0]?.closedAt !== undefined,
    "reopening Ticket never reopens closed Worker",
  );
  assert.equal(second.workers[1]?.closedAt, undefined);
  assert.equal(
    (await resumed.tickets.result(ticketId, second.workers[1]?.id as WorkerId)).text,
    "Figure 6 now matches.",
  );
});
