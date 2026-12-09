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
import { MemoryMetaDoc } from "@eevee/memory";
import { openProject, type ProjectHandle } from "../src/index.ts";
import { createProjectConfigCell } from "./project-config-fixture.ts";

const MODEL_ID = "faux-1";

test("the Router automatically persists a memory view on a 16k model at a 1000-token threshold", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-small-context-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID, contextWindow: 16_000 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const project = await openProject(new MemoryStorage(), {
    projectId: "small-context",
    config: createProjectConfigCell({
      workspaces: [dir],
      modelSlots: { router: { provider: faux.provider.id, modelId: MODEL_ID } },
      limits: { routerContextTokens: 1_000 },
    }),
    models: () => models,
    contextDirs: { globalDir: join(dir, "no-global") },
  });
  try {
    const pad = "detailed context to recall during compaction ".repeat(25);
    faux.setResponses([
      fauxAssistantMessage(`First reply ${pad}`, { usage: makeUsage(100, 200) }),
      fauxAssistantMessage(`Second reply ${pad}`, { usage: makeUsage(950, 200) }),
      fauxAssistantMessage("Latest answer"),
    ]);
    for (let i = 0; i < 3; i++) {
      await project.router.send(`Turn ${i}: ${pad}`);
      await project.root.waitForIdle(BACKGROUND_CONTEXT);
    }
    const compacted = (await entries(project.root)).findLast((entry) => CompactionEntry.is(entry));
    assert.ok(compacted);
    const meta = await project.harness.snapshot(MemoryMetaDoc, project.root.id, BACKGROUND_CONTEXT);
    assert.equal(meta?.activeView?.compactionEntryId, compacted.id);
  } finally {
    await project.close();
    await rm(dir, { recursive: true, force: true });
  }
});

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

    const started = await project.workers.dispatch({
      description: "memw",
      prompt: "worker-turn-1",
    });
    const workerConv = await project.harness.conversation(
      started.conversationId as ConversationId,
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

    const workers = project.workers;
    await workers.message(started.id, "worker-turn-2");
    await waitFor(
      async () => (await workers.get(started.id)).status === "finished",
      "resumed Worker",
    );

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

    const item = await project.inbox.create({ kind: "failure", message: "Pending decision." });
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
    assert.ok(
      summaryText.includes(
        `<opening>\nActive Workers: none\nPending Inbox: ${item.id} (failure)\n</opening>\n</memory>`,
      ),
    );

    const totalUsage = await project.usage();
    assert.ok(totalUsage.models[`${faux.provider.id}/${MODEL_ID}`] !== undefined);
    assert.ok((totalUsage.models["dreamer-provider/dreamer-mini"]?.totalTokens ?? 0) >= 150);
  } finally {
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
