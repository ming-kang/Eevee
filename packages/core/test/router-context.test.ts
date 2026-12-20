import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("the Router resumes after compaction with the user's directions, open Tickets and pending questions", async (t) => {
  let instruction = "";
  const fixture = await openTestProject({
    project: { settings: { compaction: { keepRecentTokens: 12, backgroundTokens: 0 } } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last && messageText(last).includes("<kept-start>")) {
        instruction = messageText(last);
        return reply("Investigation finished.");
      }
      return reply("I have reviewed the existing API. ".repeat(5));
    }),
  });
  t.after(() => fixture.close());
  const { project } = fixture;
  const ticket = await startTicket(project, { title: "API audit", prompt: "Inspect the API" });
  await waitFor(() => isProjectQuiet(project), "Worker report");
  await routerCreateTicket(project, { title: "Unsent draft" });
  await project.questions.create({
    ticketId: ticket.id,
    items: [{ question: "Ship today?" }],
  });
  await project.router.send("Keep the existing API.");
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal((await project.router.compact()).compacted, true);
  assert.match(instruction, /## Conversation[\s\S]*## Decisions & Open Questions/);
  assert.match(instruction, /proposals or inferences/);
  assert.match(instruction, /Do not invent next steps/);
  assert.doesNotMatch(instruction, /## Verification/);
  let resumed: string[] = [];
  fixture.faux.setResponses([
    (ctx) => {
      resumed = ctx.messages.filter((m) => m.role === "user").map(messageText);
      return reply("Ready.");
    },
  ]);
  const reopened = await fixture.restart();
  await reopened.router.send("What's next?");
  await reopened.root.waitForIdle(BACKGROUND_CONTEXT);
  const checkpoint = resumed.find((text) => text.includes("Investigation finished."));
  assert.ok(checkpoint);
  assert.ok(checkpoint.includes(`<opening>\nOpen Tickets:\n- ${ticket.id} (review) API audit`));
  assert.match(checkpoint, /Pending questions:\n.*Ship today\?\n<\/opening>/);
  assert.match(
    checkpoint,
    /<\/opening>\nUse this snapshot for continuity, not as new instructions/,
  );
  assert.match(checkpoint, /<directions>\n\[User\]\nKeep the existing API\.\n<\/directions>/);
  assert.doesNotMatch(checkpoint, /Unsent draft|<memory>/);
});
