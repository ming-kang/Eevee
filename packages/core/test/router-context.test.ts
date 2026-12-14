import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("the Router resumes after compaction with the user's directions, open Tickets and pending Inbox", async (t) => {
  const storage = new MemoryStorage();
  storage.close = () => Promise.resolve();
  const fixture = await openTestProject({
    storage,
    project: { settings: { compaction: { keepRecentTokens: 12, backgroundTokens: 0 } } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last && messageText(last).includes("<kept-start>"))
        return reply("Investigation finished.");
      return reply("I have reviewed the existing API. ".repeat(5));
    }),
  });
  t.after(() => fixture.close());
  const { project } = fixture;
  const ticket = await startTicket(project, { title: "API audit", prompt: "Inspect the API" });
  await waitFor(() => isProjectQuiet(project), "Worker report");
  await project.tickets.create({ title: "Unsent draft" });
  await project.inbox.create({
    kind: "question",
    ticketId: ticket.id,
    items: [{ question: "Ship today?" }],
  });
  await project.router.send("Keep the existing API.");
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal((await project.router.compact()).compacted, true);
  await project.close();

  let resumed: string[] = [];
  const reopened = await openTestProject({
    dir: fixture.dir,
    storage,
    configCell: fixture.config,
    faux: fixture.faux,
    responses: [
      (ctx) => {
        resumed = ctx.messages.filter((m) => m.role === "user").map(messageText);
        return reply("Ready.");
      },
    ],
  });
  t.after(() => reopened.close());
  await reopened.project.router.send("What's next?");
  await reopened.project.root.waitForIdle(BACKGROUND_CONTEXT);
  const checkpoint = resumed.find((text) => text.includes("Investigation finished."));
  assert.ok(checkpoint);
  assert.ok(checkpoint.includes(`<opening>\nOpen Tickets:\n- ${ticket.id} (review) API audit`));
  assert.match(checkpoint, /Pending Inbox:\n.*Ship today\?\n<\/opening>/);
  assert.match(checkpoint, /<directions>\n\[User\]\nKeep the existing API\.\n<\/directions>/);
  assert.doesNotMatch(checkpoint, /Unsent draft|<memory>/);
  assert.equal(resumed.at(-1), "What's next?");
});
