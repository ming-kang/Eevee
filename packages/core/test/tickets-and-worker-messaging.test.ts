import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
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
  type SystemMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { type Conversation, type ConversationId, SystemEntry } from "@earendil-works/pi-durable";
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

async function waitFor(
  check: () => Promise<boolean> | boolean,
  description: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function systemText(conversation: Conversation): Promise<string> {
  const page = await conversation.entries(
    { order: "ascending" },
    200,
    undefined,
    BACKGROUND_CONTEXT,
  );
  const entry = page.items.find((item) => SystemEntry.is(item));
  const msg = entry?.model?.[0] as SystemMessage | undefined;
  return msg?.sections?.project ?? "";
}

test("Ticket board CRUD, auto-bind on dispatch, Worker workspace injection, ticket_progress, and worker.message", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-tickets-"));
  const primary = join(dir, "primary");
  const secondary = join(dir, "secondary");
  await mkdir(primary, { recursive: true });
  await mkdir(secondary, { recursive: true });

  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const storage = new MemoryStorage();

  const responder: FauxResponseFactory = (context) => {
    const latest = lastNonSystem(context);
    const text = latest ? messageText(latest) : "";
    if (latest?.role === "user" && text.includes("Verify baseline.csv")) {
      return fauxAssistantMessage(
        [fauxToolCall("ticket_progress", { progress: "Checked primary and secondary folders." })],
        { stopReason: "toolUse" },
      );
    }
    if (latest?.role === "toolResult" && latest.toolName === "ticket_progress") {
      return fauxAssistantMessage("Initial ticket work done.");
    }
    if (latest?.role === "user" && text.includes("Check one more thing")) {
      return fauxAssistantMessage("Follow-up check complete.");
    }
    return fauxAssistantMessage("Router acknowledged.");
  };
  faux.setResponses([responder, responder, responder, responder, responder, responder]);

  const config = createProjectConfigCell({
    title: "Thesis",
    workspaces: [primary, secondary],
    modelSlots: {
      router: { provider: faux.provider.id, modelId: MODEL_ID },
      worker: { provider: faux.provider.id, modelId: MODEL_ID },
    },
  });

  const project = await openProject(storage, {
    projectId: "thesis",
    config,
    models: () => models,
  });

  try {
    const manual = await project.tickets.create({
      title: "Draft outline",
      body: "Collect citations from both directories",
    });
    assert.equal(manual.status, "open");
    assert.equal((await project.tickets.list()).length, 1);

    const updated = await project.tickets.update(manual.id, { status: "done" });
    assert.equal(updated.status, "done");

    const worker = await project.workers.dispatch({
      description: "Verify chapter 3 data",
      prompt: "Verify baseline.csv against table 3.2",
    });
    assert.ok(worker.ticketId, "dispatch without ticketId should auto-create a Ticket");
    const linkedTicketId = worker.ticketId;

    await waitFor(
      async () => (await project.workers.get(worker.id)).status === "finished",
      "initial worker finish",
    );

    const finishedTicket = await project.tickets.get(linkedTicketId);
    assert.equal(finishedTicket.workerId, worker.id);
    assert.equal(finishedTicket.progress, "Checked primary and secondary folders.");

    const workerConv = await project.harness.conversation(
      worker.conversationId as ConversationId,
      BACKGROUND_CONTEXT,
    );
    assert.ok(workerConv);
    const projectSection = await systemText(workerConv);
    assert.ok(projectSection.includes(primary));
    assert.ok(projectSection.includes(secondary));

    const woken = await project.workers.message(worker.id, "Check one more thing");
    assert.equal(woken.status, "running");

    await waitFor(
      async () => (await project.workers.get(worker.id)).report === "Follow-up check complete.",
      "follow-up worker report",
    );

    const deletedId = await project.tickets.delete(manual.id);
    assert.equal(deletedId, manual.id);
    assert.equal((await project.tickets.list()).length, 1);
  } finally {
    await project.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Ticket draft profiles persist, clear, and default Worker dispatch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-ticket-profiles-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }, { id: "faux-2" }] });
  faux.setResponses([fauxAssistantMessage("Done"), fauxAssistantMessage("Done")]);
  const models = createModels();
  models.setProvider(faux.provider);
  const project = await openProject(new MemoryStorage(), {
    projectId: "profiles",
    config: createProjectConfigCell({
      workspaces: [dir],
      modelProfiles: {
        profiles: [
          {
            id: "quick",
            description: "Fast",
            model: { provider: faux.provider.id, modelId: MODEL_ID },
          },
          {
            id: "precise",
            description: "Careful",
            model: { provider: faux.provider.id, modelId: "faux-2" },
          },
        ],
      },
    }),
    models: () => models,
  });
  try {
    const draft = await project.tickets.create({ title: "Draft", profile: "quick" });
    assert.equal(draft.profile, "quick");
    assert.equal((await project.tickets.list())[0]?.profile, "quick");
    assert.equal(
      (await project.tickets.update(draft.id, { profile: " precise " })).profile,
      "precise",
    );

    const inherited = await project.workers.dispatch({ ticketId: draft.id, prompt: "Start" });
    assert.equal(inherited.profile, "precise");
    assert.equal(inherited.model?.modelId, "faux-2");
    assert.equal((await project.tickets.get(draft.id)).profile, "precise");

    const other = await project.tickets.create({ title: "Other", profile: "precise" });
    const overridden = await project.workers.dispatch({
      ticketId: other.id,
      prompt: "Start",
      profile: "quick",
    });
    assert.equal(overridden.profile, "quick");
    assert.equal(overridden.model?.modelId, MODEL_ID);

    const clear = await project.tickets.create({ title: "Clear", profile: "quick" });
    assert.equal((await project.tickets.update(clear.id, { profile: null })).profile, undefined);
    await project.tickets.update(clear.id, { profile: "quick" });
    await project.tickets.update(clear.id, { profile: "" });
    assert.equal((await project.tickets.get(clear.id)).profile, undefined);
  } finally {
    await project.close();
    await rm(dir, { recursive: true, force: true });
  }
});
