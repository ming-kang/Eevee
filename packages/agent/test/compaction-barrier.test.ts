import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  contentText,
  type FauxResponseFactory,
  type Message,
  fauxAssistantMessage as reply,
} from "@earendil-works/pi-ai";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { CompactionEntry, LiveDoc } from "@earendil-works/pi-durable";
import { compactionBarrierTask } from "../src/extensions/cached-compaction/barrier.ts";
import { createCachedCompactionExtension, createCodingToolsExtension } from "../src/index.ts";
import {
  conversationEntries,
  createTestHarness,
  runTurn,
  toolMessage,
  waitFor,
} from "./harness.ts";

const extra = `GUIDANCE ${"g".repeat(18_000)}`;

async function start(t: TestContext, mode: "large" | "small" | "manual") {
  const manual = mode === "manual";
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension(), createCachedCompactionExtension()],
    model: { contextWindow: 32_000 },
    settings: {
      compaction: { reserveTokens: 4800, backgroundTokens: manual ? 0 : 1600, keepRecentTokens: 0 },
    },
  });
  const foreground = Promise.withResolvers<void>();
  const summary = Promise.withResolvers<void>();
  const requests: (readonly Message[])[] = [];
  const waits: (readonly number[])[] = [];
  let summaries = 0;
  const observation = th.harness.observeCommits({
    advance: ({ changes }) => {
      for (const change of changes) {
        if (change.type !== "task" || change.value.kind !== compactionBarrierTask.definition.name)
          continue;
        const { state } = change.value;
        if (state.status === "waiting") waits.push(state.on);
      }
    },
    end() {},
  });
  t.after(async () => {
    foreground.resolve();
    summary.resolve();
    observation.detach();
    await th.cleanup();
  });
  const chat = await th.createConversation();
  await writeFile(join(th.dir, "sample.txt"), mode === "small" ? "small" : "x".repeat(18_000));
  await runTurn(th, chat, [() => reply("Initial answer")], "s".repeat(48_000));
  const used = estimateContextTokens((await chat.context(context)).messages).tokens;
  const current = "c".repeat(Math.floor((26_000 - used) * 3.5));
  const respond: FauxResponseFactory = async ({ messages }) => {
    const last = messages.findLast((m) => m.role !== "system");
    if (
      last?.role === "user" &&
      contentText(last.content).startsWith("Stop working on the current task.")
    ) {
      if (++summaries === 1) await summary.promise;
      return reply("BACKGROUND HANDOFF");
    }
    requests.push(messages);
    if (requests.length === 1) {
      await foreground.promise;
      return toolMessage("read", { path: "sample.txt" });
    }
    return reply("Done");
  };
  th.faux.setResponses(Array.from({ length: 8 }, () => respond));
  await chat.submit({ type: "input", content: current }, context);
  await waitFor(() => requests.length > 0, "foreground request");
  if (manual) await chat.compact(undefined, context);
  await waitFor(() => summaries === 1, "concurrent summary");
  const active = (await th.harness.snapshot(LiveDoc, chat.id, context))?.compactions?.[0];
  assert.ok(active && !active.blocking);
  assert.equal(active.trigger, manual ? "manual" : "threshold");
  return {
    chat,
    requests,
    waits,
    proceed: foreground.resolve,
    async waiting() {
      await waitFor(
        () => waits.length > 0 || summaries > 1 || requests.length > 2,
        "compaction barrier",
      );
      assert.deepEqual(waits, [[active.taskId]]);
      assert.equal(summaries, 1);
    },
    async finish() {
      summary.resolve();
      await th.harness.waitForTask(active.taskId, context);
      await chat.waitForIdle(context);
      assert.equal(summaries, 1);
      assert.equal((await conversationEntries(chat)).filter(CompactionEntry.is).length, 1);
      const messages = requests.at(-1) ?? [];
      assert.ok(
        messages.some(
          (m) => m.role === "user" && contentText(m.content).includes("BACKGROUND HANDOFF"),
        ),
      );
      assert.equal(
        messages.filter((m) => m.role === "user" && contentText(m.content) === current).length,
        1,
      );
      assert.equal(messages.filter((m) => m.role === "toolResult").length, 1);
      return messages;
    },
  };
}

for (const mode of ["large", "manual"] as const) {
  test(`a ${mode === "large" ? "background" : "manual"} summary is joined instead of duplicated after a large tool result`, async (t) => {
    const turn = await start(t, mode);
    turn.proceed();
    await turn.waiting();
    assert.equal(turn.requests.length, 1);
    await turn.finish();
  });
}

for (const whenBusy of ["steer", "followUp"] as const) {
  test(`pending ${whenBusy} counts only at its delivery boundary`, async (t) => {
    const turn = await start(t, "small");
    await turn.chat.submit({ type: "input", whenBusy, content: extra }, context);
    turn.proceed();
    await turn.waiting();
    assert.equal(turn.requests.length, whenBusy === "steer" ? 1 : 2);
    const messages = await turn.finish();
    assert.equal(
      messages.filter((m) => m.role === "user" && contentText(m.content) === extra).length,
      1,
    );
  });
}

test("one-at-a-time steering does not count the second input until the final boundary", async (t) => {
  const turn = await start(t, "small");
  await turn.chat.submit({ type: "input", whenBusy: "steer", content: "first" }, context);
  await turn.chat.submit({ type: "input", whenBusy: "steer", content: extra }, context);
  turn.proceed();
  await turn.waiting();
  assert.equal(turn.requests.length, 2);
  const messages = await turn.finish();
  const users = messages.filter((m) => m.role === "user").map((m) => contentText(m.content));
  assert.deepEqual(users.slice(-2), ["first", extra]);
});

test("a higher per-model boundary lets the tool round proceed before the summary", async (t) => {
  const turn = await start(t, "large");
  await turn.chat.configure(
    {
      compaction: { reserveTokens: 8000, modelOverrides: { "faux/faux-1": { reserveTokens: 0 } } },
    },
    context,
  );
  turn.proceed();
  await turn.chat.waitForIdle(context);
  assert.equal(turn.requests.length, 2);
  assert.deepEqual(turn.waits, []);
});

test("a queued reset skips the barrier even after a large tool result", async (t) => {
  const turn = await start(t, "large");
  await turn.chat.reset(undefined, context);
  turn.proceed();
  await turn.chat.waitForIdle(context);
  assert.equal(turn.requests.length, 1);
  assert.deepEqual(turn.waits, []);
});

test("stop interrupts a generation waiting for background compaction", async (t) => {
  const turn = await start(t, "large");
  turn.proceed();
  await turn.waiting();
  await turn.chat.abort(context);
  assert.equal(turn.requests.length, 1);
});
