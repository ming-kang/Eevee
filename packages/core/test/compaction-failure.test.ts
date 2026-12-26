import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { fauxResponses, lastNonSystem, messageText, openTestProject } from "./project-fixture.ts";

test("manual compaction reports a failed summary as failed and an empty conversation as too short", async (t) => {
  let attempts = 0;
  const f = await openTestProject({
    project: {
      settings: {
        compaction: { keepRecentTokens: 12, backgroundTokens: 0 },
        retry: { enabled: false },
      },
    },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (!last || !messageText(last).startsWith("Stop working on the current task."))
        return reply("word ".repeat(50));
      attempts++;
      return reply("", { stopReason: "error", errorMessage: "503 Service Unavailable" });
    }),
  });
  t.after(() => f.close());
  assert.deepEqual(await f.project.router.compact(), {
    ok: true,
    compacted: false,
    reason: "too_short",
  });
  await f.project.router.send("Hello there.");
  await f.project.root.waitForIdle(BACKGROUND_CONTEXT);
  const result = await f.project.router.compact();
  assert.equal(attempts, 2);
  assert.deepEqual(result, { ok: true, compacted: false, reason: "failed" });
});
