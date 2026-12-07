import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordCrash, takeCrashNotices } from "../src/crashes.ts";
import { createProgram } from "../src/index.ts";

test("only exposes the local launcher commands and defaults to start", () => {
  const program = createProgram();
  assert.deepEqual(
    program.commands.map((command) => command.name()),
    ["start", "stop", "status", "update"],
  );
  const start = program.commands[0];
  assert.ok(start?.options.some((option) => option.long === "--foreground"));
});

test("crash history expires after seven days, keeps five entries, and reports them once", async () => {
  const root = await mkdtemp(join(tmpdir(), "eevee-crashes-"));
  try {
    const start = 10 * 24 * 60 * 60 * 1000;
    for (let offset = 0; offset < 6; offset++) {
      recordCrash(root, offset === 5 ? "unhandledRejection" : "uncaughtException", start + offset);
    }
    const crashes = takeCrashNotices(root, start + 6);
    assert.deepEqual(
      crashes.map(({ at }) => at - start),
      [1, 2, 3, 4, 5],
    );
    assert.equal(crashes.at(-1)?.kind, "unhandledRejection");
    assert.deepEqual(takeCrashNotices(root, start + 6), []);
    recordCrash(root, "uncaughtException", start + 7);
    assert.deepEqual(takeCrashNotices(root, start + 7 + 7 * 24 * 60 * 60 * 1000), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("status surfaces recorded daemon crashes once", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eevee-crash-status-"));
  const warning = t.mock.method(console, "warn", () => {});
  t.mock.method(console, "log", () => {});
  try {
    recordCrash(root, "unhandledRejection");
    const env = { EEVEE_HOME: root };
    await createProgram(env).parseAsync(["status"], { from: "user" });
    await createProgram(env).parseAsync(["status"], { from: "user" });
    assert.equal(warning.mock.callCount(), 1);
    assert.match(String(warning.mock.calls[0]?.arguments[0]), /daemon crashed.*unhandledRejection/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
