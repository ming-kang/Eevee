import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { TicketId, WorkerId } from "@eevee/protocol";
import type { RouterTicketDeps } from "../src/extensions/router.ts";
import { createRouterWorkerTool } from "../src/extensions/router-worker.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  waitFor,
} from "./project-fixture.ts";

test("worker start results keep dispatch IDs in transcript details alongside structuredOutput", async () => {
  const memos = new Map<string, unknown>();
  const send: RouterTicketDeps["send"] = async (ticketId) => ({
    ticket: {
      id: ticketId,
      content: "# Dispatch\n",
      workers: [],
      activeTasks: 0,
      failedTasks: 0,
      createdAt: 1,
      updatedAt: 1,
    },
    workerId: WorkerId.from(42),
  });
  const tool = createRouterWorkerTool({
    send,
    closeWorker: (() => Promise.reject(new Error("unused"))) as RouterTicketDeps["closeWorker"],
  });
  const api = {
    taskId: 77,
    memo: (name: string, candidateOrContext: unknown, maybeContext?: unknown) => {
      if (maybeContext === undefined) return Promise.resolve(memos.get(name));
      if (!memos.has(name)) memos.set(name, candidateOrContext);
      return Promise.resolve(memos.get(name));
    },
  } as unknown as ToolExecutionApi;
  const args = {
    action: "start" as const,
    profile: "Balanced",
    ticketId: TicketId.from(1),
    title: "Memo worker",
    prompt: "Only once",
  };

  const first = await tool.execute(args, api, context);
  const replay = await tool.execute(args, api, context);
  const expectedIds = { workerId: WorkerId.from(42), ticketId: TicketId.from(1) };
  assert.deepEqual(first.details, expectedIds);
  assert.deepEqual(first.structuredOutput, expectedIds);
  assert.deepEqual(replay.details, expectedIds);
  assert.deepEqual(replay.structuredOutput, expectedIds);

  const fixture = await openTestProject({
    prefix: "eevee-core-worker-dispatch-",
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user" && messageText(last).startsWith("Dispatch now")) {
        return fauxAssistantMessage(
          [
            fauxToolCall("worker", {
              action: "start",
              profile: "Balanced",
              ticketId: "t-1",
              title: "UI summary",
              prompt: "Build the summary",
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "user" && messageText(last).startsWith("[Worker ")) {
        return fauxAssistantMessage([fauxToolCall("end_turn", {})], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("worker-done");
    }, 30),
  });
  try {
    const ticket = await routerCreateTicket(fixture.project, { content: "# Dispatch\n" });
    assert.equal(ticket.id, TicketId.from(1));
    await fixture.project.router.send("Dispatch now");
    await waitFor(() => isProjectQuiet(fixture.project), "dispatch settled");
    const stored = (
      await fixture.project.root.entries({ order: "ascending" }, 1000, undefined, context)
    ).items
      .flatMap((entry) => entry.model ?? [])
      .find(
        (message): message is ToolResultMessage =>
          message.role === "toolResult" && message.toolName === "worker",
      );
    assert.ok(stored);
    assert.equal(stored.isError, false);
    const details = stored.details as { workerId?: unknown; ticketId?: unknown } | undefined;
    assert.ok(details && WorkerId.is(details.workerId));
    assert.equal(details.ticketId, ticket.id);
  } finally {
    await fixture.close();
  }
});
