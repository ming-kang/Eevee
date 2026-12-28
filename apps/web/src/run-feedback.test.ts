import assert from "node:assert/strict";
import { test } from "node:test";
import type { LiveState, ToolSlot } from "@eevee/protocol";
import { livePhaseLabel } from "./run-feedback.ts";

function active(...names: string[]): LiveState {
  const tools = names.map((name, index) => ({
    name,
    callId: String(index),
    status: "running" as const,
  }));
  return { tools: tools as ToolSlot[] };
}

test("the header names only confirmed activity, never guessed tool arguments", () => {
  assert.equal(livePhaseLabel(active("edit")), "Editing file");
  assert.equal(livePhaseLabel(active("bash")), "Running shell command");
  assert.equal(livePhaseLabel(active("read")), "Running tools");
  assert.equal(livePhaseLabel(active("edit", "bash")), "Running tools");
  assert.equal(livePhaseLabel(active("mcp__custom__edit")), "Running tools");
  const queued = active("edit");
  const tool = queued.tools?.[0];
  assert.ok(tool);
  tool.status = "pending";
  assert.equal(livePhaseLabel(queued), "Running tools");
});
