import assert from "node:assert/strict";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
  AssistantEntry,
  type Conversation,
  type ConversationId,
  type EntryRecord,
  type HarnessSettings,
  type Storage,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { AGENT_EXTENSIONS, type CodemodeHandleOptions } from "@eevee/agent";
import {
  CompactionUsageDoc,
  createProjectConfigCell,
  DailyUsageDoc,
  NOTICE_ENTRY_KIND,
  openProject,
  type ProjectConfigCell,
  type ProjectHandle,
  projectDailyUsage,
} from "../src/index.ts";

type ProjectFixture = {
  readonly dir: string;
  readonly faux: FauxProviderHandle;
  readonly storage: Storage;
  readonly config: ProjectConfigCell;
  readonly project: ProjectHandle;
};

type FixtureOptions = {
  readonly codemode?: CodemodeHandleOptions | false;
  readonly settings?: HarnessSettings;
  readonly storage?: Storage;
  readonly maxActiveWorkers?: number;
};

const MODEL_ID = "faux-1";

async function openFixture(options: FixtureOptions = {}): Promise<ProjectFixture> {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-codemode-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const storage = options.storage ?? new MemoryStorage();
  const config = createProjectConfigCell({
    workspaces: [dir],
    modelSlots: {
      router: { provider: faux.provider.id, modelId: MODEL_ID },
      worker: { provider: faux.provider.id, modelId: MODEL_ID },
    },
    ...(options.maxActiveWorkers === undefined
      ? {}
      : { limits: { maxActiveWorkers: options.maxActiveWorkers } }),
  });
  const project = await openProject(storage, {
    config,
    models: () => models,
    contextDirs: { globalDir: join(dir, "no-global-context") },
    ...(options.codemode === undefined ? {} : { codemode: options.codemode }),
    ...(options.settings === undefined ? {} : { settings: options.settings }),
  });
  return { dir, faux, storage, config, project };
}

async function closeFixture(fixture: ProjectFixture): Promise<void> {
  await fixture.project.close().catch(() => undefined);
  await rm(fixture.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function responses(brain: FauxResponseFactory, count = 40): FauxResponseFactory[] {
  return Array.from({ length: count }, () => brain);
}

function messageText(message: Message): string {
  if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") {
    return contentText(message.content);
  }
  return "";
}

function contextText(context: TranscriptContext): string {
  return JSON.stringify(context.messages);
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

async function toolResultEntries(
  conversation: Conversation,
  toolName: string,
): Promise<{ readonly isError: boolean; readonly text: string }[]> {
  const results: { readonly isError: boolean; readonly text: string }[] = [];
  for (const entry of await entries(conversation)) {
    const message = entry.model?.[0];
    if (message?.role !== "toolResult" || message.toolName !== toolName) continue;
    results.push({ isError: message.isError, text: messageText(message) });
  }
  return results;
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

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

test("Router codemode is limited to readonly tools while Worker codemode can write", async () => {
  const fixture = await openFixture({ codemode: { mode: "inline" } });
  try {
    await writeFile(join(fixture.dir, "note.txt"), "codemode roundtrip note");
    await writeFile(join(fixture.dir, "other.txt"), "other");

    const routerCode = [
      'const listing = await tools.ls({ path: "." });',
      'const content = await tools.read({ path: "note.txt" });',
      'let writeOutcome = "escaped";',
      "try {",
      '  await tools.write({ path: "router-escape.txt", content: "escape" });',
      "} catch (error) {",
      '  writeOutcome = "denied";',
      "}",
      'let bashOutcome = "escaped";',
      "try {",
      '  await tools.bash({ command: "echo escape" });',
      "} catch (error) {",
      '  bashOutcome = "denied";',
      "}",
      'return "entries=" + listing.entries.join(",") + "|read=" + content.trim() + "|write:" + ("write" in tools) + "/" + writeOutcome + "|bash:" + ("bash" in tools) + "/" + bashOutcome;',
    ].join("\n");
    const workerCode = [
      'await tools.write({ path: "worker-written.txt", content: "worker codemode write ok" });',
      'const content = await tools.read({ path: "worker-written.txt" });',
      'return "worker-write-read:" + content.trim();',
    ].join("\n");

    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("run-router-codemode")) {
          return fauxAssistantMessage([fauxToolCall("codemode", { code: routerCode })], {
            stopReason: "toolUse",
          });
        }
        if (text.includes("worker-codemode-task")) {
          return fauxAssistantMessage([fauxToolCall("codemode", { code: workerCode })], {
            stopReason: "toolUse",
          });
        }
        if (text.includes("worker codemode report done")) {
          return fauxAssistantMessage("router saw coder handoff");
        }
      }
      if (last?.role === "toolResult" && last.toolName === "codemode") {
        const serialized = contextText(context);
        if (serialized.includes("worker-codemode-task")) {
          return fauxAssistantMessage("worker codemode report done");
        }
        return fauxAssistantMessage("router codemode done");
      }
      throw new Error(`unexpected model context: ${contextText(context)}`);
    };
    fixture.faux.setResponses(responses(brain));

    await fixture.project.router.send("run-router-codemode");
    await fixture.project.root.waitForIdle(BACKGROUND_CONTEXT);

    const routerResults = await toolResultEntries(fixture.project.root, "codemode");
    assert.equal(routerResults.length, 1);
    const routerResult = routerResults[0];
    assert.ok(routerResult !== undefined);
    assert.equal(routerResult.isError, false);
    assert.ok(routerResult.text.includes("note.txt"));
    assert.ok(routerResult.text.includes("other.txt"));
    assert.ok(routerResult.text.includes("codemode roundtrip note"));
    assert.ok(routerResult.text.includes("write:false/denied"));
    assert.ok(routerResult.text.includes("bash:false/denied"));
    assert.equal(await pathExists(join(fixture.dir, "router-escape.txt")), false);

    const draft = await fixture.project.tickets.create({
      title: "coder",
      body: "worker-codemode-task",
    });
    const started = await fixture.project.tickets.start(draft.ticket.id);
    assert.ok(started.ticket.execution);

    await waitFor(async () => {
      const rootEntries = await entries(fixture.project.root);
      return (
        rootEntries.some((entry) => entry.kind === NOTICE_ENTRY_KIND) &&
        rootEntries.some((entry) => entryText(entry).includes("router saw coder handoff"))
      );
    }, "worker codemode handoff and router answer");

    assert.equal(await pathExists(join(fixture.dir, "worker-written.txt")), true);
    const workerConversation = await fixture.project.harness.conversation(
      started.ticket.execution.conversationId as ConversationId,
      BACKGROUND_CONTEXT,
    );
    assert.ok(workerConversation !== undefined);
    const workerResults = await toolResultEntries(workerConversation, "codemode");
    assert.equal(workerResults.length, 1);
    assert.equal(workerResults[0]?.isError, false);
    assert.ok(workerResults[0]?.text.includes("worker-write-read:worker codemode write ok"));
  } finally {
    await closeFixture(fixture);
  }
});

test("codemode extension is installed by default without a codemode option", async () => {
  const fixture = await openFixture();
  try {
    const agent = await fixture.project.root.agent(BACKGROUND_CONTEXT);
    assert.ok(
      agent.extensions.some((extension) => extension.name === AGENT_EXTENSIONS.codemode),
      "router agent must include eevee.codemode by default",
    );
    assert.ok(
      agent.tools.some((tool) => tool.name === "codemode"),
      "router agent must offer the codemode tool by default",
    );
  } finally {
    await closeFixture(fixture);
  }
});

test("worker cached-compaction usage persists in CompactionUsageDoc and project.usage()", async () => {
  const storage = new MemoryStorage();
  storage.close = () => Promise.resolve();
  const settings: HarnessSettings = {
    compaction: {
      enabled: true,
      keepRecentTokens: 20,
      reserveTokens: 1000,
      backgroundTokens: 0,
    },
  };
  const fixture = await openFixture({ codemode: { mode: "inline" }, settings, storage });
  const dir = fixture.dir;
  try {
    const pad = "detailed compaction context padding ".repeat(12);
    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("<kept-start>")) {
          return fauxAssistantMessage("## Goal\nVerify cached compaction usage accounting.");
        }
        if (text.includes("compaction-worker-task")) {
          return fauxAssistantMessage(
            [fauxToolCall("write", { path: "compaction.txt", content: `compaction body ${pad}` })],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("compaction worker final report")) {
          return fauxAssistantMessage("router saw compactor handoff");
        }
      }
      if (last?.role === "toolResult" && last.toolName === "write") {
        return fauxAssistantMessage(`compaction worker final report ${pad}`);
      }
      throw new Error(`unexpected model context: ${contextText(context)}`);
    };
    fixture.faux.setResponses(responses(brain));

    const draft = await fixture.project.tickets.create({
      title: "compactor",
      body: `compaction-worker-task ${pad}`,
    });
    const started = await fixture.project.tickets.start(draft.ticket.id);
    assert.ok(started.ticket.execution);

    await waitFor(
      async () =>
        (await entries(fixture.project.root)).some((entry) =>
          entryText(entry).includes("router saw compactor handoff"),
        ),
      "compactor handoff and router answer",
    );

    const workerConversation = await fixture.project.harness.conversation(
      started.ticket.execution.conversationId as ConversationId,
      BACKGROUND_CONTEXT,
    );
    assert.ok(workerConversation !== undefined);

    const key = `${fixture.faux.provider.id}/${MODEL_ID}`;
    const usageBefore = await fixture.project.usage();
    const beforeTokens = usageBefore.models[key]?.totalTokens ?? 0;
    assert.ok(beforeTokens > 0);
    const beforeCost = usageBefore.models[key]?.cost.total ?? 0;

    const compactTask = await workerConversation.compact(undefined, BACKGROUND_CONTEXT);
    const settled = await fixture.project.harness.waitForTask(compactTask, BACKGROUND_CONTEXT);
    assert.equal(settled.state.outcome.status, "completed");
    await workerConversation.waitForIdle(BACKGROUND_CONTEXT);

    const usageAfter = await fixture.project.usage();
    const recorded = (
      await fixture.project.harness.snapshot(CompactionUsageDoc, BACKGROUND_CONTEXT)
    )?.models[key];
    assert.ok(recorded !== undefined);
    assert.ok(recorded.totalTokens > 0);

    const afterTokens = usageAfter.models[key]?.totalTokens ?? 0;
    assert.equal(afterTokens - beforeTokens, recorded.totalTokens);
    const afterCost = usageAfter.models[key]?.cost.total ?? 0;
    assert.equal(afterCost - beforeCost, recorded.cost.total);

    await fixture.project.close();

    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses(responses(() => fauxAssistantMessage("idle")));
    const reopened = await openProject(storage, {
      config: createProjectConfigCell({
        workspaces: [dir],
        modelSlots: {
          router: { provider: faux.provider.id, modelId: MODEL_ID },
          worker: { provider: faux.provider.id, modelId: MODEL_ID },
        },
      }),
      models: () => models,
      contextDirs: { globalDir: join(dir, "no-global-context") },
      codemode: { mode: "inline" },
      settings,
    });
    try {
      const reopenedDoc = await reopened.harness.snapshot(CompactionUsageDoc, BACKGROUND_CONTEXT);
      assert.equal(reopenedDoc?.models[key]?.totalTokens, recorded.totalTokens);
      const reopenedUsage = await reopened.usage();
      assert.ok((reopenedUsage.models[key]?.totalTokens ?? 0) >= afterTokens);
    } finally {
      await reopened.close().catch(() => undefined);
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("changing workspaces in project config updates router cwd, rediscovery, and tickets.start default cwd", async () => {
  const fixture = await openFixture({ codemode: { mode: "inline" } });
  const dir2 = await mkdtemp(join(tmpdir(), "eevee-core-workspace-"));
  try {
    await writeFile(join(dir2, "AGENTS.md"), "dir2-workspace-instructions-marker");

    let firstSystem = "";
    let secondSystem = "";
    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      const serialized = contextText(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("second-prompt")) {
          secondSystem = serialized;
          return fauxAssistantMessage("second answer");
        }
        if (text.includes("first-prompt")) {
          firstSystem = serialized;
          return fauxAssistantMessage("first answer");
        }
        if (text.includes("mover-task")) {
          return fauxAssistantMessage("mover final report");
        }
        if (text.includes("mover final report")) {
          return fauxAssistantMessage("router saw mover handoff");
        }
      }
      throw new Error(`unexpected model context: ${serialized}`);
    };
    fixture.faux.setResponses(responses(brain));

    await fixture.project.router.send("first-prompt");
    await fixture.project.root.waitForIdle(BACKGROUND_CONTEXT);
    assert.ok(firstSystem.length > 0);
    assert.equal(firstSystem.includes("dir2-workspace-instructions-marker"), false);

    fixture.config.update((current) => ({ ...current, workspaces: [] }));
    await assert.rejects(fixture.project.configApplied(), RangeError);

    fixture.config.update((current) => ({ ...current, workspaces: [dir2] }));
    await fixture.project.configApplied();
    const agent = await fixture.project.root.agent(BACKGROUND_CONTEXT);
    assert.equal(agent.cwd, resolve(dir2));

    await fixture.project.router.send("second-prompt");
    await fixture.project.root.waitForIdle(BACKGROUND_CONTEXT);
    assert.ok(secondSystem.includes("dir2-workspace-instructions-marker"));

    const draft = await fixture.project.tickets.create({ title: "mover", body: "mover-task" });
    const started = await fixture.project.tickets.start(draft.ticket.id);
    assert.equal(started.ticket.execution?.cwd, resolve(dir2));
  } finally {
    await closeFixture(fixture);
    await rm(dir2, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("projectDailyUsage persists watermarks in DailyUsageDoc, scans only unseen entries across multi-page logs, and is idempotent under concurrency", async () => {
  const storage = new MemoryStorage();
  storage.close = () => Promise.resolve();
  const fixture = await openFixture({ codemode: false, storage, maxActiveWorkers: 0 });
  const dir = fixture.dir;

  const day1 = Date.UTC(2026, 3, 10, 12, 0, 0);
  const day2 = Date.UTC(2026, 3, 11, 15, 30, 0);
  const day3 = Date.UTC(2026, 3, 12, 8, 15, 0);

  const makeAssistant = (
    text: string,
    timestamp: number,
    tokens: {
      input: number;
      output: number;
      cacheRead?: number;
      cacheWrite?: number;
      cost: number;
    },
  ) => ({
    ...fauxAssistantMessage(text, { timestamp }),
    usage: {
      input: tokens.input,
      output: tokens.output,
      cacheRead: tokens.cacheRead ?? 0,
      cacheWrite: tokens.cacheWrite ?? 0,
      totalTokens:
        tokens.input + tokens.output + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0),
      cost: {
        input: tokens.cost,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: tokens.cost,
      },
    },
  });

  try {
    const draft = await fixture.project.tickets.create({ title: "Usage ticket" });
    const started = await fixture.project.tickets.start(draft.ticket.id);
    assert.ok(started.ticket.execution);
    const workerConvId = started.ticket.execution.conversationId as ConversationId;

    await fixture.project.harness.commit(async (tx) => {
      await tx.appendEntry(AssistantEntry, fixture.project.root.id, {
        model: [makeAssistant("r1", day1, { input: 100, output: 40, cacheRead: 10, cost: 0.01 })],
      });
      for (let i = 0; i < 520; i += 1) {
        await tx.appendEntry(AssistantEntry, workerConvId, {
          model: [makeAssistant(`w-${i}`, day2, { input: 2, output: 1, cost: 0.001 })],
        });
      }
    }, BACKGROUND_CONTEXT);

    const first = await fixture.project.dailyUsage();
    assert.equal(first.length, 2);
    assert.equal(first[0]?.date, "2026-04-10");
    assert.equal(first[0]?.totalTokens, 150);
    assert.equal(first[0]?.turns, 1);

    assert.equal(first[1]?.date, "2026-04-11");
    assert.equal(first[1]?.input, 1040);
    assert.equal(first[1]?.output, 520);
    assert.equal(first[1]?.totalTokens, 1560);
    assert.equal(first[1]?.turns, 520);

    const docAfterFirst = await fixture.project.harness.snapshot(DailyUsageDoc, BACKGROUND_CONTEXT);
    const rootCursor1 = docAfterFirst?.cursors[String(fixture.project.root.id)] ?? 0;
    const workerCursor1 = docAfterFirst?.cursors[String(workerConvId)] ?? 0;
    assert.ok(rootCursor1 > 0);
    assert.ok(workerCursor1 >= 520);

    const recordedMinEntryIds: { convId: number; minEntryId: number | undefined }[] = [];
    const countingHarness = new Proxy(fixture.project.harness, {
      get(target, prop) {
        if (prop === "conversation") {
          return async (
            id: Parameters<typeof target.conversation>[0],
            ctx: Parameters<typeof target.conversation>[1],
          ) => {
            const conv = await target.conversation(id, ctx);
            if (!conv) return undefined;
            return new Proxy(conv, {
              get(cTarget, cProp) {
                if (cProp === "entries") {
                  return async (
                    query: Parameters<typeof cTarget.entries>[0],
                    limit: Parameters<typeof cTarget.entries>[1],
                    cursor: Parameters<typeof cTarget.entries>[2],
                    eCtx: Parameters<typeof cTarget.entries>[3],
                  ) => {
                    if (cursor === undefined) {
                      recordedMinEntryIds.push({ convId: id, minEntryId: query.minEntryId });
                    }
                    return cTarget.entries(query, limit, cursor, eCtx);
                  };
                }
                const val = Reflect.get(cTarget, cProp, cTarget);
                return typeof val === "function" ? val.bind(cTarget) : val;
              },
            });
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const cached = await projectDailyUsage(
      countingHarness,
      fixture.project.root.id,
      BACKGROUND_CONTEXT,
    );
    assert.deepEqual(cached, first);
    assert.deepEqual(
      new Map(recordedMinEntryIds.map((r) => [r.convId, r.minEntryId])),
      new Map([
        [fixture.project.root.id, rootCursor1 + 1],
        [workerConvId, workerCursor1 + 1],
      ]),
    );

    await fixture.project.harness.commit(async (tx) => {
      await tx.appendEntry(AssistantEntry, fixture.project.root.id, {
        model: [makeAssistant("r2", day2, { input: 60, output: 40, cost: 0.02 })],
      });
      await tx.appendEntry(AssistantEntry, workerConvId, {
        model: [
          makeAssistant("w-next", day3, { input: 300, output: 100, cacheWrite: 50, cost: 0.05 }),
        ],
      });
    }, BACKGROUND_CONTEXT);

    const concurrentResults = await Promise.all([
      fixture.project.dailyUsage(),
      fixture.project.dailyUsage(),
      fixture.project.dailyUsage(),
      fixture.project.dailyUsage(),
    ]);

    for (const buckets of concurrentResults) {
      assert.equal(buckets.length, 3);
      assert.equal(buckets[0]?.date, "2026-04-10");
      assert.equal(buckets[0]?.totalTokens, 150);
      assert.equal(buckets[1]?.date, "2026-04-11");
      assert.equal(buckets[1]?.totalTokens, 1660);
      assert.equal(buckets[1]?.turns, 521);
      assert.equal(buckets[2]?.date, "2026-04-12");
      assert.equal(buckets[2]?.totalTokens, 450);
      assert.equal(buckets[2]?.turns, 1);
    }

    await fixture.project.close();
    const faux2 = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models2 = createModels();
    models2.setProvider(faux2.provider);
    faux2.setResponses(responses(() => fauxAssistantMessage("idle")));
    const reopened = await openProject(storage, {
      config: createProjectConfigCell({
        workspaces: [dir],
        modelSlots: {
          router: { provider: faux2.provider.id, modelId: MODEL_ID },
          worker: { provider: faux2.provider.id, modelId: MODEL_ID },
        },
        limits: { maxActiveWorkers: 0 },
      }),
      models: () => models2,
      codemode: false,
      contextDirs: { globalDir: join(dir, "no-global-context") },
    });
    try {
      const afterReopen = await reopened.dailyUsage();
      assert.deepEqual(afterReopen, concurrentResults[0]);
    } finally {
      await reopened.close();
    }
  } finally {
    await fixture.project.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
