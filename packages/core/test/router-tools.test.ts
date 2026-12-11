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

async function waitFor(check: () => Promise<boolean>, description: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (await check()) return;
    assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("Router note and ticket tools validate parameters and execute end-to-end", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-router-tools-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);

  let step = 0;
  let createdTicketId = "";
  let noteId = "";

  const responder: FauxResponseFactory = (context) => {
    const last = lastNonSystem(context);
    if (last?.role === "user" && messageText(last).includes("worker-job")) {
      return fauxAssistantMessage("worker-complete");
    }
    if (last?.role === "user" && messageText(last).includes("ping")) {
      return fauxAssistantMessage("pong");
    }
    for (const message of context.messages) {
      if (message.role !== "toolResult" || message.isError) continue;
      const text = messageText(message);
      if (message.toolName === "ticket") {
        createdTicketId = /^Created draft (tk-\w+) \|/.exec(text)?.[1] ?? createdTicketId;
      }
      if (message.toolName === "note") {
        noteId = /^Added (n-\w+)/.exec(text)?.[1] ?? noteId;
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
            fauxToolCall("note", { action: "edit", text: "- [ ] Plan v1" }),
            fauxToolCall("ticket", { action: "update" }),
            fauxToolCall("ticket", {
              action: "update",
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
            fauxToolCall("note", { action: "edit", nodeId: noteId, text: "Plan v2", todo: "done" }),
            fauxToolCall("ticket", { action: "update", ticketId: createdTicketId, profile: "" }),
            fauxToolCall("ticket", { action: "send", ticketId: createdTicketId }),
          ],
          { stopReason: "toolUse" },
        );
      case 2:
        return fauxAssistantMessage(
          [
            fauxToolCall("ticket", {
              action: "send",
              ticketId: createdTicketId,
              message: "worker-job",
            }),
          ],
          { stopReason: "toolUse" },
        );
      case 3:
        return fauxAssistantMessage(
          [
            fauxToolCall("note", { action: "search", query: "plan" }),
            fauxToolCall("note", { action: "search", todo: "none" }),
            fauxToolCall("ticket", { action: "list" }),
            fauxToolCall("ticket", { action: "read", ticketId: "bad-id" }),
            fauxToolCall("ticket", { action: "read", ticketId: createdTicketId }),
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
    await project.router.send("exercise router tools");
    await waitFor(
      async () => (await project.tickets.list()).some((ticket) => ticket.status === "review"),
      "Ticket report",
    );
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

    const today = await project.today.get();
    assert.equal(today.nodes.length, 1);
    assert.equal(today.nodes[0]?.id, noteId);
    assert.equal(today.nodes[0]?.text, "Plan v2");
    assert.equal(today.nodes[0]?.todo, "done");

    const tickets = await project.tickets.list();
    assert.equal(tickets.length, 1);
    assert.equal(tickets[0]?.id, createdTicketId);
    assert.equal(tickets[0]?.title, "Audit");
    assert.equal(tickets[0]?.profile, undefined);
    assert.equal(tickets[0]?.status, "review");
    assert.equal(tickets[0]?.report?.text, "worker-complete");

    assert.ok(
      toolResults.some(
        (entry) => entry.name === "note" && !entry.isError && entry.text.startsWith("Notes for "),
      ),
    );
    assert.ok(
      toolResults.some(
        (entry) =>
          entry.name === "ticket" &&
          entry.isError &&
          entry.text.includes("title is required to create a Ticket."),
      ),
    );
    assert.ok(
      toolResults.some(
        (entry) =>
          entry.name === "ticket" &&
          entry.isError &&
          entry.text.includes("message is required when action='send'."),
      ),
    );
    assert.ok(
      toolResults.some(
        (entry) =>
          entry.name === "note" &&
          entry.isError &&
          entry.text.includes("todo can be 'todo' or 'done' when searching."),
      ),
    );
    assert.ok(
      toolResults.some(
        (entry) =>
          entry.name === "note" && !entry.isError && entry.text.includes(`[x] Plan v2 {${noteId}}`),
      ),
    );
    assert.ok(
      toolResults.some(
        (entry) =>
          entry.name === "ticket" &&
          !entry.isError &&
          entry.text.startsWith(`- ${createdTicketId} | [`) &&
          entry.text.includes("] Audit") &&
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
    assert.ok(
      toolResults.some(
        (entry) =>
          entry.name === "ticket" && !entry.isError && entry.text.includes("Private ticket body"),
      ),
    );

    await project.tickets.send(createdTicketId, "ping");
    await waitFor(
      async () => (await project.tickets.get(createdTicketId)).report?.text === "pong",
      "resumed Ticket report",
    );
    const stopped = await project.tickets.update(createdTicketId, { status: "stopped" });
    assert.equal(stopped.status, "stopped");
  } finally {
    await project.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
