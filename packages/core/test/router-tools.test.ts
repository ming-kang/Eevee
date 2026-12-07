import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  contentText,
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { ProjectIndexDoc, WorkerDoc } from "../src/docs.ts";
import { openProject } from "../src/index.ts";
import { createProjectConfigCell } from "./project-config-fixture.ts";

const MODEL_ID = "faux-1";

function lastNonSystem(context: TranscriptContext): Message | undefined {
  return context.messages.findLast((message) => message.role !== "system");
}

function messageText(message: Message): string {
  if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") {
    return contentText(message.content);
  }
  return "";
}

test("Router note, ticket, and split worker tools validate parameters and execute end-to-end", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-router-tools-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);

  let step = 0;
  let createdTicketId = "";
  let dispatchedWorkerId = "";
  const historicalWorkerId = "worker-9000";
  const historicalReport = `${"Old report heading ".repeat(100)}END OF REPORT`;

  const responder: FauxResponseFactory = (context) => {
    const last = lastNonSystem(context);
    if (last?.role === "user" && messageText(last).includes("worker-job")) {
      return fauxAssistantMessage("worker-complete");
    }
    for (const message of context.messages) {
      if (message.role !== "toolResult" || message.isError) continue;
      const text = messageText(message);
      if (message.toolName === "ticket") {
        createdTicketId = /^Created (tk-\w+) \|/.exec(text)?.[1] ?? createdTicketId;
      }
      if (message.toolName === "dispatch_worker") {
        dispatchedWorkerId = /^Dispatched (worker-\d+) /.exec(text)?.[1] ?? dispatchedWorkerId;
      }
    }
    if (last?.role === "user" && messageText(last).includes("worker-complete")) {
      return fauxAssistantMessage("router-saw-report");
    }

    switch (step++) {
      case 0:
        return fauxAssistantMessage(
          [
            fauxToolCall("note", { action: "read" }),
            fauxToolCall("note", { action: "create", title: "Plan", content: "v1" }),
            fauxToolCall("ticket", { action: "create" }),
            fauxToolCall("ticket", {
              action: "create",
              title: "Audit",
              profile: "Quick",
              body: "Private ticket body",
            }),
          ],
          { stopReason: "toolUse" },
        );
      case 1:
        return fauxAssistantMessage(
          [
            fauxToolCall("note", { action: "update", reference: "Plan", content: "v2" }),
            fauxToolCall("ticket", { action: "update", ticketId: createdTicketId, profile: null }),
          ],
          { stopReason: "toolUse" },
        );
      case 2:
        return fauxAssistantMessage(
          [fauxToolCall("dispatch_worker", { ticketId: createdTicketId, prompt: "worker-job" })],
          { stopReason: "toolUse" },
        );
      case 3:
        return fauxAssistantMessage(
          [
            fauxToolCall("note", { action: "list" }),
            fauxToolCall("ticket", { action: "list" }),
            fauxToolCall("ticket", { action: "read", ticketId: "bad-id" }),
            fauxToolCall("list_workers", {}),
            fauxToolCall("list_workers", { workerId: historicalWorkerId }),
            fauxToolCall("list_workers", { workerId: "bad-id" }),
            fauxToolCall("message_worker", { workerId: dispatchedWorkerId, content: "ping" }),
            fauxToolCall("stop_worker", { workerId: dispatchedWorkerId }),
          ],
          { stopReason: "toolUse" },
        );
      default:
        return fauxAssistantMessage("all-done");
    }
  };
  faux.setResponses(Array.from({ length: 20 }, () => responder));

  const project = await openProject(new MemoryStorage(), {
    projectId: "router-tools",
    config: createProjectConfigCell({
      title: "Tools",
      workspaces: [dir],
      modelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    }),
    models: () => models,
    contextDirs: { globalDir: join(dir, "no-global"), userHomeDir: null },
  });

  try {
    await project.harness.commit(async (tx) => {
      (await tx.doc(ProjectIndexDoc)).workerIds.push(historicalWorkerId);
      (await tx.doc(WorkerDoc, historicalWorkerId, null)).worker = {
        id: historicalWorkerId,
        conversationId: 9000,
        status: "finished",
        description: "Historical Worker",
        cwd: dir,
        report: historicalReport,
        createdAt: 1,
        updatedAt: 1,
      };
    }, BACKGROUND_CONTEXT);
    await project.router.send("exercise router tools");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);

    const page = await project.root.entries(
      { order: "ascending" },
      200,
      undefined,
      BACKGROUND_CONTEXT,
    );
    const toolResults = page.items.flatMap((entry) =>
      (entry.model ?? [])
        .filter((message) => message.role === "toolResult")
        .map((message) => ({
          name: message.toolName,
          isError: message.isError,
          text: messageText(message),
        })),
    );

    const notes = await project.notes.list();
    assert.equal(notes.length, 1);
    assert.equal(notes[0]?.title, "Plan");
    assert.equal(notes[0]?.content, "v2");

    const tickets = await project.tickets.list();
    assert.equal(tickets.length, 1);
    assert.equal(tickets[0]?.title, "Audit");
    assert.equal(tickets[0]?.profile, undefined);

    assert.ok(
      toolResults.some(
        (entry) =>
          entry.name === "note" &&
          entry.isError &&
          entry.text.includes("reference is required when action='read'"),
      ),
    );
    assert.ok(
      toolResults.some(
        (entry) =>
          entry.name === "ticket" &&
          entry.isError &&
          entry.text.includes("title is required when action='create'"),
      ),
    );
    assert.ok(toolResults.some((entry) => entry.name === "dispatch_worker" && !entry.isError));
    assert.ok(toolResults.some((entry) => entry.name === "list_workers" && !entry.isError));
    const workerOutputs = toolResults.filter(
      (entry) => entry.name === "list_workers" && !entry.isError,
    );
    const preview = workerOutputs
      .flatMap((entry) => entry.text.split("\n"))
      .find((line) =>
        line.startsWith(
          `- ${historicalWorkerId} | [finished] Historical Worker | ticket=none | profile=default | `,
        ),
      );
    assert.ok(preview?.endsWith("…"));
    assert.equal(preview?.split(" | ").at(-1)?.length, 120);
    assert.ok(workerOutputs.some((entry) => entry.text.includes(historicalReport)));
    assert.ok(
      toolResults.some(
        (entry) =>
          entry.name === "list_workers" &&
          entry.isError &&
          entry.text.includes(`Recent workers: ${dispatchedWorkerId}`),
      ),
    );
    assert.ok(
      toolResults.some(
        (entry) =>
          entry.name === "note" &&
          entry.text.startsWith(`- ${notes[0]?.id} | Plan | updated `) &&
          !entry.text.includes("v2"),
      ),
    );
    assert.ok(
      toolResults.some(
        (entry) =>
          entry.name === "ticket" &&
          entry.text.startsWith(`- ${createdTicketId} | [open] Audit | worker=`) &&
          !entry.text.includes("Private ticket body"),
      ),
    );
    assert.ok(
      toolResults.some(
        (entry) =>
          entry.name === "ticket" &&
          entry.isError &&
          entry.text.includes(`Recent tickets: ${createdTicketId}`),
      ),
    );
    assert.ok(toolResults.some((entry) => entry.name === "message_worker"));
    assert.ok(toolResults.some((entry) => entry.name === "stop_worker"));
  } finally {
    await project.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
