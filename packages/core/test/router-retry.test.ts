import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { CompactionEntry, UserEntry } from "@earendil-works/pi-durable";
import { conversationEntries, messageText, openTestProject } from "./project-fixture.ts";

test("Router regeneration restores the prompt lost to compaction without duplicating the input", async (t) => {
  let request: string[] = [];
  const fixture = await openTestProject({
    project: { settings: { compaction: { keepRecentTokens: 1, backgroundTokens: 0 } } },
    responses: [
      reply("Earlier answer."),
      reply("Old answer."),
      reply("Compacted earlier context."),
      (ctx) => {
        request = ctx.messages.filter((m) => m.role !== "system").map(messageText);
        return reply("Fresh answer.");
      },
    ],
  });
  t.after(() => fixture.close());
  const { router, root } = fixture.project;
  for (const prompt of ["Earlier prompt.", "Retry this prompt."]) {
    await router.send(prompt);
    await root.waitForIdle(context);
  }
  await router.compact();
  const { head, entries } = await root.context(context);
  assert.ok(head && CompactionEntry.is(head));
  assert.deepEqual(
    entries.slice(1).flatMap((entry) => entry.model?.map(messageText) ?? []),
    ["Old answer."],
  );

  await router.retry();
  await root.waitForIdle(context);
  assert.match(request[0] ?? "", /Compacted earlier context\./);
  assert.deepEqual(request.slice(1), ["Retry this prompt."]);
  const raw = await conversationEntries(root);
  assert.equal(raw.filter((entry) => UserEntry.is(entry)).length, 2);
  assert.deepEqual((await root.context(context)).messages.slice(-2).map(messageText), [
    "Retry this prompt.",
    "Fresh answer.",
  ]);
});
