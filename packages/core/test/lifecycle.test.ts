import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  contentText,
  createModels,
  type FauxProviderHandle,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  AgentDoc,
  type Conversation,
  type EntryRecord,
  type HarnessSettings,
  LiveDoc,
  type Storage,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { listConversationTasks, type ModelChoice } from "@eevee/agent";
import { NOTICE_ENTRY_KIND, openProject, ProjectError, type ProjectHandle } from "../src/index.ts";

type Fixture = {
  readonly dir: string;
  readonly faux: FauxProviderHandle;
  readonly storage: Storage;
  readonly project: ProjectHandle;
};

const MODEL_ID = "faux-1";
const ALT_MODEL_ID = "faux-2";

async function openFixture(
  options: {
    readonly maxActiveWorkers?: number;
    readonly settings?: HarnessSettings;
    readonly storage?: Storage;
    readonly resolveModelProfile?: (
      profileId: string,
    ) => ModelChoice | undefined | Promise<ModelChoice | undefined>;
  } = {},
): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-3b-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }, { id: ALT_MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const storage = options.storage ?? new MemoryStorage();
  const project = await openProject(storage, {
    cwd: dir,
    models,
    modelSlots: {
      router: { provider: faux.provider.id, modelId: MODEL_ID },
      worker: { provider: faux.provider.id, modelId: MODEL_ID },
    },
    ...(options.resolveModelProfile === undefined
      ? {}
      : { resolveModelProfile: options.resolveModelProfile }),
    baseExtensionOptions: { globalDir: join(dir, "no-global-context") },
    settings: options.settings,
    maxActiveWorkers: options.maxActiveWorkers,
  });
  return { dir, faux, storage, project };
}

async function closeFixture(fixture: Fixture): Promise<void> {
  await fixture.project.close().catch(() => undefined);
  await rm(fixture.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function responses(brain: FauxResponseFactory, count = 40): FauxResponseFactory[] {
  return Array.from({ length: count }, () => brain);
}

function messageText(message: Message): string {
  if (message.role === "user") return contentText(message.content);
  if (message.role === "assistant") return contentText(message.content);
  if (message.role === "toolResult") return contentText(message.content);
  return "";
}

function entryText(entry: EntryRecord): string {
  const message = entry.model?.[0];
  return message === undefined ? "" : messageText(message);
}

async function entries(conversation: Conversation): Promise<EntryRecord[]> {
  const page = await conversation.entries(
    { order: "ascending" },
    500,
    undefined,
    BACKGROUND_CONTEXT,
  );
  return [...page.items];
}

async function noticeEntries(conversation: Conversation): Promise<EntryRecord[]> {
  return (await entries(conversation)).filter((entry) => entry.kind === NOTICE_ENTRY_KIND);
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

function lastMessage(context: TranscriptContext): Message | undefined {
  return context.messages.findLast((message) => message.role !== "system");
}

test("extended bidirectional scenario: draft ticket, worker spawn, natural handoff, worker send, worker ticket(read/todos), and ticket close", async () => {
  const fixture = await openFixture();
  try {
    let draftTicketId = "";
    let analystWorkerId = "";
    let secondTicketId = "";

    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      const serialized = JSON.stringify(context.messages);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("start-paper-project")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("ticket", {
                action: "create",
                title: "Draft section 1",
                body: "Initial spec for section 1.",
                todos: [{ content: "Determine wavelength", status: "pending" }],
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("worker-task-1: need wavelength")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("ticket", {
                action: "todos",
                todos: [
                  { content: "Determine wavelength", status: "in_progress" },
                  { content: "Write sec1.txt", status: "pending" },
                ],
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("Need target wavelength in nm.")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("ticket", {
                action: "update",
                ticketId: draftTicketId,
                body: "Updated spec: use 1550nm.",
              }),
              fauxToolCall("worker", {
                action: "send",
                target: analystWorkerId,
                message: "wavelength-answer: 1550nm",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("wavelength-answer: 1550nm")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("ticket", { action: "read" }),
              fauxToolCall("ticket", {
                action: "todos",
                todos: [
                  { content: "Determine wavelength", status: "completed" },
                  { content: "Write sec1.txt", status: "completed" },
                ],
              }),
              fauxToolCall("write", { path: "sec1.txt", content: "1550nm" }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("section 1 complete")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("ticket", {
                action: "close",
                ticketId: draftTicketId,
                status: "done",
                note: "verified",
              }),
              fauxToolCall("worker", {
                action: "spawn",
                name: "author2",
                title: "Draft section 2",
                prompt: "worker-task-2: write sec2",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("worker-task-2: write sec2")) {
          return fauxAssistantMessage(
            [fauxToolCall("write", { path: "sec2.txt", content: "section 2" })],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("section 2 complete")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("ticket", {
                action: "close",
                ticketId: secondTicketId,
                status: "done",
                note: "all done",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
      }
      if (last?.role === "toolResult") {
        const resultText = contentText(last.content);
        if (last.toolName === "ticket" && draftTicketId === "") {
          const match = /ticket-[a-z0-9]{6}/.exec(resultText);
          draftTicketId = match?.[0] ?? "";
          return fauxAssistantMessage(
            [
              fauxToolCall("worker", {
                action: "spawn",
                ticketId: draftTicketId,
                name: "analyst",
                prompt: "worker-task-1: need wavelength parameter",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (last.toolName === "worker" && analystWorkerId === "") {
          const match = /worker-[a-z0-9]{6}/.exec(resultText);
          analystWorkerId = match?.[0] ?? "";
          return fauxAssistantMessage("spawned analyst");
        }
        if (last.toolName === "ticket" && resultText.includes("0/2 completed")) {
          return fauxAssistantMessage("Need target wavelength in nm.");
        }
        if (last.toolName === "worker" && resultText.includes("Delivered message")) {
          return fauxAssistantMessage("sent to analyst");
        }
        if (last.toolName === "write" && resultText.includes("sec2.txt")) {
          return fauxAssistantMessage("section 2 complete");
        }
        if (last.toolName === "write" && resultText.includes("sec1.txt")) {
          return fauxAssistantMessage("section 1 complete");
        }
        if (last.toolName === "worker" && secondTicketId === "" && resultText.includes("author2")) {
          const match = /ticket-[a-z0-9]{6}/.exec(resultText);
          secondTicketId = match?.[0] ?? "";
          return fauxAssistantMessage("spawned author2");
        }
        if (last.toolName === "ticket" && resultText.includes(`Closed ticket ${secondTicketId}`)) {
          return fauxAssistantMessage("project wrapped up");
        }
      }
      throw new Error(`unexpected context: ${serialized}`);
    };
    fixture.faux.setResponses(responses(brain));

    const sub = await fixture.project.send("start-paper-project");
    await sub.wait(BACKGROUND_CONTEXT);

    await waitFor(async () => {
      const rootEntries = await entries(fixture.project.root);
      return rootEntries.some((entry) => entryText(entry).includes("project wrapped up"));
    }, "full bidirectional scenario completion");

    assert.equal(await readFile(join(fixture.dir, "sec1.txt"), "utf8"), "1550nm");
    assert.equal(await readFile(join(fixture.dir, "sec2.txt"), "utf8"), "section 2");

    const workers = await fixture.project.workers();
    assert.equal(workers.length, 2);
    assert.equal(workers[0]?.id, analystWorkerId);
    assert.equal(workers[0]?.status, "closed");
    assert.equal(workers[0]?.ticketId, draftTicketId);
    assert.equal(workers[1]?.status, "closed");
    assert.equal(workers[1]?.ticketId, secondTicketId);

    const tickets = await fixture.project.tickets();
    assert.equal(tickets.length, 2);
    assert.equal(tickets[0]?.id, draftTicketId);
    assert.equal(tickets[0]?.status, "done");
    assert.equal(tickets[0]?.note, "verified");
    assert.equal(tickets[0]?.body, "Updated spec: use 1550nm.");
    assert.deepEqual(tickets[0]?.todos, [
      { content: "Determine wavelength", status: "completed" },
      { content: "Write sec1.txt", status: "completed" },
    ]);
    assert.equal(tickets[1]?.id, secondTicketId);
    assert.equal(tickets[1]?.status, "done");
    assert.equal(tickets[1]?.note, "all done");

    const firstWorker = workers[0];
    assert.ok(firstWorker);
    const w1Conv = await fixture.project.harness.conversation(
      firstWorker.conversationId,
      BACKGROUND_CONTEXT,
    );
    assert.ok(w1Conv);
    const w1Notices = await noticeEntries(w1Conv);
    assert.equal(w1Notices.length, 1);
    assert.deepEqual(w1Notices[0]?.data, {
      type: "ticket_updated",
      ticketId: draftTicketId,
      title: "Draft section 1",
    });
  } finally {
    await closeFixture(fixture);
  }
});

test("ProjectHandle ticket CRUD, running worker ticket_updated notice, 1-Ticket-1-Worker enforcement, and resolveModelProfile", async () => {
  let providerId = "";
  const fixture = await openFixture({
    resolveModelProfile: (profileId) => {
      if (profileId === "fast-alt") {
        return { provider: providerId, modelId: ALT_MODEL_ID, thinkingLevel: "low" };
      }
      if (profileId === "deep-primary") {
        return { provider: providerId, modelId: MODEL_ID, thinkingLevel: "high" };
      }
      return undefined;
    },
  });
  providerId = fixture.faux.provider.id;

  try {
    const draft1 = await fixture.project.createTicket({
      title: "Temporary draft",
      body: "To be deleted",
      todos: [{ content: "step 1", status: "pending" }],
    });
    assert.match(draft1.id, /^ticket-[a-z0-9]{6}$/);
    assert.equal(draft1.status, "draft");

    const updatedDraft = await fixture.project.updateTicket(draft1.id, {
      title: "Renamed draft",
      body: "Refined body",
      todos: [{ content: "step 1", status: "in_progress" }],
    });
    assert.equal(updatedDraft.title, "Renamed draft");
    assert.equal(updatedDraft.body, "Refined body");

    const deletedId = await fixture.project.deleteTicket(draft1.id);
    assert.equal(deletedId, draft1.id);
    assert.equal((await fixture.project.tickets()).length, 0);

    const draft2 = await fixture.project.createTicket({
      title: "Draft deleted via tool",
    });

    const activeTicket = await fixture.project.createTicket({
      title: "Active spec",
      body: "v1 body",
      todos: [{ content: "implement v1", status: "pending" }],
    });

    let workerRunning = false;
    let releaseWorkerTurn!: () => void;
    const workerGate = new Promise<void>((resolve) => {
      releaseWorkerTurn = resolve;
    });
    let workerId = "";

    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      const serialized = JSON.stringify(context.messages);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("spawn-from-draft")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("worker", {
                action: "spawn",
                ticketId: activeTicket.id,
                name: "builder",
                profile: "fast-alt",
                prompt: "builder-start",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("builder-start")) {
          workerRunning = true;
          return workerGate.then(() => fauxAssistantMessage("finished initial turn"));
        }
        if (text.includes("specification was updated")) {
          return fauxAssistantMessage([fauxToolCall("ticket", { action: "read" })], {
            stopReason: "toolUse",
          });
        }
        if (text.includes("try-duplicate-and-send-profile")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("worker", {
                action: "spawn",
                ticketId: activeTicket.id,
                name: "dup",
              }),
              fauxToolCall("ticket", {
                action: "list",
                status: "open",
              }),
              fauxToolCall("ticket", {
                action: "read",
                ticketId: activeTicket.id,
              }),
              fauxToolCall("ticket", {
                action: "delete",
                ticketId: draft2.id,
              }),
              fauxToolCall("ticket", {
                action: "delete",
                ticketId: activeTicket.id,
              }),
              fauxToolCall("worker", {
                action: "send",
                target: activeTicket.id,
                profile: "deep-primary",
                message: "switch-profile-ack",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("switch-profile-ack")) {
          return fauxAssistantMessage("builder switched profile");
        }
        if (text.includes("builder read v2 spec") || text.includes("builder switched profile")) {
          return fauxAssistantMessage("router acknowledged");
        }
      }
      if (last?.role === "toolResult") {
        if (last.toolName === "worker" && workerId === "") {
          const match = /worker-[a-z0-9]{6}/.exec(contentText(last.content));
          workerId = match?.[0] ?? "";
          return fauxAssistantMessage("spawned builder");
        }
        if (last.toolName === "ticket" && serialized.includes("v2 body")) {
          return fauxAssistantMessage("builder read v2 spec");
        }
        if (serialized.includes("try-duplicate-and-send-profile")) {
          return fauxAssistantMessage("checked duplicate and switched profile");
        }
      }
      throw new Error(`unexpected context: ${serialized}`);
    };
    fixture.faux.setResponses(responses(brain));

    const spawnSub = await fixture.project.send("spawn-from-draft");
    await spawnSub.wait(BACKGROUND_CONTEXT);
    await waitFor(() => workerRunning, "builder running");

    await assert.rejects(
      fixture.project.deleteTicket(activeTicket.id),
      (err: unknown) => err instanceof ProjectError && err.code === "ticket_not_draft",
    );

    const updatedWhileRunning = await fixture.project.updateTicket(activeTicket.id, {
      body: "v2 body",
    });
    assert.equal(updatedWhileRunning.body, "v2 body");

    releaseWorkerTurn();
    await waitFor(async () => {
      const notices = await noticeEntries(fixture.project.root);
      return notices.some((n) => entryText(n).includes("builder read v2 spec"));
    }, "worker processed ticket_updated followUp and handed off");
    await fixture.project.root.waitForIdle(BACKGROUND_CONTEXT);

    const w1Before = (await fixture.project.workers())[0];
    assert.ok(w1Before);
    assert.equal(w1Before.profile, "fast-alt");
    assert.deepEqual(w1Before.model, {
      provider: providerId,
      modelId: ALT_MODEL_ID,
      thinkingLevel: "low",
    });

    const dupSub = await fixture.project.send("try-duplicate-and-send-profile");
    await dupSub.wait(BACKGROUND_CONTEXT);
    await waitFor(async () => {
      const notices = await noticeEntries(fixture.project.root);
      return notices.some((n) => entryText(n).includes("builder switched profile"));
    }, "worker reply after profile switch");
    await fixture.project.root.waitForIdle(BACKGROUND_CONTEXT);

    const w1After = (await fixture.project.workers())[0];
    assert.ok(w1After);
    assert.equal(w1After.profile, "deep-primary");
    assert.deepEqual(w1After.model, {
      provider: providerId,
      modelId: MODEL_ID,
      thinkingLevel: "high",
    });
    const agent = await fixture.project.harness.snapshot(
      AgentDoc,
      w1After.conversationId,
      BACKGROUND_CONTEXT,
    );
    assert.deepEqual(agent?.model, { provider: providerId, modelId: MODEL_ID });
    assert.equal(agent?.thinkingLevel, "high");

    const rootEntries = await entries(fixture.project.root);
    const toolResults = rootEntries
      .map((entry) => entry.model?.[0])
      .filter((msg): msg is Extract<Message, { role: "toolResult" }> => msg?.role === "toolResult");
    const dupSpawnResult = toolResults.find((r) =>
      contentText(r.content).includes("each Ticket can only be assigned to one Worker"),
    );
    assert.ok(dupSpawnResult);
    assert.equal(dupSpawnResult.isError, true);

    const deleteDraftResult = toolResults.find((r) =>
      contentText(r.content).includes(`Deleted draft ticket ${draft2.id}.`),
    );
    assert.ok(deleteDraftResult);
    assert.equal(deleteDraftResult.isError, false);

    const deleteOpenResult = toolResults.find((r) =>
      contentText(r.content).includes(
        "only draft tickets without an assigned Worker can be deleted",
      ),
    );
    assert.ok(deleteOpenResult);
    assert.equal(deleteOpenResult.isError, true);

    const closed = await fixture.project.updateTicket(activeTicket.id, {
      status: "done",
      note: "completed via handle",
    });
    assert.equal(closed.status, "done");
    assert.equal(closed.note, "completed via handle");
    assert.equal((await fixture.project.workers())[0]?.status, "closed");
    await assert.rejects(
      fixture.project.deleteTicket(activeTicket.id),
      (err: unknown) => err instanceof ProjectError && err.code === "ticket_not_draft",
    );
  } finally {
    await closeFixture(fixture);
  }
});

test("Worker waiting on background bash stays running without occupying run slot and hands off after completion", async () => {
  const fixture = await openFixture({
    maxActiveWorkers: 1,
    settings: { toolExecution: "sequential" },
  });
  try {
    const bgCmd = "node -e \"setTimeout(() => console.log('sim-result-ok'), 250)\"";
    let worker2RanWhileWorker1BgActive = false;

    const brain: FauxResponseFactory = async (context) => {
      const last = lastMessage(context);
      const serialized = JSON.stringify(context.messages);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("launch-bg-and-peer")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("worker", { action: "spawn", name: "sim", prompt: "run-sim-bg" }),
              fauxToolCall("worker", { action: "spawn", name: "peer", prompt: "run-peer-fast" }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("run-sim-bg")) {
          return fauxAssistantMessage(
            [fauxToolCall("bash", { command: bgCmd, background: true })],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("run-peer-fast")) {
          const workers = await fixture.project.workers();
          const sim = workers.find((w) => w.name === "sim");
          if (sim?.status === "running") {
            const live = await fixture.project.harness.snapshot(
              LiveDoc,
              sim.conversationId,
              BACKGROUND_CONTEXT,
            );
            if (live?.run === undefined) worker2RanWhileWorker1BgActive = true;
          }
          return fauxAssistantMessage("peer finished quickly");
        }
        if (text.includes("sim-result-ok")) {
          return fauxAssistantMessage("sim finished after background task");
        }
        if (
          text.includes("peer finished quickly") ||
          text.includes("sim finished after background task")
        ) {
          return fauxAssistantMessage("router acknowledged");
        }
      }
      if (last?.role === "toolResult") {
        if (last.toolName === "worker") return fauxAssistantMessage("delegated sim and peer");
        if (last.toolName === "bash") return fauxAssistantMessage("background sim started");
      }
      throw new Error(`unexpected context: ${serialized}`);
    };
    fixture.faux.setResponses(responses(brain));

    const sub = await fixture.project.send("launch-bg-and-peer");
    await sub.wait(BACKGROUND_CONTEXT);

    await waitFor(
      async () => (await noticeEntries(fixture.project.root)).length === 2,
      "both peer and sim handoffs",
    );

    assert.equal(
      worker2RanWhileWorker1BgActive,
      true,
      "w2 must start while w1 is running only a background task (slot free)",
    );
    const notices = await noticeEntries(fixture.project.root);
    assert.equal(
      notices.some((n) => entryText(n).includes("background sim started")),
      false,
      "w1 must not hand off while background task is still running",
    );
    assert.ok(notices.some((n) => entryText(n).includes("sim finished after background task")));
  } finally {
    await closeFixture(fixture);
  }
});

test("model error reports worker_failed once across restarts while interrupt stays silent", async () => {
  const storage = new MemoryStorage();
  storage.close = () => Promise.resolve();
  const fixture = await openFixture({
    storage,
    settings: { retry: { enabled: false } },
  });
  const dir = fixture.dir;

  try {
    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("spawn-failing-worker")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("worker", {
                action: "spawn",
                name: "crasher",
                prompt: "trigger-model-error",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("trigger-model-error")) {
          return fauxAssistantMessage("", {
            stopReason: "error",
            errorMessage: "provider exploded",
          });
        }
        if (text.includes("run failed") && text.includes("provider exploded")) {
          return fauxAssistantMessage("router handled failure");
        }
      }
      if (last?.role === "toolResult" && last.toolName === "worker") {
        return fauxAssistantMessage("delegated crasher");
      }
      throw new Error(`unexpected context: ${JSON.stringify(context.messages)}`);
    };
    fixture.faux.setResponses(responses(brain));

    const sub = await fixture.project.send("spawn-failing-worker");
    await sub.wait(BACKGROUND_CONTEXT);

    await waitFor(async () => {
      const notices = await noticeEntries(fixture.project.root);
      return notices.length === 1;
    }, "worker_failed notice");

    const notice = (await noticeEntries(fixture.project.root))[0];
    assert.ok(notice);
    assert.equal((notice.data as { type?: string }).type, "worker_failed");
    assert.ok(entryText(notice).includes("provider exploded"));
    await fixture.project.root.waitForIdle(BACKGROUND_CONTEXT);
    await fixture.project.close();

    const faux2 = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models2 = createModels();
    models2.setProvider(faux2.provider);
    faux2.setResponses(responses(() => fauxAssistantMessage("unexpected router wake")));
    const reopened = await openProject(storage, {
      cwd: dir,
      models: models2,
      modelSlots: {
        router: { provider: faux2.provider.id, modelId: MODEL_ID },
        worker: { provider: faux2.provider.id, modelId: MODEL_ID },
      },
      baseExtensionOptions: { globalDir: join(dir, "no-global-context") },
      settings: { retry: { enabled: false } },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal((await noticeEntries(reopened.root)).length, 1);
      assert.equal(faux2.state.callCount, 0);
    } finally {
      await reopened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("aborting Router preserves queued Worker notices (onAbort keep) for the next run", async () => {
  const fixture = await openFixture();
  try {
    let routerPaused = false;
    let releaseWorker!: () => void;
    const workerGate = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    let nextRouterContext: TranscriptContext | undefined;

    const brain: FauxResponseFactory = (context, options) => {
      const last = lastMessage(context);
      const serialized = JSON.stringify(context.messages);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("spawn-keep-worker")) {
          return fauxAssistantMessage(
            [fauxToolCall("worker", { action: "spawn", name: "keeper", prompt: "keeper-task" })],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("keeper-task")) {
          return workerGate.then(() => fauxAssistantMessage("important kept handoff payload"));
        }
        if (text.includes("pause-router-now")) {
          routerPaused = true;
          return new Promise((_, reject) => {
            options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          });
        }
        if (text.includes("after-abort-prompt")) {
          nextRouterContext = context;
          return fauxAssistantMessage("router saw kept handoff and prompt");
        }
      }
      if (last?.role === "toolResult" && last.toolName === "worker") {
        return fauxAssistantMessage("spawned keeper");
      }
      throw new Error(`unexpected context: ${serialized}`);
    };
    fixture.faux.setResponses(responses(brain));

    const first = await fixture.project.send("spawn-keep-worker");
    await first.wait(BACKGROUND_CONTEXT);

    void fixture.project.send("pause-router-now");
    await waitFor(() => routerPaused, "router paused mid-run");

    releaseWorker();
    const workers = await fixture.project.workers();
    const keeper = workers[0];
    assert.ok(keeper);
    await waitFor(
      async () => (await fixture.project.workers())[0]?.status === "idle",
      "keeper handoff queued while router paused",
    );

    await fixture.project.root.abort(BACKGROUND_CONTEXT);

    const after = await fixture.project.send("after-abort-prompt");
    await after.wait(BACKGROUND_CONTEXT);

    assert.ok(nextRouterContext !== undefined);
    const contextDump = JSON.stringify(nextRouterContext.messages);
    assert.ok(
      contextDump.includes("important kept handoff payload"),
      "queued Worker notice must survive Router abort",
    );
  } finally {
    await closeFixture(fixture);
  }
});

test("multiple concurrent Worker handoffs batch into a single Router run (followUpMode all)", async () => {
  const fixture = await openFixture();
  try {
    let routerBusy = false;
    let releaseRouter!: () => void;
    const routerGate = new Promise<void>((resolve) => {
      releaseRouter = resolve;
    });
    let releaseWorkers!: () => void;
    const workersGate = new Promise<void>((resolve) => {
      releaseWorkers = resolve;
    });
    let batchRunCount = 0;
    let batchedContext: TranscriptContext | undefined;

    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      const serialized = JSON.stringify(context.messages);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("spawn-batch-workers")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("worker", {
                action: "spawn",
                name: "alpha",
                prompt: "alpha-batch-task",
              }),
              fauxToolCall("worker", { action: "spawn", name: "beta", prompt: "beta-batch-task" }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("alpha-batch-task")) {
          return workersGate.then(() => fauxAssistantMessage("alpha-batch-done"));
        }
        if (text.includes("beta-batch-task")) {
          return workersGate.then(() => fauxAssistantMessage("beta-batch-done"));
        }
        if (text.includes("hold-router-busy")) {
          routerBusy = true;
          return routerGate.then(() => fauxAssistantMessage("router finished holding"));
        }
        if (text.includes("alpha-batch-done") || text.includes("beta-batch-done")) {
          batchRunCount += 1;
          batchedContext = context;
          return fauxAssistantMessage("router processed batched handoffs");
        }
      }
      if (last?.role === "toolResult" && last.toolName === "worker") {
        return fauxAssistantMessage("spawned alpha and beta");
      }
      throw new Error(`unexpected context: ${serialized}`);
    };
    fixture.faux.setResponses(responses(brain));

    const first = await fixture.project.send("spawn-batch-workers");
    await first.wait(BACKGROUND_CONTEXT);

    const hold = await fixture.project.send("hold-router-busy");
    await waitFor(() => routerBusy, "router busy");

    releaseWorkers();
    await waitFor(async () => {
      const workers = await fixture.project.workers();
      return workers.length === 2 && workers.every((w) => w.status === "idle");
    }, "both workers finished and queued handoffs");

    releaseRouter();
    await hold.wait(BACKGROUND_CONTEXT);

    await waitFor(async () => {
      const rootEntries = await entries(fixture.project.root);
      return rootEntries.some((entry) =>
        entryText(entry).includes("router processed batched handoffs"),
      );
    }, "batched router reply");
    await fixture.project.root.waitForIdle(BACKGROUND_CONTEXT);

    assert.equal(batchRunCount, 1, "both queued handoffs must be processed in a single Router run");
    const dump = JSON.stringify(batchedContext?.messages ?? []);
    assert.ok(dump.includes("alpha-batch-done"));
    assert.ok(dump.includes("beta-batch-done"));
  } finally {
    await closeFixture(fixture);
  }
});

test("ticket close kills background tasks, prevents waking, and closes the bound Worker; worker interrupt spares bg tasks", async () => {
  const fixture = await openFixture();
  try {
    const longCmd = 'node -e "setTimeout(() => {}, 60000)"';
    let bgTaskStarted = false;
    let sleeperWorkerId = "";
    let sleeperTicketId = "";

    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      const serialized = JSON.stringify(context.messages);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("spawn-long-bg")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("worker", {
                action: "spawn",
                name: "sleeper",
                prompt: "launch-long-bg-task",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("launch-long-bg-task")) {
          return fauxAssistantMessage(
            [fauxToolCall("bash", { command: longCmd, background: true })],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("interrupt-sleeper")) {
          return fauxAssistantMessage(
            [fauxToolCall("worker", { action: "interrupt", target: sleeperWorkerId })],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("close-sleeper")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("ticket", {
                action: "close",
                ticketId: sleeperTicketId,
                status: "cancelled",
                note: "cancelled by user",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
      }
      if (last?.role === "toolResult") {
        if (last.toolName === "worker" && sleeperWorkerId === "") {
          sleeperWorkerId = /worker-[a-z0-9]{6}/.exec(contentText(last.content))?.[0] ?? "";
          sleeperTicketId = /ticket-[a-z0-9]{6}/.exec(contentText(last.content))?.[0] ?? "";
          return fauxAssistantMessage("delegated sleeper");
        }
        if (last.toolName === "bash") {
          bgTaskStarted = true;
          return fauxAssistantMessage("long bg running");
        }
        if (last.toolName === "worker") return fauxAssistantMessage("interrupted sleeper");
        if (last.toolName === "ticket") return fauxAssistantMessage("closed sleeper");
      }
      throw new Error(`unexpected context: ${serialized}`);
    };
    fixture.faux.setResponses(responses(brain));

    const first = await fixture.project.send("spawn-long-bg");
    await first.wait(BACKGROUND_CONTEXT);
    await waitFor(() => bgTaskStarted, "long background task started");

    const worker = (await fixture.project.workers())[0];
    assert.ok(worker);
    await waitFor(async () => {
      const live = await fixture.project.harness.snapshot(
        LiveDoc,
        worker.conversationId,
        BACKGROUND_CONTEXT,
      );
      return live?.run === undefined;
    }, "sleeper run ended while bg task running");

    const interruptSub = await fixture.project.send("interrupt-sleeper");
    await interruptSub.wait(BACKGROUND_CONTEXT);
    const tasksAfterInterrupt = await listConversationTasks(
      fixture.project.harness,
      worker.conversationId,
      BACKGROUND_CONTEXT,
    );
    assert.equal(tasksAfterInterrupt[0]?.status, "running");
    assert.equal((await fixture.project.workers())[0]?.status, "running");
    assert.equal((await noticeEntries(fixture.project.root)).length, 0);

    const closeSub = await fixture.project.send("close-sleeper");
    await closeSub.wait(BACKGROUND_CONTEXT);

    const afterWorkers = await fixture.project.workers();
    assert.equal(afterWorkers[0]?.status, "closed");

    const afterTickets = await fixture.project.tickets();
    assert.equal(afterTickets[0]?.status, "cancelled");
    assert.equal(afterTickets[0]?.note, "cancelled by user");

    const tasksAfterClose = await listConversationTasks(
      fixture.project.harness,
      worker.conversationId,
      BACKGROUND_CONTEXT,
    );
    assert.equal(tasksAfterClose[0]?.status, "cancelled");
    assert.equal(tasksAfterClose[0]?.cancelReason, "abort");

    await new Promise((resolve) => setTimeout(resolve, 100));
    const workerConv = await fixture.project.harness.conversation(
      worker.conversationId,
      BACKGROUND_CONTEXT,
    );
    assert.ok(workerConv);
    const assistantCount = (await entries(workerConv)).filter(
      (entry) => entry.kind === "pi.assistant",
    ).length;
    assert.equal(assistantCount, 2);
  } finally {
    await closeFixture(fixture);
  }
});

test("Ticket and Worker tool error paths and queued worker(send) behavior", async () => {
  const fixture = await openFixture({
    maxActiveWorkers: 0,
    settings: { toolExecution: "sequential" },
  });
  try {
    let queuedWorkerId = "";
    let queuedTicketId = "";

    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("seed-queued")) {
          return fauxAssistantMessage(
            [fauxToolCall("worker", { action: "spawn", name: "queuedOne", prompt: "initial" })],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("exercise-all-errors")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("worker", {
                action: "send",
                target: queuedWorkerId,
                message: "extra queued note",
              }),
              fauxToolCall("worker", {
                action: "spawn",
                ticketId: queuedTicketId,
                name: "conflict",
              }),
              fauxToolCall("worker", {
                action: "send",
                target: "worker-999999",
                message: "missing",
              }),
              fauxToolCall("ticket", {
                action: "close",
                ticketId: "ticket-999999",
                status: "done",
              }),
              fauxToolCall("worker", {
                action: "interrupt",
                target: "worker-999999",
              }),
              fauxToolCall("ticket", {
                action: "close",
                ticketId: queuedTicketId,
                status: "done",
              }),
              fauxToolCall("ticket", {
                action: "close",
                ticketId: queuedTicketId,
                status: "cancelled",
              }),
              fauxToolCall("worker", {
                action: "send",
                target: queuedWorkerId,
                message: "after close",
              }),
              fauxToolCall("worker", {
                action: "interrupt",
                target: queuedWorkerId,
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
      }
      if (last?.role === "toolResult") {
        if (queuedWorkerId === "") {
          queuedWorkerId = /worker-[a-z0-9]{6}/.exec(contentText(last.content))?.[0] ?? "";
          queuedTicketId = /ticket-[a-z0-9]{6}/.exec(contentText(last.content))?.[0] ?? "";
          return fauxAssistantMessage("seeded queued worker");
        }
        return fauxAssistantMessage("all error paths exercised");
      }
      throw new Error(`unexpected context: ${JSON.stringify(context.messages)}`);
    };
    fixture.faux.setResponses(responses(brain));

    const seed = await fixture.project.send("seed-queued");
    await seed.wait(BACKGROUND_CONTEXT);

    const sub = await fixture.project.send("exercise-all-errors");
    await sub.wait(BACKGROUND_CONTEXT);

    const rootEntries = await entries(fixture.project.root);
    const toolResults = rootEntries
      .map((entry) => entry.model?.[0])
      .filter((msg): msg is Extract<Message, { role: "toolResult" }> => msg?.role === "toolResult");

    assert.equal(toolResults.length, 10);
    assert.equal(toolResults[0]?.isError, false);
    assert.equal(toolResults[1]?.isError, false);
    assert.ok(contentText(toolResults[1]?.content ?? []).includes("queued"));
    assert.equal(toolResults[2]?.isError, true);
    assert.ok(
      contentText(toolResults[2]?.content ?? []).includes(
        "each Ticket can only be assigned to one Worker",
      ),
    );
    assert.equal(toolResults[3]?.isError, true);
    assert.equal(toolResults[4]?.isError, true);
    assert.equal(toolResults[5]?.isError, true);
    assert.equal(toolResults[6]?.isError, false);
    assert.equal(toolResults[7]?.isError, true);
    assert.equal(toolResults[8]?.isError, true);
    assert.equal(toolResults[9]?.isError, true);

    const workers = await fixture.project.workers();
    const firstWorker = workers[0];
    assert.ok(firstWorker);
    assert.equal(firstWorker.status, "closed");
    const workerConv = await fixture.project.harness.conversation(
      firstWorker.conversationId,
      BACKGROUND_CONTEXT,
    );
    assert.ok(workerConv);
    const workerEntries = await entries(workerConv);
    assert.equal(workerEntries.filter((e) => e.kind === "pi.user").length, 2);
    assert.equal(
      workerEntries.some((e) => e.kind === "pi.assistant"),
      false,
    );
  } finally {
    await closeFixture(fixture);
  }
});
