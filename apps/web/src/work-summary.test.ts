import assert from "node:assert/strict";
import { test } from "node:test";
import { TicketId, WorkerId } from "@eevee/protocol";
import type { ToolStep } from "./transcript.ts";
import { dispatchedWorkers } from "./work-summary.ts";

const tool = (partial: Partial<ToolStep> & Pick<ToolStep, "key" | "name">): ToolStep => ({
  args: {},
  output: "",
  status: "done",
  ...partial,
});

test("dispatchedWorkers reads real ticket and worker IDs from start details and titles from args", () => {
  const steps = [
    { key: "thought", thinking: "delegating" },
    tool({
      key: "c1",
      name: "worker",
      args: { action: "start", ticketId: "t-7", title: "分离原文与坐标", prompt: "do A" },
      details: { workerId: "w-11", ticketId: "t-7" },
    }),
    tool({ key: "c2", name: "bash", args: { command: "npm test" } }),
    tool({
      key: "c3",
      name: "worker",
      args: { action: "send", workerId: "w-1", message: "ping" },
      details: { workerId: "w-1", ticketId: "t-1" },
    }),
    tool({
      key: "c4",
      name: "worker",
      args: { action: "start", ticketId: "t-7", prompt: "untitled fallback" },
      details: { workerId: "w-12", ticketId: "t-7", extra: true },
    }),
  ];
  assert.deepEqual(dispatchedWorkers(steps), [
    {
      key: "c1",
      workerId: WorkerId.parse("w-11"),
      ticketId: TicketId.parse("t-7"),
      title: "分离原文与坐标",
    },
    { key: "c4", workerId: WorkerId.parse("w-12"), ticketId: TicketId.parse("t-7") },
  ]);
});

test("dispatchedWorkers never parses English output and skips failed, unfinished or malformed steps", () => {
  const steps = [
    tool({
      key: "no-details",
      name: "worker",
      args: { action: "start", ticketId: "t-3", title: "Legacy" },
      output: "Started Worker w-99 on t-3. Its reply arrives as a notice; don't poll.",
    }),
    tool({
      key: "failed",
      name: "worker",
      status: "failed",
      args: { action: "start", ticketId: "t-3", title: "Failed" },
      output: "Started Worker w-99 on t-3.",
      details: { workerId: "w-99", ticketId: "t-3" },
    }),
    tool({
      key: "running",
      name: "worker",
      status: "running",
      args: { action: "start", ticketId: "t-3", title: "Running" },
    }),
    tool({
      key: "bad-details",
      name: "worker",
      args: { action: "start", ticketId: "t-3", title: "Bad" },
      output: "Started Worker w-99 on t-3.",
      details: { workerId: "worker-99", ticketId: "ticket-3" },
    }),
    tool({
      key: "mismatch",
      name: "worker",
      args: { action: "start", ticketId: "t-3", title: "Actual" },
      details: { workerId: "w-5", ticketId: "t-8" },
    }),
  ];
  assert.deepEqual(dispatchedWorkers(steps), [
    {
      key: "mismatch",
      workerId: WorkerId.parse("w-5"),
      ticketId: TicketId.parse("t-8"),
      title: "Actual",
    },
  ]);
});

test("dispatchedWorkers deduplicates repeated worker IDs", () => {
  const steps = [
    tool({
      key: "a",
      name: "worker",
      args: { action: "start", ticketId: "t-1", title: "First" },
      details: { workerId: "w-2", ticketId: "t-1" },
    }),
    tool({
      key: "b",
      name: "worker",
      args: { action: "start", ticketId: "t-1", title: "Duplicate" },
      details: { workerId: "w-2", ticketId: "t-1" },
    }),
  ];
  assert.deepEqual(dispatchedWorkers(steps), [
    {
      key: "a",
      workerId: WorkerId.parse("w-2"),
      ticketId: TicketId.parse("t-1"),
      title: "First",
    },
  ]);
});
