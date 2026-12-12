import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolStep, WorkedStep } from "./transcript.ts";
import { failedSteps, stepHeading, summarizeWork } from "./work-summary.ts";

const step = (
  key: string,
  name: string,
  args: Record<string, unknown> = {},
  status: ToolStep["status"] = "done",
): ToolStep => ({ key, name, args, status, output: "" });

test("summarizes a group by activity in order of first appearance, counting distinct files", () => {
  const steps: WorkedStep[] = [
    step("a", "bash", { command: "ls -la" }),
    { kind: "thought", key: "t", text: "Next, the sources." },
    step("b", "read", { path: "README.md" }),
    step("c", "read", { path: "src/config.js" }),
    step("d", "read", { path: "README.md", offset: 40 }),
    step("e", "bash", { command: "git log --oneline -5" }),
    step("f", "grep", { pattern: "TODO" }),
  ];
  assert.equal(summarizeWork(steps), "Ran 2 commands, read 2 files, searched files");
});

test("names singular counts and folds overflow into a remainder", () => {
  assert.equal(summarizeWork([step("a", "edit", { path: "src/env.js" })]), "Edited 1 file");
  assert.equal(
    summarizeWork([
      step("a", "read", { path: "a.ts" }),
      step("b", "edit", { path: "a.ts" }),
      step("c", "bash", { command: "npm test" }),
      step("d", "memory", { action: "search", query: "env" }),
      step("e", "mcp__docs__lookup", { query: "merge" }),
    ]),
    "Read 1 file, edited 1 file, ran 1 command +2",
  );
});

test("tells creating tickets apart from updating and messaging existing ones", () => {
  assert.equal(
    summarizeWork([
      step("a", "ticket", { action: "update", title: "Merge env" }),
      step("b", "ticket", { action: "update", title: "Add tests" }),
      step("c", "ticket", { action: "update", ticketId: "tk-1", status: "done" }),
      step("d", "ticket", { action: "send", ticketId: "tk-2", message: "Go" }),
    ]),
    "Created 2 tickets, updated 1 ticket, messaged 1 ticket",
  );
  assert.equal(
    summarizeWork([
      step("a", "ticket", { action: "update", progress: "Half done", check: ["t1"] }),
      step("b", "edit", { path: "src/env.js" }),
      step("c", "ticket", { action: "update", check: ["t2"], outcome: "done" }),
    ]),
    "Updated 1 ticket, edited 1 file",
  );
});

test("counts failed tool steps but not thoughts", () => {
  assert.equal(
    failedSteps([
      step("a", "bash", {}, "failed"),
      step("b", "read", {}, "done"),
      { kind: "thought", key: "t", text: "Retry" },
    ]),
    1,
  );
});

test("step headings keep the operand in the verb and add only what it leaves out", () => {
  assert.deepEqual(stepHeading(step("a", "read", { path: "README.md" })), {
    label: "Read README.md",
    detail: "",
    mono: false,
  });
  assert.deepEqual(
    stepHeading(step("a", "read", { path: "src/deep/config.js", offset: 10, limit: 5 })),
    {
      label: "Read config.js",
      detail: "src/deep · lines 10–14",
      mono: false,
    },
  );
  assert.deepEqual(stepHeading(step("a", "edit", { path: "src\\env.js" }, "running")), {
    label: "Editing env.js",
    detail: "src",
    mono: false,
  });
  assert.deepEqual(stepHeading(step("a", "bash", { command: "git log --oneline -5" })), {
    label: "Ran",
    detail: "git log --oneline -5",
    mono: true,
  });
  assert.deepEqual(stepHeading(step("a", "custom_tool", { anything: 1 })), {
    label: "custom_tool",
    detail: "",
    mono: false,
  });
});
