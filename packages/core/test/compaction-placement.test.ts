import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { LiveDoc, UserEntry } from "@earendil-works/pi-durable";
import { isCompactionEntry, PASSIVE_COMPACTION_KIND } from "@eevee/protocol";
import {
  conversationEntries,
  fauxResponses,
  lastNonSystem,
  messageText,
  openTestProject,
  waitFor,
} from "./project-fixture.ts";

async function holdFirstSummary(t: TestContext) {
  const release = Promise.withResolvers<void>();
  let attempts = 0;
  const fixture = await openTestProject({
    project: { settings: { compaction: { keepRecentTokens: 1, backgroundTokens: 0 } } },
    responses: fauxResponses(async (ctx, options) => {
      const last = lastNonSystem(ctx);
      if (!last || !messageText(last).startsWith("Stop working on the current task."))
        return reply("Turn finished.");
      if (++attempts > 1) return reply("Newer summary.");
      options?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
      await release.promise;
      return reply("First summary.");
    }),
  });
  t.after(async () => {
    release.resolve();
    await fixture.close();
  });
  const { root, router } = fixture.project;
  await router.send("Initial conversation. ".repeat(300));
  await root.waitForIdle(context);
  return {
    fixture,
    attempts: () => attempts,
    ready: () => waitFor(() => attempts > 0, "first summary"),
    release: release.resolve,
  };
}

test("simultaneous manual requests share one summary and one placement", async (t) => {
  const { fixture, ready, release, attempts } = await holdFirstSummary(t);
  const { root, router } = fixture.project;
  const finish = await Promise.all([router.startCompaction(), router.startCompaction()]);
  await ready();
  release();
  const results = await Promise.all(finish.map((wait) => wait()));
  assert.equal(attempts(), 1);
  assert.ok(results.every((result) => result.compacted));
  assert.equal((await conversationEntries(root)).filter(isCompactionEntry).length, 1);
});

test("a custom focus cannot be silently acknowledged by an unrelated summary", async (t) => {
  const { fixture, ready, release, attempts } = await holdFirstSummary(t);
  const { router } = fixture.project;
  const first = router.startCompaction();
  await assert.rejects(router.startCompaction("Retain the failed experiments"), {
    code: "router_busy",
  });
  const finish = await first;
  await ready();
  await assert.rejects(router.startCompaction("Retain the failed experiments"), {
    code: "router_busy",
  });
  const joined = await router.startCompaction();
  release();
  assert.ok((await finish()).compacted);
  assert.ok((await joined()).compacted);
  assert.equal(attempts(), 1);
});

test("a blocking recovery supersedes an older queued summary even at the same cut", async (t) => {
  const { fixture, ready, release } = await holdFirstSummary(t);
  const { root, router } = fixture.project;
  await root.configure(
    { compaction: { reserveTokens: 127_000, keepRecentTokens: 1, backgroundTokens: 0 } },
    context,
  );
  await router.send("New instructions");
  await ready();
  const kept = (await conversationEntries(root)).findLast(UserEntry.is);
  assert.ok(kept);
  const earlier = await root.submit(
    {
      type: "write",
      entry: {
        kind: PASSIVE_COMPACTION_KIND,
        head: kept.id,
        model: [{ role: "user", content: "Obsolete summary.", timestamp: Date.now() }],
      },
    },
    context,
  );
  assert.equal((await earlier.status(context)).status, "queued");
  release();
  await root.waitForIdle(context);
  const head = (await root.context(context)).head;
  assert.equal(head?.head, kept.id);
  assert.equal((await earlier.status(context)).status, "unanswered");
  assert.equal((await conversationEntries(root)).filter(isCompactionEntry).length, 1);
});

test("a newer head at the same cut wins over a late summary", async (t) => {
  const { fixture, ready, release } = await holdFirstSummary(t);
  const { root, router, harness } = fixture.project;
  const finish = await router.startCompaction();
  await ready();
  await harness.waitForTask(await root.compact(undefined, context), context);
  const head = (await root.context(context)).head;
  assert.ok(head);
  assert.ok(head.model?.some((message) => messageText(message).includes("Newer summary.")));
  release();
  assert.equal((await finish()).compacted, false);
  assert.equal((await root.context(context)).head?.id, head.id);
  assert.equal((await conversationEntries(root)).filter(isCompactionEntry).length, 1);
});

test("a reset during a manual summary invalidates the old prefix", async (t) => {
  const { fixture, ready, release } = await holdFirstSummary(t);
  const { root, router } = fixture.project;
  const finish = await router.startCompaction();
  await ready();
  await root.reset("Fresh start.", context);
  release();
  assert.equal((await finish()).compacted, false);
  assert.equal((await conversationEntries(root)).filter(isCompactionEntry).length, 0);
});

test("restarting mid-summary never moves the chosen cut into later input", async (t) => {
  const { fixture, ready, attempts } = await holdFirstSummary(t);
  const { root, router, harness } = fixture.project;
  await router.startCompaction();
  await ready();
  const current = (await harness.snapshot(LiveDoc, root.id, context))?.compactions?.[0];
  assert.ok(current);
  const later = "Later instruction: no edits. ".repeat(300);
  await router.send(later);
  await waitFor(
    async () => !(await harness.snapshot(LiveDoc, root.id, context))?.run,
    "new answer",
  );
  await fixture.restart();
  await fixture.project.harness.waitForTask(current.taskId, context);
  const view = await fixture.project.root.context(context);
  assert.equal(view.messages.filter((m) => messageText(m) === later).length, 1);
  assert.equal(view.head, undefined);
  assert.equal(attempts(), 1);
});
