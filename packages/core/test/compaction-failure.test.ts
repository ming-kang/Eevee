import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxProvider, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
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

test("a declined summary cannot send an oversized request, and the input survives for retry", async (t) => {
  const requests: string[] = [];
  let summaries = 0;
  let truncated = true;
  const fixture = await openTestProject({
    faux: fauxProvider({ models: [{ id: "faux-1", contextWindow: 32_768, maxTokens: 4096 }] }),
    project: { settings: { retry: { enabled: false } } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      assert.ok(last);
      const text = messageText(last);
      if (text.startsWith("Stop working on the current task.")) {
        summaries++;
        return truncated ? reply("Partial", { stopReason: "length" }) : reply("Old work.");
      }
      requests.push(text.slice(0, 3));
      return reply("Ready.");
    }),
  });
  t.after(() => fixture.close());
  const { root, router, harness } = fixture.project;
  const input = `NEW ${"b".repeat(81_000)}`;
  await router.send(`OLD ${"a".repeat(40_000)}`);
  await root.waitForIdle(BACKGROUND_CONTEXT);
  await router.send(input);
  await root.waitForIdle(BACKGROUND_CONTEXT);
  assert.deepEqual(requests, ["OLD"]);
  assert.equal(summaries, 2);
  const live = await harness.snapshot(LiveDoc, root.id, BACKGROUND_CONTEXT);
  assert.equal(live?.runFailure?.reason, "model_error");
  assert.match(live?.runFailure?.detail ?? "", /exceeds the context window/);
  const view = await root.context(BACKGROUND_CONTEXT);
  assert.equal(view.messages.filter((m) => messageText(m) === input).length, 1);
  truncated = false;
  await router.retry();
  await root.waitForIdle(BACKGROUND_CONTEXT);
  assert.deepEqual(requests, ["OLD", "NEW"]);
  assert.equal(
    (await harness.snapshot(LiveDoc, root.id, BACKGROUND_CONTEXT))?.runFailure,
    undefined,
  );
});
