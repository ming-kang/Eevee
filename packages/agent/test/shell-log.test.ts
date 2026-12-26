import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createWriteStream, type WriteStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ShellToolDetails } from "@eevee/protocol";
import { TaskLogWriter } from "../src/extensions/tasks/shell-run.ts";
import { runTurn, textMessage, toolMessage, withTempDir } from "./harness.ts";
import { boardTask, taskHarness, waitForRecord } from "./task-fixture.ts";

function stall(stage: "open" | "drain" | "finish") {
  const stream = Object.assign(new EventEmitter(), {
    destroyed: false,
    writes: 0,
    write() {
      this.writes++;
      return stage !== "drain";
    },
    end() {
      if (stage !== "finish") queueMicrotask(() => stream.emit("finish"));
    },
    destroy() {
      this.destroyed = true;
      stream.emit("close");
    },
  });
  const createLogStream = () => {
    if (stage !== "open") queueMicrotask(() => stream.emit("open"));
    return stream as unknown as WriteStream;
  };
  return { stream, createLogStream };
}

test("a stalled finish cannot report complete output", { timeout: 5000 }, async () => {
  await withTempDir(async (dir) => {
    const { stream, createLogStream } = stall("finish");
    const log = new TaskLogWriter(join(dir, "delayed.log"), 1024, createLogStream);
    await log.open();
    log.write("hello delayed\n", { maxBytes: 50, maxLines: 100 });
    const start = Date.now();
    const status = await log.close();
    assert.ok(Date.now() - start < 1500);
    assert.ok(status.logError);
    assert.equal(stream.destroyed, true);
    stream.emit("finish");
    assert.deepEqual(log.status(), status);
  });
});

test("a slow log that keeps making progress is written completely", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "slow.log");
    const log = new TaskLogWriter(path, 1024 * 1024, (file, options) => {
      const stream = createWriteStream(file, { ...options, highWaterMark: 1 });
      const write = stream._write.bind(stream);
      stream._write = (chunk, encoding, done) => {
        setTimeout(() => write(chunk, encoding, done), 150);
      };
      return stream;
    });
    await log.open();
    const lines = Array.from({ length: 6 }, (_, i) => `line ${i}\n`);
    for (const line of lines) log.write(line, { maxBytes: 50, maxLines: 100 });
    assert.deepEqual(await log.close(), { logTruncated: false });
    assert.equal(await readFile(path, "utf8"), lines.join(""));
  });
});

test("a truncated reply says when its full output could not be saved", async () => {
  await withTempDir(async (dir) => {
    const { createLogStream } = stall("drain");
    const { th } = await taskHarness(dir, { createLogStream });
    try {
      const conv = await th.createConversation();
      const [result] = await runTurn(th, conv, [
        toolMessage("bash", { command: `node -e "console.log('x\\n'.repeat(3000))"` }),
        textMessage("done"),
      ]);
      const text = JSON.stringify(result);
      assert.match(text, /Full output was not saved: Log write timed out/);
    } finally {
      await th.cleanup();
    }
  });
});

for (const stage of ["open", "drain"] as const) {
  test(`stalled log ${stage} cannot block completion or write late`, async () => {
    await withTempDir(async (dir) => {
      const { stream, createLogStream } = stall(stage);
      const { th } = await taskHarness(dir, { createLogStream });
      try {
        const conv = await th.createConversation();
        await runTurn(th, conv, [
          toolMessage("bash", { command: "echo log-stall-data", async: true }),
          textMessage("started"),
        ]);
        const { id } = await boardTask(th, conv.id, 0);
        const record = await waitForRecord(th, conv.id, id, "completed", 3000);
        assert.ok(record.logError);
        if (stage === "open") assert.equal(record.logPath, undefined);
        assert.equal(stream.destroyed, true);
        const writes = stream.writes;
        assert.equal(writes > 0, stage === "drain");
        stream.emit(stage);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(stream.writes, writes);
        await conv.waitForIdle(BACKGROUND_CONTEXT);
      } finally {
        await th.cleanup();
      }
    });
  });
}

test("stalled log open bounds handoff detach instead of hanging forever", async () => {
  await withTempDir(async (dir) => {
    const { createLogStream } = stall("open");
    const { th } = await taskHarness(dir, {
      backgroundAfterMs: 25,
      createLogStream,
    });
    try {
      const conv = await th.createConversation();
      const started = Date.now();
      const results = await runTurn(th, conv, [
        toolMessage("bash", { command: "echo handoff-stall && sleep 60" }),
        textMessage("moved"),
      ]);
      assert.ok(Date.now() - started < 3_000);
      const bash = results.find((entry) => entry.toolName === "bash");
      assert.ok(bash);
      assert.equal((bash.details as ShellToolDetails | undefined)?.backgrounded, true);
    } finally {
      await th.cleanup();
    }
  });
});
