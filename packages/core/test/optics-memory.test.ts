import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  type Usage,
} from "@earendil-works/pi-ai";
import {
  CompactionEntry,
  type Conversation,
  type ConversationId,
  type EntryRecord,
  SystemEntry,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import type { ProjectState } from "@eevee/protocol";
import { NOTICE_ENTRY_KIND, openProject, type ProjectHandle } from "../src/index.ts";
import { createProjectConfigCell } from "./project-config-fixture.ts";

const MODEL_ID = "faux-1";

function lastMessage(context: TranscriptContext): Message | undefined {
  return context.messages.findLast((message) => message.role !== "system");
}

function messageText(message: Message): string {
  if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") {
    return contentText(message.content);
  }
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

function makeUsage(input: number, output: number): Usage {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
  };
}

function responses(brain: FauxResponseFactory, count = 60): FauxResponseFactory[] {
  return Array.from({ length: count }, () => brain);
}

test("full optics scenario: ask_user Inbox, background simulation, ticket logs, and accept", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-optics-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const storage = new MemoryStorage();

  await writeFile(join(dir, "paper.tex"), "\\section{Intro}\nDraft text.\n");
  await writeFile(
    join(dir, "sim.mjs"),
    "console.log('tick 1'); setTimeout(() => { console.log('Q=42000'); }, 350);",
  );

  const stateSnapshots: ProjectState[] = [];
  let project: ProjectHandle | undefined;
  try {
    project = await openProject(storage, {
      projectId: "optics-demo",
      config: createProjectConfigCell({
        workspaces: [dir],
        modelSlots: {
          router: { provider: faux.provider.id, modelId: MODEL_ID },
          worker: { provider: faux.provider.id, modelId: MODEL_ID },
        },
        limits: { backgroundAfterMs: 120 },
      }),
      models: () => models,
      contextDirs: { globalDir: join(dir, "no-global") },
    });

    const unsubState = project.subscribeState((state) => stateSnapshots.push(state));

    let writerTicketId = "";
    let simTicketId = "";
    let writerDone = false;
    let simDone = false;

    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      const dump = JSON.stringify(context.messages);

      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("Help me finish the cavity paper")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("ask_user", {
                questions: [
                  {
                    question: "Target wavelength?",
                    options: ["1550nm", "1310nm"],
                    recommended: "1550nm",
                  },
                  { question: "Substrate material?", options: ["SiN", "SOI"] },
                ],
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("User answered inbox item inb-1:")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("ticket", {
                action: "create",
                title: "Draft Methods section",
                body: "Update paper.tex for 1550nm SiN cavity.",
              }),
              fauxToolCall("ticket", {
                action: "create",
                title: "Run FDTD sweep",
                body: "Run node sim.mjs and report Q.",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("Update paper.tex for 1550nm SiN cavity.")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("write", {
                path: "paper.tex",
                content: "\\section{Methods}\n1550nm SiN cavity.\n",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("Run node sim.mjs and report Q.")) {
          return fauxAssistantMessage([fauxToolCall("bash", { command: "node sim.mjs" })], {
            stopReason: "toolUse",
          });
        }
        if (text.includes("task-1") && text.includes("Q=42000")) {
          return fauxAssistantMessage("FDTD sweep complete: Q=42000.");
        }
        if (text.includes("Methods updated with 1550nm SiN.")) {
          writerDone = true;
          return fauxAssistantMessage(
            [
              fauxToolCall("ticket", {
                action: "accept",
                ticketId: writerTicketId,
                note: "Verified paper.tex",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("FDTD sweep complete: Q=42000.")) {
          simDone = true;
          return fauxAssistantMessage(
            [
              fauxToolCall("ticket", {
                action: "logs",
                ticketId: simTicketId,
                taskId: "task-1",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
      }

      if (last?.role === "toolResult") {
        if (last.toolName === "ask_user") {
          return fauxAssistantMessage("I asked two quick questions in Inbox before starting.");
        }
        if (last.toolName === "ticket") {
          const text = messageText(last);
          if (text.includes("Created draft ticket")) {
            const ids = [...dump.matchAll(/Created draft ticket (ticket-[a-z0-9]{6})/g)].map(
              (m) => m[1] ?? "",
            );
            writerTicketId = ids[0] ?? "";
            simTicketId = ids[1] ?? "";
            return fauxAssistantMessage(
              [
                fauxToolCall("ticket", { action: "start", ticketId: writerTicketId }),
                fauxToolCall("ticket", { action: "start", ticketId: simTicketId }),
              ],
              { stopReason: "toolUse" },
            );
          }
          if (text.includes("Started ticket")) {
            return fauxAssistantMessage("Started both tickets.");
          }
          if (text.includes("Q=42000") && text.includes("task task-1")) {
            return fauxAssistantMessage(
              [
                fauxToolCall("ticket", {
                  action: "accept",
                  ticketId: simTicketId,
                  note: "Verified Q=42000 from task log",
                }),
              ],
              { stopReason: "toolUse" },
            );
          }
          if (text.includes("Accepted ticket")) {
            return fauxAssistantMessage(
              writerDone && simDone
                ? "All work complete: paper.tex updated and FDTD sweep measured Q=42000."
                : "Accepted writer ticket; waiting for FDTD sweep.",
            );
          }
        }
        if (last.toolName === "write") {
          return fauxAssistantMessage("Methods updated with 1550nm SiN.");
        }
        if (last.toolName === "bash") {
          return fauxAssistantMessage("Simulation started in background.");
        }
      }

      throw new Error(`unexpected context: ${dump}`);
    };
    faux.setResponses(responses(brain));

    const p = project;
    await p.router.send("Help me finish the cavity paper.");
    await p.root.waitForIdle(BACKGROUND_CONTEXT);

    const pendingInbox = await p.inbox.list();
    assert.equal(pendingInbox.length, 1);
    assert.equal(pendingInbox[0]?.id, "inb-1");
    assert.equal(pendingInbox[0]?.status, "pending");

    const answered = await p.inbox.answer("inb-1", { answers: ["1550nm", "SiN"] });
    assert.equal(answered.status, "answered");

    await waitFor(
      async () =>
        (await entries(p.root)).some((e) =>
          entryText(e).includes("All work complete: paper.tex updated"),
        ),
      "router final synthesis after both tickets accepted",
    );

    const finalPaper = await readFile(join(dir, "paper.tex"), "utf8");
    assert.ok(finalPaper.includes("1550nm SiN cavity."));

    const finalState = await project.state();
    assert.equal(finalState.projectId, "optics-demo");
    assert.deepEqual(
      finalState.tickets.map((t) => [t.ticket.id, t.ticket.status, t.displayStatus]),
      [
        [writerTicketId, "done", "done"],
        [simTicketId, "done", "done"],
      ],
    );
    assert.ok(stateSnapshots.length >= 2);
    for (let i = 1; i < stateSnapshots.length; i += 1) {
      assert.ok((stateSnapshots[i]?.version ?? 0) > (stateSnapshots[i - 1]?.version ?? -1));
    }

    const rootEntries = await entries(project.root);
    const notices = rootEntries.filter((e) => e.kind === NOTICE_ENTRY_KIND);
    assert.ok(notices.length >= 3);
    unsubState();
  } finally {
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("updating projectMemory appends only one incremental pi.system entry on the next request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-mem-delta-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const storage = new MemoryStorage();

  const config = createProjectConfigCell({
    workspaces: [dir],
    modelSlots: {
      router: { provider: faux.provider.id, modelId: MODEL_ID },
      worker: { provider: faux.provider.id, modelId: MODEL_ID },
    },
    memory: "Use SI units everywhere.",
  });
  const capturedWorkerContexts: TranscriptContext[] = [];
  let project: ProjectHandle | undefined;
  try {
    project = await openProject(storage, {
      projectId: "test-project",
      config,
      models: () => models,
      contextDirs: { globalDir: join(dir, "no-global") },
    });

    const brain: FauxResponseFactory = (context) => {
      const firstSys = context.messages[0] as SystemMessage | undefined;
      if (firstSys?.sections?.["worker-role"] !== undefined) {
        capturedWorkerContexts.push(context);
      }
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("router-turn-1")) return fauxAssistantMessage("router-reply-1");
        if (text.includes("router-turn-2")) return fauxAssistantMessage("router-reply-2");
        if (text.includes("worker-turn-1")) return fauxAssistantMessage("worker-reply-1");
        if (text.includes("worker-turn-2")) return fauxAssistantMessage("worker-reply-2");
        if (text.includes("worker-reply-1")) return fauxAssistantMessage("router-saw-1");
        if (text.includes("worker-reply-2")) return fauxAssistantMessage("router-saw-2");
      }
      throw new Error(`unexpected context: ${JSON.stringify(context.messages)}`);
    };
    faux.setResponses(responses(brain));

    await project.router.send("router-turn-1");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);

    const draft = await project.tickets.create({ title: "memw", body: "worker-turn-1" });
    const started = await project.tickets.start(draft.ticket.id);
    assert.ok(started.ticket.execution);
    const workerConv = await project.harness.conversation(
      started.ticket.execution.conversationId as ConversationId,
      BACKGROUND_CONTEXT,
    );
    assert.ok(workerConv);

    await waitFor(
      async () =>
        (await entries(project?.root as Conversation)).some((e) =>
          entryText(e).includes("router-saw-1"),
        ),
      "worker handoff 1",
    );
    await project.root.waitForIdle(BACKGROUND_CONTEXT);

    const workerFirstSys = capturedWorkerContexts[0]?.messages[0] as SystemMessage;
    assert.ok(workerFirstSys.sections?.["project-memory"]?.includes("Use SI units everywhere."));

    const routerSysBefore = (await entries(project.root)).filter((e) => SystemEntry.is(e)).length;
    const workerSysBefore = (await entries(workerConv)).filter((e) => SystemEntry.is(e)).length;

    config.update((current) => ({ ...current, memory: "Use SI units and 1550nm baseline." }));
    await project.router.send("router-turn-2");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);

    const routerSysAfter = (await entries(project.root)).filter((e) => SystemEntry.is(e));
    assert.equal(routerSysAfter.length, routerSysBefore + 1);
    const routerDelta = routerSysAfter.at(-1)?.model?.[0] as SystemMessage;
    assert.deepEqual(Object.keys(routerDelta.sections ?? {}), ["project-memory"]);

    await project.tickets.send(draft.ticket.id, { content: "worker-turn-2" });
    await workerConv.waitForIdle(BACKGROUND_CONTEXT);

    const workerSysAfter = (await entries(workerConv)).filter((e) => SystemEntry.is(e));
    assert.equal(workerSysAfter.length, workerSysBefore + 1);
    const workerDelta = workerSysAfter.at(-1)?.model?.[0] as SystemMessage;
    assert.deepEqual(Object.keys(workerDelta.sections ?? {}), ["project-memory"]);
  } finally {
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Router compaction replaces history with <memory> forest view and usage() includes Dreamer spend", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-forest-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const storage = new MemoryStorage();

  let project: ProjectHandle | undefined;
  try {
    const pad = "detailed optics analysis context ".repeat(14);
    project = await openProject(storage, {
      projectId: "test-project",
      config: createProjectConfigCell({
        workspaces: [dir],
        modelSlots: {
          router: { provider: faux.provider.id, modelId: MODEL_ID },
          worker: { provider: faux.provider.id, modelId: MODEL_ID },
        },
      }),
      models: () => models,
      contextDirs: { globalDir: join(dir, "no-global") },
      settings: {
        compaction: {
          enabled: true,
          keepRecentTokens: 20,
          reserveTokens: 1000,
          backgroundTokens: 0,
        },
      },
      memoryBudget: () => ({ compaction: null, view: { min: 45, max: 75 } }),
      memorySummarizer: () => async (task) => ({
        text: `sum(${task.input[0]?.slice(0, 32) ?? ""})`,
        modelKey: "dreamer-provider/dreamer-mini",
        usage: makeUsage(120, 30),
      }),
    });

    faux.setResponses([
      fauxAssistantMessage(`Reply 0 ${pad}`),
      fauxAssistantMessage(`Reply 1 ${pad}`),
      fauxAssistantMessage(`Reply 2 ${pad}`),
      fauxAssistantMessage("Recent reply 3 kept verbatim."),
    ]);

    for (let i = 0; i < 4; i++) {
      await project.router.send(`Turn ${i}: ${pad}`);
      await project.root.waitForIdle(BACKGROUND_CONTEXT);
    }
    await project.memory.dreamer.sync();
    await project.memory.dreamer.idle();

    const compactTask = await project.root.compact(undefined, BACKGROUND_CONTEXT);
    const settled = await project.harness.waitForTask(compactTask, BACKGROUND_CONTEXT);
    assert.equal(settled.state.outcome.status, "completed");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);

    const rootEntries = await entries(project.root);
    const compactions = rootEntries.filter((e) => CompactionEntry.is(e));
    assert.equal(compactions.length, 1);
    const summaryText = entryText(compactions[0] as EntryRecord);
    assert.ok(summaryText.includes("<memory>\n"));
    assert.ok(summaryText.includes("\n</memory>"));

    const totalUsage = await project.usage();
    assert.ok(totalUsage.models[`${faux.provider.id}/${MODEL_ID}`] !== undefined);
    assert.ok((totalUsage.models["dreamer-provider/dreamer-mini"]?.totalTokens ?? 0) >= 150);
  } finally {
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("reopening Storage preserves Tickets and pending Inbox items and starts queued Tickets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-reopen-"));
  const storage = new MemoryStorage();
  storage.close = () => Promise.resolve();

  const faux1 = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models1 = createModels();
  models1.setProvider(faux1.provider);

  const p1 = await openProject(storage, {
    projectId: "reopen-demo",
    config: createProjectConfigCell({
      workspaces: [dir],
      modelSlots: {
        router: { provider: faux1.provider.id, modelId: MODEL_ID },
        worker: { provider: faux1.provider.id, modelId: MODEL_ID },
      },
      limits: { maxActiveWorkers: 0 },
    }),
    models: () => models1,
    contextDirs: { globalDir: join(dir, "no-global") },
  });

  try {
    const draft = await p1.tickets.create({
      title: "Queued ticket",
      body: "after-restart-worker-task",
    });
    const started = await p1.tickets.start(draft.ticket.id);
    assert.equal(started.activity, "queued");
    const inboxItem = await p1.inbox.create({
      kind: "question",
      ticketId: draft.ticket.id,
      items: [{ question: "Confirm deployment target?" }],
    });
    assert.equal(inboxItem.id, "inb-1");

    const beforeState = await p1.state();
    assert.equal(beforeState.tickets.length, 1);
    assert.equal(beforeState.tickets[0]?.displayStatus, "needs_you");
    assert.equal(beforeState.tickets[0]?.activity, "queued");
    assert.equal(beforeState.inbox.length, 1);
    await p1.close();

    const faux2 = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models2 = createModels();
    models2.setProvider(faux2.provider);
    const p2 = await openProject(storage, {
      projectId: "reopen-demo",
      config: createProjectConfigCell({
        workspaces: [dir],
        modelSlots: {
          router: { provider: faux2.provider.id, modelId: MODEL_ID },
          worker: { provider: faux2.provider.id, modelId: MODEL_ID },
        },
        limits: { maxActiveWorkers: 1 },
      }),
      models: () => models2,
      contextDirs: { globalDir: join(dir, "no-global") },
    });

    try {
      const brain2: FauxResponseFactory = (context) => {
        const last = lastMessage(context);
        if (last?.role === "user") {
          const text = messageText(last);
          if (text.includes("after-restart-worker-task")) {
            return fauxAssistantMessage("worker finished after reopen");
          }
          if (text.includes("worker finished after reopen")) {
            return fauxAssistantMessage("router received post-reopen handoff");
          }
          if (text.includes("User answered inbox item inb-1")) {
            return fauxAssistantMessage("router received post-reopen answer");
          }
        }
        throw new Error(`unexpected p2 context: ${JSON.stringify(context.messages)}`);
      };
      faux2.setResponses(responses(brain2));

      await waitFor(
        async () =>
          (await entries(p2.root)).some((e) =>
            entryText(e).includes("router received post-reopen handoff"),
          ),
        "queued ticket start and handoff after reopen",
      );

      await p2.inbox.answer("inb-1", { answers: ["staging"] });
      await waitFor(
        async () =>
          (await entries(p2.root)).some((e) =>
            entryText(e).includes("router received post-reopen answer"),
          ),
        "post-reopen answer delivery to router",
      );

      const finalState = await p2.state();
      assert.equal(finalState.tickets[0]?.activity, "idle");
      assert.equal(finalState.tickets[0]?.displayStatus, "active");
      assert.equal(finalState.inbox[0]?.status, "answered");
    } finally {
      await p2.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
