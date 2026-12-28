import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  fauxProvider,
  fauxToolCall,
  type Message,
  fauxAssistantMessage as reply,
} from "@earendil-works/pi-ai";
import { estimateContextTokens, estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { CompactionTask, LiveDoc } from "@earendil-works/pi-durable";
import { isCompactionEntry } from "@eevee/protocol";
import {
  conversationEntries,
  fauxResponses,
  lastNonSystem,
  messageText,
  openTestProject,
  waitFor,
} from "./project-fixture.ts";

for (const ready of [true, false]) {
  const timing = ready ? "adopts it early at 380k" : "waits for it at 400k";
  test(`a 1M Router starts one summary at 350k and ${timing}`, { timeout: 15_000 }, async (t) => {
    const releaseSummary = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    const requests: (readonly Message[])[] = [];
    const summaries: (readonly Message[])[] = [];
    const seed = "s".repeat(1_180_000);
    const guidance = `Wait for review. ${"g".repeat(100_000)}`;
    const fixture = await openTestProject({
      faux: fauxProvider({ models: [{ id: "faux-1", contextWindow: 1_000_000 }] }),
      setup: (dir) => writeFile(join(dir, "sample.txt"), "Result after the cut"),
      responses: fauxResponses(async (input) => {
        const last = lastNonSystem(input);
        if (last && messageText(last).startsWith("Stop working on the current task.")) {
          summaries.push(input.messages);
          await releaseSummary.promise;
          return reply("Earlier work summarized.");
        }
        requests.push(input.messages);
        if (last && messageText(last).startsWith("Read now.")) {
          await releaseRead.promise;
          return reply(fauxToolCall("read", { path: "sample.txt" }, { id: "sample" }), {
            stopReason: "toolUse",
          });
        }
        return reply("Done.");
      }),
    });
    const { harness, router, root } = fixture.project;
    const tasks = new Set<number>();
    const waits: (readonly number[])[] = [];
    const observer = harness.observeCommits({
      advance: ({ changes }) => {
        for (const change of changes) {
          if (change.type !== "task") continue;
          const { kind, id, state } = change.value;
          if (kind === CompactionTask.definition.name) tasks.add(id);
          if (state.status === "waiting" && state.on.some((id) => tasks.has(id)))
            waits.push(state.on);
        }
      },
      end() {},
    });
    t.after(async () => {
      releaseRead.resolve();
      releaseSummary.resolve();
      observer.detach();
      await fixture.close();
    });
    async function inputAt(target: number, label: string) {
      const used = estimateContextTokens((await root.context(context)).messages).tokens;
      return label.padEnd(Math.floor((target - used) * 3.5), "x");
    }
    await router.send(seed);
    await root.waitForIdle(context);
    assert.equal(tasks.size, 0);
    const kept = await inputAt(350_100, "Keep this.");
    await router.send(kept);
    await root.waitForIdle(context);
    await waitFor(() => summaries.length > 0, "automatic summary");
    const [active] = (await harness.snapshot(LiveDoc, root.id, context))?.compactions ?? [];
    assert.ok(active && !active.blocking && active.trigger === "threshold");
    assert.equal(estimateContextTokens(requests[1] ?? []).tokens, 350_100);
    const later = await inputAt(380_000, "Read now.");
    await router.send(later);
    await waitFor(() => requests.length === 3, "foreground proceeds while summary is held");
    assert.equal(estimateContextTokens(requests[2] ?? []).tokens, 380_000);
    assert.ok(requests[2]?.some((m) => messageText(m) === seed));
    if (ready) {
      releaseSummary.resolve();
      await harness.waitForTask(active.taskId, context);
      releaseRead.resolve();
    } else {
      await router.send(guidance);
      releaseRead.resolve();
      await waitFor(() => waits.length > 0 || tasks.size > 1, "high watermark");
      assert.deepEqual(waits, [[active.taskId]]);
      const used = estimateContextTokens((await root.context(context)).messages).tokens;
      assert.ok(used < 400_000 && used + estimateTextTokens(guidance) >= 400_000);
      assert.equal(requests.length, 3);
      releaseSummary.resolve();
    }
    await root.waitForIdle(context);
    assert.equal(tasks.size, 1);
    assert.equal(summaries.length, 1);
    assert.ok(summaries[0]?.some((m) => messageText(m) === seed));
    assert.ok(!summaries[0]?.some((m) => messageText(m) === kept));
    assert.equal((await conversationEntries(root)).filter(isCompactionEntry).length, 1);
    assert.equal(requests.length, 4);
    const next = requests[3] ?? [];
    const users = next.filter((m) => m.role === "user").map(messageText);
    assert.match(users[0] ?? "", /Earlier work summarized\./);
    const tail = ready ? [kept, later] : [kept, later, guidance];
    assert.equal(users.length, tail.length + 1);
    assert.ok(tail.every((text, index) => users[index + 1] === text));
    const calls = next.flatMap((m) =>
      m.role === "assistant"
        ? m.content.filter((part) => part.type === "toolCall").map((part) => part.id)
        : [],
    );
    assert.deepEqual(calls, ["sample"]);
    const results = next.filter((m) => m.role === "toolResult" && m.toolCallId === "sample");
    assert.deepEqual(results.map(messageText), ["Result after the cut"]);
  });
}
