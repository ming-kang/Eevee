import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { defineExtension, defineTool, type TaskId } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { num, obj } from "@earendil-works/pi-schema";
import { createCodemodeExtension } from "../src/extensions/codemode/index.ts";
import {
  createTestHarness,
  resultText,
  runTurn,
  textMessage,
  toolMessage,
  waitFor,
} from "./harness.ts";

function watchSandboxStarts(t: { after: (fn: () => void) => void }) {
  const original = CodemodeSandbox.prototype.start;
  const calls: { code: string; timeoutMs: number | undefined; at: number }[] = [];
  CodemodeSandbox.prototype.start = function (code, options) {
    calls.push({ code, timeoutMs: options.timeoutMs, at: Date.now() });
    return original.call(this, code, options);
  };
  t.after(() => {
    CodemodeSandbox.prototype.start = original;
  });
  return calls;
}

function parkingExtension() {
  return defineExtension({
    name: "test.codemode-park",
    tools: [
      defineTool({
        name: "park_briefly",
        description: "Parks until the given wall-clock timestamp has passed.",
        parameters: obj({ until: num() }),
        execute: async (args) => {
          if (Date.now() < args.until) return { kind: "sleep", until: args.until };
          return { output: [{ type: "text" as const, text: "woke" }] };
        },
      }),
    ],
  });
}

async function readRunStart(storage: MemoryStorage, taskId: TaskId) {
  const record = await storage.findDocument(
    { kind: "pi.codemode.run", scope: { kind: "task", taskId } },
    "current",
    BACKGROUND_CONTEXT,
  );
  assert.ok(record, "expected pi.codemode.run document");
  const stored = await storage.document(record.id, "current", BACKGROUND_CONTEXT);
  assert.ok(stored);
  const value = stored.value as {
    start?: { startedAt: number; deadline?: number; maxOutputTokens?: number };
  };
  assert.ok(value.start);
  return value.start;
}

test("default codemode timeout persists a fixed absolute deadline and deadline task across park wake", async (t) => {
  const calls = watchSandboxStarts(t);
  const storage = new MemoryStorage();
  const sleepUntil = Date.now() + 600;
  const th = await createTestHarness({
    storage,
    extensions: [createCodemodeExtension({ timeoutMs: 4_000 }), parkingExtension()],
  });
  try {
    const conversation = await th.createConversation();
    const turn = runTurn(th, conversation, [
      toolMessage("codemode", {
        code: `const r = await tools.park_briefly({ until: ${sleepUntil} }); return r;`,
      }),
      textMessage("done"),
    ]);

    await waitFor(async () => {
      const tasks = await storage.scanTasks(
        { kind: "pi.codemode.deadline" },
        10,
        undefined,
        BACKGROUND_CONTEXT,
      );
      return tasks.items.length > 0;
    }, "codemode deadline task");

    const deadlines = (
      await storage.scanTasks({ kind: "pi.codemode.deadline" }, 10, undefined, BACKGROUND_CONTEXT)
    ).items;
    assert.equal(deadlines.length, 1);
    const deadlineTask = deadlines[0];
    assert.ok(deadlineTask?.owner !== undefined);
    const until = (deadlineTask.input as { until: number }).until;
    const runStart = await readRunStart(storage, deadlineTask.owner);
    assert.equal(runStart.deadline, until);
    assert.equal(runStart.deadline - runStart.startedAt, 4_000);

    const results = await turn;
    const codemodeResult = results.find((item) => item.toolName === "codemode");
    assert.ok(codemodeResult);
    assert.equal(codemodeResult.isError, false);
    assert.ok(calls.length >= 2, `expected park/replay to call start twice, got ${calls.length}`);
    const firstTimeout = calls[0]?.timeoutMs;
    const lastTimeout = calls.at(-1)?.timeoutMs;
    assert.ok(firstTimeout !== undefined && firstTimeout > 3_000 && firstTimeout <= 4_000);
    assert.ok(lastTimeout !== undefined && lastTimeout > 0 && lastTimeout < firstTimeout);
    const firstEnd = (calls[0]?.at ?? 0) + firstTimeout;
    const lastEnd = (calls.at(-1)?.at ?? 0) + lastTimeout;
    assert.ok(Math.abs(lastEnd - firstEnd) < 150, `deadline drifted: ${firstEnd} vs ${lastEnd}`);
  } finally {
    await th.cleanup();
  }
});

test("script @options timeout_ms overrides default and merges with max_output_tokens", async (t) => {
  const calls = watchSandboxStarts(t);
  const storage = new MemoryStorage();
  const extension = createCodemodeExtension();
  const tool = (extension.tools ?? []).find((entry) => entry.name === "codemode");
  assert.ok(tool);
  assert.match(tool.description, /30s/);
  assert.match(tool.description, /timeout_ms/);

  const th = await createTestHarness({
    storage,
    extensions: [extension, parkingExtension()],
  });
  try {
    const conversation = await th.createConversation();
    const results = await runTurn(th, conversation, [
      toolMessage("codemode", {
        code: '// @options: {"max_output_tokens": 500, "timeout_ms": 5000}\nreturn "explicit timeout ok";',
      }),
      textMessage("done"),
    ]);
    const result = results.find((item) => item.toolName === "codemode");
    assert.ok(result);
    assert.equal(result.isError, false);
    assert.equal(calls.length, 1);
    assert.ok(calls[0]);
    assert.ok(
      calls[0].timeoutMs !== undefined && calls[0].timeoutMs > 4_000 && calls[0].timeoutMs <= 5_000,
      `expected remaining near 5000ms, got ${calls[0].timeoutMs}`,
    );
    assert.equal(calls[0].code, '\nreturn "explicit timeout ok";');

    calls.length = 0;
    const second = await runTurn(
      th,
      conversation,
      [
        toolMessage("codemode", {
          code: '// @options: {"max_output_tokens": 500}\nreturn await tools.park_briefly({ until: 0 });',
        }),
        textMessage("done"),
      ],
      "again",
      { append: true },
    );
    assert.equal(second.find((item) => item.toolName === "codemode")?.isError, false);
    assert.ok(calls[0] && calls[0].timeoutMs > 29_000 && calls[0].timeoutMs <= 30_000);
    assert.equal(calls[0].code, "\nreturn await tools.park_briefly({ until: 0 });");
  } finally {
    await th.cleanup();
  }
});

test("durable default deadline expires a script parked on a long sleep", async () => {
  const th = await createTestHarness({
    extensions: [createCodemodeExtension({ timeoutMs: 300 }), parkingExtension()],
  });
  try {
    const conversation = await th.createConversation();
    const startedAt = Date.now();
    const results = await runTurn(th, conversation, [
      toolMessage("codemode", {
        code: `await tools.park_briefly({ until: ${Date.now() + 60_000} }); return "late";`,
      }),
      textMessage("done"),
    ]);
    const elapsed = Date.now() - startedAt;
    const result = results.find((item) => item.toolName === "codemode");
    assert.ok(result);
    assert.equal(result.isError, true);
    assert.match(resultText(result), /Script timed out/);
    assert.ok(elapsed < 10_000, `expected deadline within 10s, took ${elapsed}ms`);
  } finally {
    await th.cleanup();
  }
});
