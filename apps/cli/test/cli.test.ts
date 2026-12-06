import assert from "node:assert/strict";
import { test } from "node:test";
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
