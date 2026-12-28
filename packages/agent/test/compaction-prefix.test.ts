import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { contentText, type Message } from "@earendil-works/pi-ai";
import { CompactionTask, defineExtension, type EntryId, hook } from "@earendil-works/pi-durable";
import { createCachedCompactionExtension, createCodingToolsExtension } from "../src/index.ts";
import { createTestHarness, runTurn, textMessage, toolMessage } from "./harness.ts";

test("compaction sends only the selected prefix and preserves later turns verbatim", async (t) => {
  const selected = Promise.withResolvers<EntryId>();
  const resume = Promise.withResolvers<void>();
  const pause = defineExtension({
    name: "pause-after-selection",
    hooks: [
      hook(CompactionTask, {
        async beforeCompact({ firstKept }) {
          selected.resolve(firstKept);
          await resume.promise;
          return undefined;
        },
      }),
    ],
  });
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension(), pause, createCachedCompactionExtension()],
    settings: { compaction: { enabled: false, keepRecentTokens: 128 } },
  });
  t.after(async () => {
    resume.resolve();
    await th.cleanup();
  });
  const chat = await th.createConversation();
  await writeFile(join(th.dir, "old.txt"), `${"evidence ".repeat(500)}OLD_END`);
  await writeFile(join(th.dir, "kept.txt"), "KEPT_RESULT");
  await writeFile(join(th.dir, "late.txt"), "LATE_RESULT");
  await runTurn(
    th,
    chat,
    [toolMessage("read", { path: "old.txt" }), textMessage("Old answer")],
    "Inspect old.txt",
  );
  const kept = `KEPT_INPUT ${"keep this ".repeat(80)}`;
  let prefix: readonly Message[] = [];
  await runTurn(
    th,
    chat,
    [
      ({ messages }) => {
        prefix = messages.slice(0, -1);
        return toolMessage("read", { path: "kept.txt" });
      },
      textMessage("KEPT_ANSWER"),
    ],
    kept,
  );
  const task = await chat.compact(undefined, context);
  const firstKept = await selected.promise;
  await runTurn(
    th,
    chat,
    [toolMessage("read", { path: "late.txt" }), textMessage("LATE_ANSWER")],
    "LATE_INPUT",
  );
  const view = await chat.context(context);
  const cut = view.entries.findIndex((entry) => entry.id === firstKept);
  assert.ok(cut > 0);
  const tail = view.contributions.slice(cut).flat();
  assert.deepEqual(tail.map((m) => contentText(m.content)).filter(Boolean), [
    kept,
    "KEPT_RESULT",
    "KEPT_ANSWER",
    "LATE_INPUT",
    "LATE_RESULT",
    "LATE_ANSWER",
  ]);
  let summary: readonly Message[] = [];
  th.faux.setResponses([
    ({ messages }) => {
      summary = messages;
      return textMessage("Earlier findings");
    },
  ]);
  resume.resolve();
  await th.harness.waitForTask(task, context);
  await chat.waitForIdle(context);
  let next: readonly Message[] = [];
  await runTurn(
    th,
    chat,
    [
      ({ messages }) => {
        next = messages;
        return textMessage("Done");
      },
    ],
    "Continue",
  );
  const active = next.filter((m) => m.role !== "system");
  assert.match(contentText(active[0]?.content ?? ""), /Earlier findings/);
  assert.deepEqual(active.slice(1, -1), tail);
  assert.equal(contentText(active.at(-1)?.content ?? ""), "Continue");

  assert.deepEqual(JSON.stringify(summary).match(/(?:KEPT|LATE)_\w+/g) ?? [], []);
  assert.equal(summary[0]?.role, "system");
  assert.ok(
    summary.some((m) => m.role === "toolResult" && contentText(m.content).includes("OLD_END")),
  );
  assert.deepEqual(summary.slice(0, -1), prefix);
});
