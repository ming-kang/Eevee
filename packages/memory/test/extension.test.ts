import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type AssistantMessage,
  contentText,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
  type SimpleStreamOptions,
  type SystemMessage,
  type ToolResultMessage,
  type TranscriptContext,
  type UserMessage,
} from "@earendil-works/pi-ai";
import {
  type CommitPublication,
  CompactionEntry,
  type Conversation,
  type ConversationId,
  createRegistry,
  defineExtension,
  defineTool,
  type EntryRecord,
  Harness,
  type HarnessSettings,
  MemoryStorage,
  type NestedToolExecutionResult,
  UserEntry,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import {
  CURRENT_EXTRACTOR_VERSION,
  clipMiddle,
  createMemoryExtension,
  Dreamer,
  ENTRY_PAGE,
  type EntryPager,
  ingestEntries,
  leafOf,
  leafSpan,
  MEMORY_EXTENSION,
  type MemoryBinding,
  MemoryMetaDoc,
  type MemorySearchToolDetails,
  MemoryStore,
  type MemoryZoomToolDetails,
  PENDING_LINE,
  type RecallBudget,
  type Summarize,
  type SummaryTask,
  sourceOf,
} from "../src/index.ts";
import { LeafProjector } from "../src/leaf.ts";

type CapturedCall = {
  readonly messages: readonly Message[];
  readonly options: SimpleStreamOptions | undefined;
};

async function submitAndWait(conversation: Conversation, content: string): Promise<void> {
  const submission = await conversation.submit({ type: "input", content }, BACKGROUND_CONTEXT);
  await submission.wait(BACKGROUND_CONTEXT);
}

async function compactionEntries(conversation: Conversation): Promise<EntryRecord[]> {
  const page = await conversation.entries(
    { order: "ascending" },
    500,
    undefined,
    BACKGROUND_CONTEXT,
  );
  return page.items.filter((entry) => CompactionEntry.is(entry));
}

function entryText(entry: EntryRecord): string {
  return (entry.model ?? [])
    .filter((message): message is UserMessage => message.role === "user")
    .map((message) => contentText(message.content))
    .join("\n");
}

function memoryLines(summary: string): string[] {
  const match = /(?:^|\n)<memory>\n([\s\S]*?)\n<\/memory>(?:\n|$)/.exec(summary);
  assert.ok(match, `Expected <memory> block in summary:\n${summary}`);
  return (match[1] ?? "").split("\n").filter(Boolean);
}

function isNativeCompaction(messages: readonly Message[]): boolean {
  const first = messages[0];
  const last = messages.at(-1);
  return (
    first?.role === "system" &&
    typeof first.content === "string" &&
    first.content.includes("context summarization assistant") &&
    last?.role === "user" &&
    contentText(last.content).includes("<conversation>")
  );
}

function pagerFor(conversation: Conversation): EntryPager {
  return (minEntryId, cursor, ctx) =>
    conversation.entries(
      { ...(minEntryId === undefined ? {} : { minEntryId }), order: "ascending" },
      ENTRY_PAGE,
      cursor,
      ctx,
    );
}

const deterministicSummarizer: Summarize = async (task) => ({
  text:
    task.input.length === 2
      ? `merged(${task.input[0]?.slice(0, 32) ?? ""} | ${task.input[1]?.slice(0, 32) ?? ""})`
      : `sum(${task.input[0]?.slice(0, 48) ?? ""})`,
});

async function createMemoryHarness(options: {
  bindings: Map<ConversationId, MemoryBinding>;
  settings?: HarnessSettings;
  extraExtensions?: readonly ReturnType<typeof defineExtension>[];
}) {
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const memoryExt = createMemoryExtension({
    resolve: (id) => options.bindings.get(id),
  });
  assert.equal(memoryExt.name, MEMORY_EXTENSION);
  registry.install(memoryExt);
  for (const ext of options.extraExtensions ?? []) {
    registry.install(ext);
  }
  const harness = await Harness.open(
    new MemoryStorage(),
    {
      models,
      registry,
      ...(options.settings === undefined ? {} : { settings: options.settings }),
    },
    BACKGROUND_CONTEXT,
  );
  return { harness, faux, memoryExt };
}

test("compaction replaces old turns with a <memory> forest view and supports zoom(id, n?) drill-down and search", async () => {
  const bindings = new Map<ConversationId, MemoryBinding>();
  const nestedResults: NestedToolExecutionResult[] = [];
  const probeExt = defineExtension({
    name: "test.probe",
    tools: [
      defineTool({
        name: "probe_memory",
        description: "Invoke memory tools as nested calls to inspect structuredOutput.",
        parameters: obj({ query: str() }),
        async execute(args, api, context) {
          nestedResults.push(
            await api.executeTool("memory", { action: "zoom", id: 0, n: 4 }, context),
          );
          nestedResults.push(await api.executeTool("memory", { action: "zoom", id: 0 }, context));
          nestedResults.push(
            await api.executeTool(
              "memory",
              { action: "search", query: args.query, limit: 1 },
              context,
            ),
          );
          return { output: [{ type: "text", text: "probe done" }] };
        },
      }),
    ],
  });

  const calls: CapturedCall[] = [];
  const capture =
    (response: AssistantMessage) => (context: TranscriptContext, options?: SimpleStreamOptions) => {
      calls.push({ messages: [...context.messages], options });
      return response;
    };

  const { harness, faux, memoryExt } = await createMemoryHarness({
    bindings,
    extraExtensions: [probeExt],
    settings: {
      compaction: {
        enabled: true,
        keepRecentTokens: 20,
        reserveTokens: 1000,
        backgroundTokens: 0,
      },
    },
  });

  let dreamer: Dreamer | undefined;
  try {
    const conv = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: faux.provider.id, modelId: "faux-1" },
          extensions: [memoryExt, probeExt],
        },
      },
      BACKGROUND_CONTEXT,
    );
    const store = await MemoryStore.open(harness, conv.id, BACKGROUND_CONTEXT);
    dreamer = new Dreamer({
      store,
      pager: pagerFor(conv),
      summarizer: () => deterministicSummarizer,
      harness,
      context: BACKGROUND_CONTEXT,
    });
    const budget: RecallBudget = {
      compaction: null,
      view: { min: 45, max: 65 },
    };
    bindings.set(conv.id, {
      store,
      budget: () => budget,
      sync: (ctx) => dreamer?.sync(ctx) ?? Promise.resolve(),
    });

    faux.setResponses([
      capture(fauxAssistantMessage("Alpha secret token is ORION-42 in module alpha.")),
      capture(fauxAssistantMessage("Beta uses ORION-42 too for verification.")),
      capture(fauxAssistantMessage("Gamma discusses caching strategy in detail.")),
      capture(fauxAssistantMessage("Delta stays in the recent kept tail verbatim.")),
    ]);

    await submitAndWait(conv, "Turn 0: establish ORION-42 for alpha pipeline.");
    await submitAndWait(conv, "Turn 1: reuse ORION-42 in beta pipeline.");
    await submitAndWait(conv, "Turn 2: discuss gamma caching details.");
    await submitAndWait(conv, "Turn 3: recent question kept verbatim.");

    await dreamer.sync();
    await dreamer.idle();
    assert.ok(store.node({ start: 0, size: 4 }), "4-leaf node 0+4 must be built");

    const compactTask = await conv.compact(undefined, BACKGROUND_CONTEXT);
    const settled = await harness.waitForTask(compactTask, BACKGROUND_CONTEXT);
    assert.equal(settled.state.outcome.status, "completed");
    await conv.waitForIdle(BACKGROUND_CONTEXT);

    const summaries = await compactionEntries(conv);
    assert.equal(summaries.length, 1);
    const summaryText = entryText(summaries[0] as EntryRecord);
    const lines = memoryLines(summaryText);
    assert.ok(lines.length > 0);
    assert.ok(lines[0]?.startsWith("0+4|"), `Expected folded 0+4 line, got: ${lines.join("\n")}`);

    const leafCountBeforeLookups = store.leafCount();

    faux.setResponses([
      capture(
        fauxAssistantMessage(
          [
            fauxToolCall("memory", { action: "zoom", id: 0, n: 4 }),
            fauxToolCall("memory", { action: "zoom", id: 0, n: 2 }),
            fauxToolCall("memory", { action: "zoom", id: 0 }),
            fauxToolCall("memory", { action: "zoom", id: 1, n: 2 }),
            fauxToolCall("memory", { action: "search", query: "orion-42 alpha", limit: 1 }),
            fauxToolCall("memory", { action: "search", query: "ORION-42", limit: 2 }),
          ],
          { stopReason: "toolUse" },
        ),
      ),
      capture(
        fauxAssistantMessage(
          [
            fauxToolCall("memory", { action: "search", query: "ORION-42", before: 2, limit: 2 }),
            fauxToolCall("probe_memory", { query: "ORION-42" }),
          ],
          { stopReason: "toolUse" },
        ),
      ),
      capture(fauxAssistantMessage("Found ORION-42 in the earliest turn.")),
    ]);

    await submitAndWait(conv, "Look up ORION-42 from memory.");
    await dreamer.sync();
    await dreamer.idle();

    const postCompactCall = calls[4];
    assert.ok(postCompactCall);
    const sysMessage = postCompactCall.messages[0] as SystemMessage;
    assert.equal(sysMessage.role, "system");
    assert.ok(sysMessage.sections?.memory?.includes('memory(action="zoom")'));
    assert.ok(sysMessage.sections?.memory?.includes('memory(action="search")'));
    assert.ok(
      postCompactCall.messages.some(
        (m) => m.role === "user" && contentText(m.content).includes("<memory>"),
      ),
    );
    assert.equal(
      postCompactCall.messages.some(
        (m) =>
          m.role === "user" &&
          contentText(m.content) === "Turn 0: establish ORION-42 for alpha pipeline.",
      ),
      false,
    );

    const afterToolsCall = calls[5];
    assert.ok(afterToolsCall);
    const toolResults = afterToolsCall.messages.filter(
      (message): message is ToolResultMessage => message.role === "toolResult",
    );
    const resultTexts = toolResults.map((r) => ({
      name: r.toolName,
      isError: r.isError,
      text: contentText(r.content),
    }));

    assert.equal(resultTexts[0]?.isError, false);
    assert.ok(resultTexts[0]?.text.includes("0+2|"));
    assert.ok(resultTexts[0]?.text.includes("2+2|"));

    assert.equal(resultTexts[1]?.isError, false);
    assert.ok(resultTexts[1]?.text.includes("0+1|"));
    assert.ok(resultTexts[1]?.text.includes("1+1|"));

    assert.equal(resultTexts[2]?.isError, false);
    assert.ok(resultTexts[2]?.text.includes("Turn 0: establish ORION-42 for alpha pipeline."));

    assert.equal(resultTexts[3]?.isError, true, "unaligned zoom(1, 2) must be an error");

    assert.equal(resultTexts[4]?.isError, false);
    assert.ok(resultTexts[4]?.text.includes("ORION-42"));

    assert.equal(resultTexts[5]?.isError, false);
    assert.ok(
      resultTexts[5]?.text.includes(
        'More hits may remain: narrow the query, raise limit, or search again with order="relevance", snapshot=',
      ),
      `Expected ranked paging hint in:\n${resultTexts[5]?.text}`,
    );
    assert.ok(resultTexts[5]?.text.includes("offset=2"), resultTexts[5]?.text);

    assert.equal(nestedResults.length, 3);
    const [branchProbe, leafProbe, searchProbe] = nestedResults;
    assert.ok(branchProbe && leafProbe && searchProbe);

    assert.equal(branchProbe.isError, false);
    const branchStructured = branchProbe.structuredOutput as {
      kind: string;
      id: number;
      n: number;
      children: unknown[];
    };
    assert.equal(branchStructured.kind, "branch");
    assert.equal(branchStructured.children.length, 2);

    assert.equal(leafProbe.isError, false);
    const leafStructured = leafProbe.structuredOutput as {
      kind: string;
      id: number;
      n: number;
      text: string;
      offset: number;
      length: number;
      total: number;
    };
    assert.equal(leafStructured.kind, "leaf");
    assert.equal(leafStructured.id, 0);
    assert.equal(leafStructured.n, 1);
    assert.equal(leafStructured.text, "Turn 0: establish ORION-42 for alpha pipeline.");
    assert.equal(leafStructured.offset, 0);
    assert.equal(leafStructured.length, leafStructured.text.length);
    assert.equal(leafStructured.total, leafStructured.text.length);

    assert.equal(searchProbe.isError, false);
    const searchStructured = searchProbe.structuredOutput as {
      query: string;
      order: string;
      hits: { id: number; matches: { term: string; offset: number; length: number }[] }[];
      more?: true;
      snapshot?: number;
      nextOffset?: number;
      nextBefore?: number;
    };
    assert.equal(searchStructured.query, "ORION-42");
    assert.equal(searchStructured.order, "relevance");
    assert.equal(searchStructured.hits.length, 1);
    assert.equal(searchStructured.more, true);
    assert.equal(searchStructured.nextOffset, 1);
    assert.equal(typeof searchStructured.snapshot, "number");
    assert.equal(searchStructured.nextBefore, undefined);
    assert.ok((searchStructured.hits[0]?.matches.length ?? 0) > 0);

    const addedLeaves = [];
    for (let i = leafCountBeforeLookups; i < store.leafCount(); i++) {
      addedLeaves.push(store.leaf(i));
    }
    assert.equal(
      addedLeaves.some((leaf) =>
        leaf?.fields?.some(
          (field) => field.tool === "memory" || field.tool === "search" || field.tool === "zoom",
        ),
      ),
      false,
    );
    assert.ok(
      addedLeaves.some((leaf) => leaf?.fields?.some((field) => field.tool === "probe_memory")),
      "probe_memory round must be grouped while memory lookups are excluded",
    );
  } finally {
    await dreamer?.close();
    await harness.close(BACKGROUND_CONTEXT);
  }
});

test("sequential compactions persist the active view only after committing the compaction entry", async () => {
  const bindings = new Map<ConversationId, MemoryBinding>();
  const { harness, faux, memoryExt } = await createMemoryHarness({
    bindings,
    settings: {
      compaction: {
        enabled: true,
        keepRecentTokens: 15,
        reserveTokens: 1000,
        backgroundTokens: 0,
      },
    },
  });

  const compactionPublications: CommitPublication[] = [];
  let recording = false;
  const obs = harness.observeCommits({
    advance: (pub) => {
      if (recording) compactionPublications.push(pub);
    },
    end: () => {},
  });

  let dreamer: Dreamer | undefined;
  try {
    const conv = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: faux.provider.id, modelId: "faux-1" },
          extensions: [memoryExt],
        },
      },
      BACKGROUND_CONTEXT,
    );
    const store = await MemoryStore.open(harness, conv.id, BACKGROUND_CONTEXT);
    dreamer = new Dreamer({
      store,
      pager: pagerFor(conv),
      summarizer: () => deterministicSummarizer,
      harness,
      context: BACKGROUND_CONTEXT,
    });
    const budget: RecallBudget = {
      compaction: null,
      view: { min: 220, max: 270 },
    };
    bindings.set(conv.id, {
      store,
      budget: () => budget,
      sync: (ctx) => dreamer?.sync(ctx) ?? Promise.resolve(),
      opening: async () => "Current opening context for router.",
    });

    const pad = "context detail token padding ".repeat(5);
    const responses = Array.from({ length: 10 }, (_, i) =>
      fauxAssistantMessage(`Assistant reply ${i}: ${pad}`),
    );
    faux.setResponses(responses);

    for (let i = 0; i < 7; i++) {
      await submitAndWait(conv, `User turn ${i}: ${pad}`);
    }
    await dreamer.sync();
    await dreamer.idle();

    recording = true;
    const c1 = await conv.compact(undefined, BACKGROUND_CONTEXT);
    await harness.waitForTask(c1, BACKGROUND_CONTEXT);
    await conv.waitForIdle(BACKGROUND_CONTEXT);
    recording = false;

    await dreamer.sync();
    const firstSummary = (await compactionEntries(conv))[0];
    assert.ok(firstSummary);
    const firstView = (await harness.snapshot(MemoryMetaDoc, conv.id, BACKGROUND_CONTEXT))
      ?.activeView;
    assert.ok(firstView);
    assert.equal(firstView.compactionEntryId, firstSummary.id);
    assert.equal(firstView.firstKeptEntryId, firstSummary.head);
    assert.equal(firstView.extractorVersion, CURRENT_EXTRACTOR_VERSION);
    assert.ok(
      compactionPublications.some((pub) =>
        pub.changes.some(
          (change) => change.type === "entry" && change.value.id === firstView.compactionEntryId,
        ),
      ),
    );

    for (let i = 7; i < 10; i++) {
      await submitAndWait(conv, `User turn ${i}: ${pad}`);
    }
    await dreamer.sync();
    await dreamer.idle();

    const c2 = await conv.compact(undefined, BACKGROUND_CONTEXT);
    await harness.waitForTask(c2, BACKGROUND_CONTEXT);
    await conv.waitForIdle(BACKGROUND_CONTEXT);

    const summaries = await compactionEntries(conv);
    assert.equal(summaries.length, 2);
    const text1 = entryText(summaries[0] as EntryRecord);
    const text2 = entryText(summaries[1] as EntryRecord);
    assert.ok(text1.includes("Current opening context for router."));
    assert.ok(text2.includes("Current opening context for router."));

    const lines1 = memoryLines(text1);
    const lines2 = memoryLines(text2);

    assert.ok(lines1.length >= 2, `Expected multiple lines in view 1, got:\n${lines1.join("\n")}`);
    assert.ok(lines2.length >= 2, `Expected multiple lines in view 2, got:\n${lines2.join("\n")}`);
    assert.notDeepEqual(lines2, lines1, "Second compaction should cover additional turns");
    assert.deepEqual(
      lines2.slice(0, 2),
      lines1.slice(0, 2),
      `Expected prefix lines to stay verbatim.\nView 1:\n${lines1.join("\n")}\nView 2:\n${lines2.join("\n")}`,
    );
    await dreamer.sync();
    const reopened = await MemoryStore.open(harness, conv.id, BACKGROUND_CONTEXT);
    assert.equal(reopened.activeView()?.compactionEntryId, summaries[1]?.id);
    assert.deepEqual(
      reopened.activeView()?.spans.map(({ start, size }) => `${start}+${size}`),
      lines2.filter((line) => line.includes("|")).map((line) => line.split("|")[0]),
    );
    assert.ok(reopened.activeView()?.spans.every((span) => span.fromEntryId && span.toEntryId));
    await harness.commit(async (tx) => {
      for (let i = 0; i < 101; i++) {
        await tx.appendEntry(conv.id, {
          kind: UserEntry.kind,
          model: [{ role: "user", content: `New message ${i}`, timestamp: Date.now() }],
        });
      }
    }, BACKGROUND_CONTEXT);
    await ingestEntries(reopened, pagerFor(conv), BACKGROUND_CONTEXT);
    assert.deepEqual(reopened.activeSpans(), reopened.activeView()?.spans);
    const latest = summaries[1];
    assert.ok(latest?.model);
    assert.deepEqual(
      reopened.activeSpans({
        ...latest,
        model: [{ role: "user", content: "No memory prose here.", timestamp: Date.now() }],
      }),
      reopened.activeView()?.spans,
    );
  } finally {
    obs.detach();
    await dreamer?.close();
    await harness.close(BACKGROUND_CONTEXT);
  }
});

test("unattached conversations hide memory prompt, fail memory tools, and fall back to native compaction", async () => {
  const bindings = new Map<ConversationId, MemoryBinding>();
  const calls: CapturedCall[] = [];
  const capture =
    (response: AssistantMessage) => (context: TranscriptContext, options?: SimpleStreamOptions) => {
      calls.push({ messages: [...context.messages], options });
      return response;
    };

  const { harness, faux, memoryExt } = await createMemoryHarness({
    bindings,
    settings: {
      compaction: {
        enabled: true,
        keepRecentTokens: 15,
        reserveTokens: 1000,
        backgroundTokens: 0,
      },
      retry: { enabled: false },
    },
  });
  try {
    const unattached = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: faux.provider.id, modelId: "faux-1" },
          extensions: [memoryExt],
        },
      },
      BACKGROUND_CONTEXT,
    );

    faux.setResponses([
      capture(
        fauxAssistantMessage(
          [
            fauxToolCall("memory", { action: "zoom", id: 0, n: 1 }),
            fauxToolCall("memory", { action: "search", query: "anything" }),
          ],
          { stopReason: "toolUse" },
        ),
      ),
      capture(fauxAssistantMessage("Acknowledged memory is unavailable.")),
      capture(fauxAssistantMessage("Second turn response kept verbatim.")),
      capture(fauxAssistantMessage("## Goal\nNative compaction summary.")),
    ]);

    await submitAndWait(unattached, "Try calling memory tools without a binding.");
    await submitAndWait(unattached, "Second turn before compaction.");

    const firstSys = calls[0]?.messages[0] as SystemMessage;
    assert.equal(firstSys.sections?.memory, undefined);

    const results = (calls[1]?.messages ?? []).filter(
      (message): message is ToolResultMessage => message.role === "toolResult",
    );
    assert.equal(results.length, 2);
    assert.equal(results[0]?.isError, true);
    assert.equal(results[1]?.isError, true);

    const taskId = await unattached.compact(undefined, BACKGROUND_CONTEXT);
    await harness.waitForTask(taskId, BACKGROUND_CONTEXT);
    await unattached.waitForIdle(BACKGROUND_CONTEXT);

    const nativeCall = calls.at(-1);
    assert.ok(nativeCall);
    assert.equal(nativeCall.options?.cacheRetention, "none");
    assert.equal(isNativeCompaction(nativeCall.messages), true);

    const summaries = await compactionEntries(unattached);
    assert.equal(summaries.length, 1);
    assert.ok(entryText(summaries[0] as EntryRecord).includes("Native compaction summary."));
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});

test("memory compaction keeps an oversized forest view as pending spans instead of falling back to native compaction", async () => {
  const bindings = new Map<ConversationId, MemoryBinding>();
  const calls: CapturedCall[] = [];
  const capture =
    (response: AssistantMessage) => (context: TranscriptContext, options?: SimpleStreamOptions) => {
      calls.push({ messages: [...context.messages], options });
      return response;
    };

  const { harness, faux, memoryExt } = await createMemoryHarness({
    bindings,
    settings: {
      compaction: {
        enabled: true,
        keepRecentTokens: 15,
        reserveTokens: 1000,
        backgroundTokens: 0,
      },
      retry: { enabled: false },
    },
  });
  try {
    const conv = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: faux.provider.id, modelId: "faux-1" },
          extensions: [memoryExt],
        },
      },
      BACKGROUND_CONTEXT,
    );
    const store = await MemoryStore.open(harness, conv.id, BACKGROUND_CONTEXT);
    bindings.set(conv.id, {
      store,
      budget: () => ({ compaction: null, view: { min: 2, max: 4 } }),
    });

    faux.setResponses([
      capture(fauxAssistantMessage("Long response overflowing tiny view budget ".repeat(15))),
      capture(fauxAssistantMessage("Second turn response kept verbatim.")),
    ]);

    await submitAndWait(conv, "First long prompt ".repeat(15));
    await submitAndWait(conv, "Second prompt kept verbatim.");
    assert.equal(store.leafCount(), 0, "no sync bound: beforeCompact must ingestEntries");

    const taskId = await conv.compact(undefined, BACKGROUND_CONTEXT);
    await harness.waitForTask(taskId, BACKGROUND_CONTEXT);
    await conv.waitForIdle(BACKGROUND_CONTEXT);

    assert.equal(calls.length, 2, "oversized view must not trigger a native compaction call");
    assert.equal(isNativeCompaction(calls.at(-1)?.messages ?? []), false);
    const summaries = await compactionEntries(conv);
    assert.equal(summaries.length, 1);
    const summaryText = entryText(summaries[0] as EntryRecord);
    assert.ok(summaryText.includes("<memory>"), summaryText);
    assert.ok(summaryText.includes(PENDING_LINE), summaryText);
    assert.ok(store.leafCount() > 0, "beforeCompact ingested entries when no sync was bound");
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});

test("memory compaction uses binding.sync instead of ingestEntries when sync is present", async () => {
  const bindings = new Map<ConversationId, MemoryBinding>();
  const calls: CapturedCall[] = [];
  const capture =
    (response: AssistantMessage) => (context: TranscriptContext, options?: SimpleStreamOptions) => {
      calls.push({ messages: [...context.messages], options });
      return response;
    };

  const { harness, faux, memoryExt } = await createMemoryHarness({
    bindings,
    settings: {
      compaction: {
        enabled: true,
        keepRecentTokens: 15,
        reserveTokens: 1000,
        backgroundTokens: 0,
      },
      retry: { enabled: false },
    },
  });
  try {
    const conv = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: faux.provider.id, modelId: "faux-1" },
          extensions: [memoryExt],
        },
      },
      BACKGROUND_CONTEXT,
    );
    const store = await MemoryStore.open(harness, conv.id, BACKGROUND_CONTEXT);
    let syncCalls = 0;
    bindings.set(conv.id, {
      store,
      budget: () => ({ compaction: null, view: { min: 100, max: 200 } }),
      sync: async () => {
        syncCalls++;
      },
    });

    faux.setResponses([
      capture(fauxAssistantMessage("First response kept for native fallback test.")),
      capture(fauxAssistantMessage("Second turn response kept verbatim.")),
      capture(fauxAssistantMessage("## Goal\nNative fallback when sync ingests nothing.")),
    ]);

    await submitAndWait(conv, "First prompt for sync fallback test.");
    await submitAndWait(conv, "Second prompt kept verbatim.");

    const taskId = await conv.compact(undefined, BACKGROUND_CONTEXT);
    await harness.waitForTask(taskId, BACKGROUND_CONTEXT);
    await conv.waitForIdle(BACKGROUND_CONTEXT);

    assert.ok(syncCalls >= 1, "beforeCompact must call binding.sync");
    assert.equal(store.leafCount(), 0, "beforeCompact must not also call ingestEntries");
    const nativeCall = calls.at(-1);
    assert.ok(nativeCall);
    assert.equal(isNativeCompaction(nativeCall.messages), true);
    const summaries = await compactionEntries(conv);
    assert.equal(summaries.length, 1);
    assert.ok(
      entryText(summaries[0] as EntryRecord).includes("Native fallback when sync ingests nothing."),
    );
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});

test("large toolResult preserves middle content for leafOf and search; a turn zoom lists its calls and pages one call's output to the middle while Dreamer clips summarizer input to SOURCE_CHARS", async () => {
  const bindings = new Map<ConversationId, MemoryBinding>();
  const toolMiddleToken = "UNIQUE_MIDDLE_TOOL_TOKEN_7741";
  const userMiddleToken = "UNIQUE_MIDDLE_USER_TOKEN_9912";
  const largeToolOutput = `${"A".repeat(25_000)} ${toolMiddleToken} ${"B".repeat(25_000)}`;
  const largeUserPrompt = `${"U".repeat(35_000)} ${userMiddleToken} ${"V".repeat(35_000)}`;
  assert.ok(largeToolOutput.length > 40_000);
  assert.ok(largeUserPrompt.length > 60_000);

  let zoomToolResult: NestedToolExecutionResult | undefined;
  let zoomToolPage2Result: NestedToolExecutionResult | undefined;
  let zoomToolMiddleResult: NestedToolExecutionResult | undefined;
  let zoomUserResult: NestedToolExecutionResult | undefined;
  let zoomUserMiddleResult: NestedToolExecutionResult | undefined;
  let toolLeafIndex = -1;
  let userLeafIndex = -1;

  const toolExt = defineExtension({
    name: "test.large-tool",
    tools: [
      defineTool({
        name: "dump_large_output",
        description: "Return a > 40,000-char tool output with a token in the middle.",
        parameters: obj({}),
        async execute() {
          return { output: [{ type: "text", text: largeToolOutput }] };
        },
      }),
      defineTool({
        name: "probe_zoom_large",
        description: "Invoke zoom(id, 1) on the large toolResult and user leaves.",
        parameters: obj({}),
        async execute(_args, api, context) {
          zoomToolResult = await api.executeTool(
            "memory",
            { action: "zoom", id: toolLeafIndex, n: 1, call: 1 },
            context,
          );
          const firstTool = zoomToolResult.structuredOutput as { nextOffset?: number };
          zoomToolPage2Result = await api.executeTool(
            "memory",
            {
              action: "zoom",
              id: toolLeafIndex,
              call: 1,
              field: "output",
              offset: firstTool.nextOffset ?? 8_000,
              length: 8_000,
            },
            context,
          );
          zoomToolMiddleResult = await api.executeTool(
            "memory",
            {
              action: "zoom",
              id: toolLeafIndex,
              call: 1,
              offset: largeToolOutput.indexOf(toolMiddleToken) - 100,
              length: 1_000,
            },
            context,
          );
          zoomUserResult = await api.executeTool(
            "memory",
            { action: "zoom", id: userLeafIndex, n: 1 },
            context,
          );
          zoomUserMiddleResult = await api.executeTool(
            "memory",
            {
              action: "zoom",
              id: userLeafIndex,
              n: 1,
              offset: largeUserPrompt.indexOf(userMiddleToken) - 50,
              length: 500,
            },
            context,
          );
          return { output: [{ type: "text", text: "probed" }] };
        },
      }),
    ],
  });

  const { harness, faux, memoryExt } = await createMemoryHarness({
    bindings,
    extraExtensions: [toolExt],
  });

  let dreamer: Dreamer | undefined;
  try {
    const conv = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: faux.provider.id, modelId: "faux-1" },
          extensions: [memoryExt, toolExt],
        },
      },
      BACKGROUND_CONTEXT,
    );
    const store = await MemoryStore.open(harness, conv.id, BACKGROUND_CONTEXT);
    const capturedTasks: SummaryTask[] = [];
    dreamer = new Dreamer({
      store,
      pager: pagerFor(conv),
      summarizer: () => async (task) => {
        capturedTasks.push(task);
        return { text: `sum(${task.input[0]?.slice(0, 32) ?? ""})` };
      },
      harness,
      context: BACKGROUND_CONTEXT,
    });
    bindings.set(conv.id, {
      store,
      budget: () => ({ compaction: null, view: { min: 100, max: 200 } }),
      sync: (ctx) => dreamer?.sync(ctx) ?? Promise.resolve(),
      history: pagerFor(conv),
    });

    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("dump_large_output", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("Captured the large tool output."),
    ]);

    await submitAndWait(conv, largeUserPrompt);
    await dreamer.sync();
    await dreamer.idle();

    const entriesPage = await conv.entries(
      { order: "ascending" },
      100,
      undefined,
      BACKGROUND_CONTEXT,
    );
    const toolEntry = entriesPage.items.find((entry) =>
      (entry.model ?? []).some(
        (message) => message.role === "toolResult" && message.toolName === "dump_large_output",
      ),
    );
    assert.ok(toolEntry, "expected dump_large_output toolResult entry");

    assert.equal(leafOf(toolEntry), undefined);
    const callEntry = entriesPage.items.find((entry) =>
      (entry.model ?? []).some(
        (message) =>
          message.role === "assistant" &&
          message.content.some(
            (part) => part.type === "toolCall" && part.name === "dump_large_output",
          ),
      ),
    );
    assert.ok(callEntry, "expected dump_large_output assistant entry");
    const rawProjector = new LeafProjector();
    assert.deepEqual(rawProjector.extract(callEntry), []);
    const [rawToolLeaf] = rawProjector.extract(toolEntry);
    assert.ok(rawToolLeaf);
    assert.equal(rawToolLeaf.kind, "assistant");
    assert.equal(rawToolLeaf.entry, callEntry.id);
    assert.deepEqual(rawToolLeaf.results, [toolEntry.id]);
    assert.equal(rawToolLeaf.text, `dump_large_output {}: ${largeToolOutput}`);
    assert.ok(rawToolLeaf.text.includes(toolMiddleToken));
    assert.ok(
      rawToolLeaf.fields?.some(
        (field) =>
          field.field === "output" &&
          field.entry === toolEntry.id &&
          field.tool === "dump_large_output" &&
          field.text === largeToolOutput,
      ),
    );

    const toolHits = store.search({ query: toolMiddleToken, limit: 10 });
    assert.equal(toolHits.length, 1);
    assert.equal(toolHits[0]?.kind, "assistant");
    assert.ok(toolHits[0]?.snippet.includes(toolMiddleToken));
    toolLeafIndex = toolHits[0]?.index ?? -1;
    assert.ok(toolLeafIndex >= 0);
    const storedToolLeaf = store.leaf(toolLeafIndex);
    assert.ok(storedToolLeaf);
    assert.equal(storedToolLeaf.kind, "assistant");
    assert.equal(storedToolLeaf.entry, rawToolLeaf.entry);
    assert.deepEqual(storedToolLeaf.results, [toolEntry.id]);
    assert.equal(storedToolLeaf.text, `dump_large_output {}: ${largeToolOutput}`);
    assert.ok(storedToolLeaf.source?.includes("dump_large_output"));
    assert.equal(storedToolLeaf.source?.includes(toolMiddleToken), false);
    assert.ok((storedToolLeaf.source?.length ?? 0) < storedToolLeaf.text.length / 4);
    assert.deepEqual(toolHits[0]?.matches, [
      {
        term: toolMiddleToken.toLowerCase(),
        entry: toolEntry.id,
        field: "output",
        tool: "dump_large_output",
        call: 1,
        fieldOffset: largeToolOutput.indexOf(toolMiddleToken),
        offset: storedToolLeaf.text.indexOf(toolMiddleToken),
        length: toolMiddleToken.length,
      },
    ]);

    const userHits = store.search({ query: userMiddleToken, limit: 10 });
    assert.equal(userHits.length, 1);
    assert.equal(userHits[0]?.kind, "user");
    userLeafIndex = userHits[0]?.index ?? -1;
    assert.ok(userLeafIndex >= 0);

    const userLeaf = store.leaf(userLeafIndex);
    assert.ok(userLeaf);
    const userTask = capturedTasks.find((task) => task.input[0]?.startsWith("user: UUU"));
    assert.ok(userTask, "expected Dreamer summarizer to receive the large user leaf");
    assert.equal(userTask.input[0], clipMiddle(sourceOf(userLeaf), 60_000));
    assert.ok(userTask.input[0]?.includes("characters omitted"));
    assert.equal(userTask.input[0]?.includes(userMiddleToken), false);
    assert.ok(store.node(leafSpan(toolLeafIndex)));
    const toolTask = capturedTasks.find((task) =>
      task.input[0]?.startsWith("assistant: dump_large_output"),
    );
    assert.ok(
      toolTask,
      "expected Dreamer summarizer to receive the bounded tool source projection",
    );
    assert.equal(toolTask.input[0], clipMiddle(sourceOf(storedToolLeaf), 60_000));
    assert.equal(toolTask.input[0]?.includes(toolMiddleToken), false);

    const calls: CapturedCall[] = [];
    const capture =
      (response: AssistantMessage) =>
      (context: TranscriptContext, options?: SimpleStreamOptions) => {
        calls.push({ messages: [...context.messages], options });
        return response;
      };

    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("memory", { action: "zoom", id: toolLeafIndex, n: 1 }),
          fauxToolCall("probe_zoom_large", {}),
        ],
        { stopReason: "toolUse" },
      ),
      capture(fauxAssistantMessage("Zoom verification complete.")),
    ]);
    await submitAndWait(conv, "Verify bounded zoom paging returns the entry in slices.");

    const zoomToolMsg = calls[0]?.messages.find(
      (message): message is ToolResultMessage =>
        message.role === "toolResult" && message.toolName === "memory",
    );
    assert.ok(zoomToolMsg, "expected direct zoom(id, 1) toolResult message");
    assert.equal(zoomToolMsg.isError, false);
    const zoomToolText = contentText(zoomToolMsg.content);
    assert.match(
      zoomToolText,
      new RegExp(
        `^${toolLeafIndex}\\+1\\|assistant · [^\\n]+\\ncalls:\\n1\\. dump_large_output \\{\\} → done · output ${largeToolOutput.length} chars\\nOpen one with call=<number>`,
      ),
    );
    assert.equal(
      zoomToolText.includes("AAAA"),
      false,
      "the turn opens as its calls, not their output",
    );
    assert.deepEqual(toolHits[0]?.zoom, {
      call: 1,
      field: "output",
      offset:
        largeToolOutput.indexOf(toolMiddleToken) + Math.floor(toolMiddleToken.length / 2) - 256,
      length: 512,
    });

    assert.ok(zoomToolResult && zoomToolPage2Result && zoomToolMiddleResult);
    assert.equal(zoomToolResult.isError, false);
    const zoomedTool = zoomToolResult.structuredOutput as {
      kind: string;
      id: number;
      n: number;
      leafKind: string;
      text: string;
      offset: number;
      length: number;
      total: number;
      nextOffset?: number;
      call?: number;
      field?: string;
    };
    assert.equal(zoomedTool.kind, "leaf");
    assert.equal(zoomedTool.id, toolLeafIndex);
    assert.equal(zoomedTool.n, 1);
    assert.equal(zoomedTool.leafKind, "assistant");
    assert.equal(zoomedTool.call, 1);
    assert.equal(zoomedTool.field, "output");
    assert.equal(zoomedTool.text, largeToolOutput.slice(0, 8_000));
    assert.equal(zoomedTool.offset, 0);
    assert.equal(zoomedTool.length, 8_000);
    assert.equal(zoomedTool.total, largeToolOutput.length);
    assert.equal(zoomedTool.nextOffset, 8_000);
    assert.equal((zoomToolResult.details as { kind?: string }).kind, "memory_zoom");
    const toolDetails = zoomToolResult.details as {
      offset: number;
      length: number;
      total: number;
      nextOffset?: number;
      text: string;
    };
    assert.equal(toolDetails.text, zoomedTool.text);
    assert.equal(toolDetails.nextOffset, 8_000);

    const zoomedToolPage2 = zoomToolPage2Result.structuredOutput as typeof zoomedTool;
    assert.equal(zoomToolPage2Result.isError, false);
    assert.equal(zoomedToolPage2.offset, 8_000);
    assert.equal(zoomedToolPage2.text, largeToolOutput.slice(8_000, 16_000));

    const zoomedToolMiddle = zoomToolMiddleResult.structuredOutput as typeof zoomedTool;
    assert.equal(zoomToolMiddleResult.isError, false);
    assert.equal(zoomedToolMiddle.offset, largeToolOutput.indexOf(toolMiddleToken) - 100);
    assert.equal(zoomedToolMiddle.length, 1_000);
    assert.ok(zoomedToolMiddle.text.includes(toolMiddleToken));
    assert.equal(
      zoomedToolMiddle.text,
      largeToolOutput.slice(zoomedToolMiddle.offset, zoomedToolMiddle.offset + 1_000),
    );

    assert.ok(zoomUserResult && zoomUserMiddleResult);
    assert.equal(zoomUserResult.isError, false);
    const zoomedUser = zoomUserResult.structuredOutput as {
      kind: string;
      id: number;
      n: number;
      text: string;
      offset: number;
      length: number;
      total: number;
      nextOffset?: number;
    };
    assert.equal(zoomedUser.text, largeUserPrompt.slice(0, 8_000));
    assert.equal(zoomedUser.total, largeUserPrompt.length);
    assert.equal(zoomedUser.nextOffset, 8_000);
    assert.equal(zoomedUser.text.includes(userMiddleToken), false);
    const zoomedUserMiddle = zoomUserMiddleResult.structuredOutput as typeof zoomedUser;
    assert.equal(zoomUserMiddleResult.isError, false);
    assert.equal(zoomedUserMiddle.offset, largeUserPrompt.indexOf(userMiddleToken) - 50);
    assert.ok(zoomedUserMiddle.text.includes(userMiddleToken));
  } finally {
    await dreamer?.close();
    await harness.close(BACKGROUND_CONTEXT);
  }
});

test("zoom and search populate structured UI details for leaves, branches with pending children, and empty or paginated hits", async () => {
  const bindings = new Map<ConversationId, MemoryBinding>();
  const captured: {
    zoomLeaf?: NestedToolExecutionResult;
    zoomBranchLeafChildren?: NestedToolExecutionResult;
    zoomBranchSubtreeChildren?: NestedToolExecutionResult;
    searchEmpty?: NestedToolExecutionResult;
    searchPaginated?: NestedToolExecutionResult;
    searchAll?: NestedToolExecutionResult;
  } = {};

  const probeExt = defineExtension({
    name: "test.details-probe",
    tools: [
      defineTool({
        name: "probe_details",
        description: "Invoke zoom and search tools and capture their UI details.",
        parameters: obj({}),
        async execute(_args, api, context) {
          captured.zoomLeaf = await api.executeTool("memory", { action: "zoom", id: 0 }, context);
          captured.zoomBranchLeafChildren = await api.executeTool(
            "memory",
            { action: "zoom", id: 0, n: 2 },
            context,
          );
          captured.zoomBranchSubtreeChildren = await api.executeTool(
            "memory",
            { action: "zoom", id: 0, n: 4 },
            context,
          );
          captured.searchEmpty = await api.executeTool(
            "memory",
            { action: "search", query: "ABSENT_QUERY_999" },
            context,
          );
          captured.searchPaginated = await api.executeTool(
            "memory",
            { action: "search", query: "ALPHA_KEY", limit: 1 },
            context,
          );
          captured.searchAll = await api.executeTool(
            "memory",
            { action: "search", query: "ALPHA_KEY", limit: 10 },
            context,
          );
          return { output: [{ type: "text", text: "ok" }] };
        },
      }),
    ],
  });

  const { harness, faux, memoryExt } = await createMemoryHarness({
    bindings,
    extraExtensions: [probeExt],
  });

  try {
    const conv = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: faux.provider.id, modelId: "faux-1" },
          extensions: [memoryExt, probeExt],
        },
      },
      BACKGROUND_CONTEXT,
    );
    const store = await MemoryStore.open(harness, conv.id, BACKGROUND_CONTEXT);
    bindings.set(conv.id, {
      store,
      budget: () => ({ compaction: null, view: { min: 100, max: 200 } }),
    });

    faux.setResponses([
      fauxAssistantMessage("Assistant reply zero referencing ALPHA_KEY."),
      fauxAssistantMessage("Assistant reply one referencing ALPHA_KEY again."),
    ]);
    await submitAndWait(conv, "User turn zero about ALPHA_KEY.");
    await submitAndWait(conv, "User turn one with extra context.");

    await ingestEntries(store, pagerFor(conv), BACKGROUND_CONTEXT);
    assert.equal(store.leafCount(), 4);

    await store.putNode(leafSpan(0), "summary of leaf 0", BACKGROUND_CONTEXT);
    await store.putNode(leafSpan(1), "summary of leaf 1", BACKGROUND_CONTEXT);

    const leaf0 = store.leaf(0);
    const leaf1 = store.leaf(1);
    const leaf3 = store.leaf(3);
    assert.ok(leaf0 && leaf1 && leaf3);

    const expectedHits = store.search({ query: "ALPHA_KEY", limit: 10 });
    assert.equal(expectedHits.length, 3);

    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("probe_details", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("Probed details."),
    ]);
    await submitAndWait(conv, "Run details probe.");

    const {
      zoomLeaf,
      zoomBranchLeafChildren,
      zoomBranchSubtreeChildren,
      searchEmpty,
      searchPaginated,
      searchAll,
    } = captured;
    assert.ok(
      zoomLeaf &&
        zoomBranchLeafChildren &&
        zoomBranchSubtreeChildren &&
        searchEmpty &&
        searchPaginated &&
        searchAll,
    );

    assert.equal(zoomLeaf.isError, false);
    const leafDetails: MemoryZoomToolDetails = {
      kind: "memory_zoom",
      mode: "leaf",
      span: "0+1",
      start: 0,
      size: 1,
      leafKind: leaf0.kind,
      at: leaf0.at,
      text: leaf0.text,
      offset: 0,
      length: leaf0.text.length,
      total: leaf0.text.length,
    };
    assert.deepEqual(zoomLeaf.details, leafDetails);

    assert.equal(zoomBranchLeafChildren.isError, false);
    const branchLeafDetails: MemoryZoomToolDetails = {
      kind: "memory_zoom",
      mode: "branch",
      span: "0+2",
      start: 0,
      size: 2,
      rows: [
        {
          start: 0,
          size: 1,
          span: "0+1",
          kind: leaf0.kind,
          at: leaf0.at,
          text: "summary of leaf 0",
        },
        {
          start: 1,
          size: 1,
          span: "1+1",
          kind: leaf1.kind,
          at: leaf1.at,
          text: "summary of leaf 1",
        },
      ],
    };
    assert.deepEqual(zoomBranchLeafChildren.details, branchLeafDetails);
    const leafBranchRows = (
      zoomBranchLeafChildren.details as Extract<MemoryZoomToolDetails, { mode: "branch" }>
    ).rows;
    assert.equal("pending" in (leafBranchRows[0] ?? {}), false);
    assert.equal("pending" in (leafBranchRows[1] ?? {}), false);

    assert.equal(zoomBranchSubtreeChildren.isError, false);
    const branchSubtreeDetails: MemoryZoomToolDetails = {
      kind: "memory_zoom",
      mode: "branch",
      span: "0+4",
      start: 0,
      size: 4,
      rows: [
        {
          start: 0,
          size: 2,
          span: "0+2",
          text: "summary of leaf 0 summary of leaf 1",
        },
        {
          start: 2,
          size: 2,
          span: "2+2",
          pending: true,
          text: PENDING_LINE,
        },
      ],
    };
    assert.deepEqual(zoomBranchSubtreeChildren.details, branchSubtreeDetails);
    const subtreeRows = (
      zoomBranchSubtreeChildren.details as Extract<MemoryZoomToolDetails, { mode: "branch" }>
    ).rows;
    assert.equal("kind" in (subtreeRows[0] ?? {}), false);
    assert.equal("at" in (subtreeRows[0] ?? {}), false);
    assert.equal("pending" in (subtreeRows[0] ?? {}), false);
    assert.equal(subtreeRows[1]?.pending, true);

    assert.equal(searchEmpty.isError, false);
    const emptySearchDetails: MemorySearchToolDetails = {
      kind: "memory_search",
      query: "ABSENT_QUERY_999",
      order: "relevance",
      hits: [],
    };
    assert.deepEqual(searchEmpty.details, emptySearchDetails);
    assert.equal("nextBefore" in (searchEmpty.details as Record<string, unknown>), false);

    assert.equal(searchPaginated.isError, false);
    const bestHit = expectedHits[0];
    assert.ok(bestHit);
    const paginatedDetails: MemorySearchToolDetails = {
      kind: "memory_search",
      query: "ALPHA_KEY",
      order: "relevance",
      hits: [
        {
          start: bestHit.index,
          size: 1,
          span: `${bestHit.index}+1`,
          kind: bestHit.kind,
          at: bestHit.at,
          text: bestHit.snippet,
          matches: bestHit.matches,
        },
      ],
      more: true,
      snapshot: bestHit.snapshot,
      nextOffset: 1,
    };
    assert.deepEqual(searchPaginated.details, paginatedDetails);

    assert.equal(searchAll.isError, false);
    const allSearchDetails: MemorySearchToolDetails = {
      kind: "memory_search",
      query: "ALPHA_KEY",
      order: "relevance",
      hits: expectedHits.map((hit) => ({
        start: hit.index,
        size: 1,
        span: `${hit.index}+1`,
        kind: hit.kind,
        at: hit.at,
        text: hit.snippet,
        matches: hit.matches,
      })),
    };
    assert.deepEqual(searchAll.details, allSearchDetails);
    assert.equal("nextBefore" in (searchAll.details as Record<string, unknown>), false);
    assert.equal("snapshot" in (searchAll.details as Record<string, unknown>), false);
    assert.equal("nextOffset" in (searchAll.details as Record<string, unknown>), false);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});

test("zooming an assistant turn lists its calls with status first, opens one call's fields by page, and search hits inside a call name that zoom", async () => {
  const bindings = new Map<ConversationId, MemoryBinding>();
  const failure = `src/api.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.\n${"trace line\n".repeat(80)}`;
  const checkExt = defineExtension({
    name: "test.checks",
    tools: [
      defineTool({
        name: "run_check",
        description: "Type-check one target.",
        parameters: obj({ target: str() }),
        async execute(args) {
          return args.target === "api"
            ? {
                output: [{ type: "text", text: failure }],
                isError: true,
                details: { exitCode: 2 },
                diagnostics: [{ severity: "error", code: "TS2322", message: "Type mismatch" }],
              }
            : { output: [{ type: "text", text: "web: 0 errors" }], details: { exitCode: 0 } };
        },
      }),
    ],
  });
  const { harness, faux, memoryExt } = await createMemoryHarness({
    bindings,
    extraExtensions: [checkExt],
  });
  let dreamer: Dreamer | undefined;
  try {
    const conv = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: faux.provider.id, modelId: "faux-1" },
          extensions: [memoryExt, checkExt],
        },
      },
      BACKGROUND_CONTEXT,
    );
    const store = await MemoryStore.open(harness, conv.id, BACKGROUND_CONTEXT);
    dreamer = new Dreamer({
      store,
      pager: pagerFor(conv),
      summarizer: () => deterministicSummarizer,
      harness,
      context: BACKGROUND_CONTEXT,
    });
    bindings.set(conv.id, {
      store,
      budget: () => ({ compaction: null, view: { min: 100, max: 200 } }),
      sync: (ctx) => dreamer?.sync(ctx) ?? Promise.resolve(),
      history: pagerFor(conv),
    });

    faux.setResponses([
      fauxAssistantMessage(
        [
          { type: "text", text: "Running both checks." },
          fauxToolCall("run_check", { target: "api" }),
          fauxToolCall("run_check", { target: "web" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("The api check failed."),
    ]);
    await submitAndWait(conv, "Run the checks.");
    await dreamer.sync();
    await dreamer.idle();
    const turnId = 1;
    assert.equal(store.leaf(turnId)?.kind, "assistant");
    assert.ok(store.leaf(turnId)?.results);

    const calls: CapturedCall[] = [];
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("memory", { action: "zoom", id: turnId }),
          fauxToolCall("memory", { action: "zoom", id: turnId, call: 1, length: 100 }),
          fauxToolCall("memory", { action: "zoom", id: turnId, call: 1, offset: 100 }),
          fauxToolCall("memory", { action: "zoom", id: turnId, call: 1, field: "diagnostics" }),
          fauxToolCall("memory", { action: "zoom", id: turnId, call: 2, field: "arguments" }),
          fauxToolCall("memory", { action: "zoom", id: turnId, call: 3 }),
          fauxToolCall("memory", { action: "zoom", id: turnId, field: "output" }),
          fauxToolCall("memory", { action: "zoom", id: 0, n: 2, call: 1 }),
          fauxToolCall("memory", { action: "zoom", id: 0, call: 1 }),
          fauxToolCall("memory", { action: "search", query: "TS2322 assignable" }),
        ],
        { stopReason: "toolUse" },
      ),
      (context: TranscriptContext, options?: SimpleStreamOptions) => {
        calls.push({ messages: [...context.messages], options });
        return fauxAssistantMessage("Read the failed check.");
      },
    ]);
    await submitAndWait(conv, "Open the failed check.");

    const results = (calls[0]?.messages ?? []).filter(
      (message): message is ToolResultMessage =>
        message.role === "toolResult" && message.toolName === "memory",
    );
    assert.equal(results.length, 10);
    const [
      overview,
      firstPage,
      secondPage,
      diagnostics,
      args,
      outOfRange,
      fieldWithoutCall,
      branchCall,
      callessLeaf,
      search,
    ] = results.map((result) => ({
      text: contentText(result.content),
      isError: result.isError,
      details: result.details as MemoryZoomToolDetails | MemorySearchToolDetails,
    }));

    assert.ok(overview && !overview.isError);
    const overviewDetails = overview.details as Extract<MemoryZoomToolDetails, { mode: "leaf" }>;
    const outputChars = overviewDetails.calls?.[0]?.outputChars ?? 0;
    assert.equal(
      outputChars,
      failure.length,
      "the output is the tool's own, without Pi's diagnostics block",
    );
    assert.match(
      overview.text,
      new RegExp(
        [
          `^1\\+1\\|assistant · [^\\n]+`,
          "Running both checks\\.",
          "calls:",
          `1\\. run_check \\{"target":"api"\\} → failed \\(exit 2\\) · output ${outputChars} chars · diagnostics \\d+ chars`,
          `2\\. run_check \\{"target":"web"\\} → done \\(exit 0\\) · output 13 chars`,
          'Open one with call=<number> and field="output" \\(default\\), "arguments" or "diagnostics"; page it with offset\\.$',
        ].join("\\n"),
      ),
    );
    assert.equal(overview.text.includes("trace line"), false);
    assert.deepEqual(
      overviewDetails.calls?.map(({ call, tool, status, exitCode }) => ({
        call,
        tool,
        status,
        exitCode,
      })),
      [
        { call: 1, tool: "run_check", status: "failed", exitCode: 2 },
        { call: 2, tool: "run_check", status: "done", exitCode: 0 },
      ],
    );
    assert.equal(overviewDetails.text, "Running both checks.");

    assert.ok(firstPage && !firstPage.isError);
    assert.equal(
      firstPage.text,
      `1+1|assistant · ${firstPage.text.split("\n")[0]?.split(" · ")[1]} · call 1 run_check output → failed (exit 2) (chars 0..100 of ${outputChars}; zoom again with call=1 field=output offset=100 for more)\n${failure.slice(0, 100)}`,
    );
    const firstDetails = firstPage.details as Extract<MemoryZoomToolDetails, { mode: "leaf" }>;
    assert.equal(firstDetails.call, 1);
    assert.equal(firstDetails.field, "output");
    assert.equal(firstDetails.nextOffset, 100);
    assert.equal(firstDetails.calls, undefined);

    assert.ok(secondPage && !secondPage.isError);
    assert.ok(secondPage.text.endsWith(failure.slice(100)));
    assert.equal(secondPage.text.includes("<harness>"), false);
    assert.equal((secondPage.details as { nextOffset?: number }).nextOffset, undefined);

    assert.ok(diagnostics && !diagnostics.isError);
    assert.match(
      diagnostics.text,
      /call 1 run_check diagnostics → failed \(exit 2\)\n[^\n]*TS2322[^\n]*Type mismatch/,
    );

    assert.ok(args && !args.isError);
    assert.match(args.text, /call 2 run_check arguments → done \(exit 0\)\n\{"target":"web"\}$/);

    assert.deepEqual(
      [outOfRange, fieldWithoutCall, branchCall, callessLeaf].map((result) => [
        result?.isError,
        result?.text,
      ]),
      [
        [true, "Message 1 made 2 tool calls; call is 1 to 2."],
        [true, "field needs call, the number of the tool call to open."],
        [true, "call only applies to a leaf zoom (n=1)."],
        [true, "Message 0 made no tool calls."],
      ],
    );

    assert.ok(search && !search.isError);
    const searchDetails = search.details as MemorySearchToolDetails;
    const hit = searchDetails.hits.find((candidate) => candidate.span === "1+1");
    assert.ok(hit, search.text);
    assert.ok(
      hit.matches?.some((match) => match.call === 1 && match.field === "output"),
      JSON.stringify(hit.matches),
    );
    assert.match(search.text, /zoom id=1 call=1 field=output offset=\d+ length=\d+/);
  } finally {
    await dreamer?.close();
    await harness.close(BACKGROUND_CONTEXT);
  }
});

test("twenty parallel reads finishing out of order across pages add one leaf, and each file's call is found and opened on its own", async () => {
  const bindings = new Map<ConversationId, MemoryBinding>();
  const files = Array.from({ length: 20 }, (_, index) => `src/file_${index + 1}.ts`);
  const bodyOf = (path: string) => `export const TOKEN_${path.replace(/\D/g, "")}_BODY = 1;`;
  const readExt = defineExtension({
    name: "test.parallel-read",
    tools: [
      defineTool({
        name: "read_file",
        description: "Read one file.",
        parameters: obj({ path: str() }),
        async execute(args) {
          const index = files.indexOf(args.path);
          await new Promise((resolve) => setTimeout(resolve, (files.length - index) * 3));
          return { output: [{ type: "text", text: bodyOf(args.path) }] };
        },
      }),
    ],
  });
  const { harness, faux, memoryExt } = await createMemoryHarness({
    bindings,
    extraExtensions: [readExt],
  });
  let dreamer: Dreamer | undefined;
  try {
    const conv = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: faux.provider.id, modelId: "faux-1" },
          extensions: [memoryExt, readExt],
        },
      },
      BACKGROUND_CONTEXT,
    );
    const store = await MemoryStore.open(harness, conv.id, BACKGROUND_CONTEXT);
    const smallPages: EntryPager = (minEntryId, cursor, ctx) =>
      conv.entries(
        { ...(minEntryId === undefined ? {} : { minEntryId }), order: "ascending" },
        3,
        cursor,
        ctx,
      );
    dreamer = new Dreamer({
      store,
      pager: smallPages,
      summarizer: () => deterministicSummarizer,
      harness,
      context: BACKGROUND_CONTEXT,
    });
    const binding: MemoryBinding = {
      store,
      budget: () => ({ compaction: null, view: { min: 100, max: 200 } }),
      history: smallPages,
    };
    bindings.set(conv.id, binding);

    faux.setResponses([
      fauxAssistantMessage(
        files.map((path) => fauxToolCall("read_file", { path })),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Read all twenty files."),
    ]);
    await submitAndWait(conv, "Read every file.");
    await dreamer.sync();
    await dreamer.idle();

    assert.deepEqual(
      Array.from({ length: store.leafCount() }, (_, index) => store.leaf(index)?.kind),
      ["user", "assistant", "assistant"],
      "the whole round is one leaf",
    );
    const turn = store.leaf(1);
    assert.ok(turn?.results);
    assert.equal(turn.results.length, 20);
    const resultEntries = (
      await conv.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT)
    ).items.filter((entry) => entry.model?.some((message) => message.role === "toolResult"));
    const completion = resultEntries.map((entry) => {
      const message = entry.model?.find(
        (candidate): candidate is ToolResultMessage => candidate.role === "toolResult",
      );
      return contentText(message?.content ?? []);
    });
    assert.notDeepEqual(completion, files.map(bodyOf), "results were written out of call order");

    const memoryTool = memoryExt.tools?.find((tool) => tool.name === "memory") as unknown as {
      execute(
        args: Record<string, unknown>,
        api: { conversationId: ConversationId },
        context: typeof BACKGROUND_CONTEXT,
      ): Promise<{ output: { text: string }[]; isError?: boolean; details: MemoryZoomToolDetails }>;
    };
    const run = (args: Record<string, unknown>) =>
      memoryTool.execute(args, { conversationId: conv.id }, BACKGROUND_CONTEXT);

    const overview = await run({ action: "zoom", id: 1 });
    assert.equal(overview.isError, undefined);
    const calls = overview.details.mode === "leaf" ? overview.details.calls : undefined;
    assert.deepEqual(
      calls?.map(({ call, arguments: args, status }) => [call, args, status]),
      files.map((path, index) => [index + 1, JSON.stringify({ path }), "done"]),
    );

    for (const [index, path] of files.entries()) {
      const token = `TOKEN_${index + 1}_BODY`;
      const [hit, ...others] = store.search({ query: token, limit: 5 });
      assert.equal(others.length, 0, token);
      assert.equal(hit?.index, 1);
      assert.deepEqual(
        hit.matches.map(({ call, field, tool }) => [call, field, tool]),
        [[index + 1, "output", "read_file"]],
      );
      assert.equal(hit.zoom?.call, index + 1);
      const opened = await run({ action: "zoom", id: 1, ...hit.zoom });
      assert.ok(opened.output[0]?.text.endsWith(`\n${bodyOf(path)}`), opened.output[0]?.text);
      const byPath = store.search({ query: path, limit: 5 });
      assert.deepEqual(byPath[0]?.zoom, {
        call: index + 1,
        field: "arguments",
        offset: 0,
        length: 512,
      });
    }
  } finally {
    await dreamer?.close();
    await harness.close(BACKGROUND_CONTEXT);
  }
});

test("summaries finished after a compaction leave its injected snapshot untouched and serve the next compaction", async () => {
  const bindings = new Map<ConversationId, MemoryBinding>();
  const { harness, faux, memoryExt } = await createMemoryHarness({
    bindings,
    settings: {
      compaction: { enabled: true, keepRecentTokens: 15, reserveTokens: 1000, backgroundTokens: 0 },
      retry: { enabled: false },
    },
  });
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let dreamer: Dreamer | undefined;
  try {
    const conv = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: faux.provider.id, modelId: "faux-1" },
          extensions: [memoryExt],
        },
      },
      BACKGROUND_CONTEXT,
    );
    const store = await MemoryStore.open(harness, conv.id, BACKGROUND_CONTEXT);
    let written = 0;
    dreamer = new Dreamer({
      store,
      pager: pagerFor(conv),
      summarizer: () => async () => {
        await gate;
        written++;
        return { text: `LATE-SUMMARY-${written}` };
      },
      harness,
      context: BACKGROUND_CONTEXT,
    });
    bindings.set(conv.id, {
      store,
      budget: () => ({ compaction: null, view: { min: 2, max: 40 } }),
      sync: (ctx) => dreamer?.sync(ctx) ?? Promise.resolve(),
    });
    faux.setResponses([
      fauxAssistantMessage("A long first answer that needs a model summary ".repeat(15)),
      fauxAssistantMessage("Second answer."),
      fauxAssistantMessage("Third answer."),
    ]);
    await submitAndWait(conv, "A long first question that needs a model summary ".repeat(15));
    await submitAndWait(conv, "Second question.");

    const first = await conv.compact(undefined, BACKGROUND_CONTEXT);
    await harness.waitForTask(first, BACKGROUND_CONTEXT);
    await conv.waitForIdle(BACKGROUND_CONTEXT);
    const [injected] = await compactionEntries(conv);
    assert.ok(injected);
    const injectedText = entryText(injected);
    assert.ok(injectedText.includes(PENDING_LINE), injectedText);
    assert.equal(written, 0);

    release();
    await dreamer.idle();
    assert.ok(written > 0);

    const [unchanged] = await compactionEntries(conv);
    assert.equal(unchanged?.id, injected.id);
    assert.equal(entryText(unchanged as EntryRecord), injectedText);
    assert.doesNotMatch(injectedText, /LATE-SUMMARY/);

    await submitAndWait(conv, "Third question.");
    const second = await conv.compact(undefined, BACKGROUND_CONTEXT);
    await harness.waitForTask(second, BACKGROUND_CONTEXT);
    await conv.waitForIdle(BACKGROUND_CONTEXT);
    const entries = await compactionEntries(conv);
    assert.equal(entries.length, 2);
    const nextText = entryText(entries[1] as EntryRecord);
    assert.match(nextText, /LATE-SUMMARY-\d/);
    assert.equal(nextText.includes(PENDING_LINE), false, nextText);
  } finally {
    release();
    await dreamer?.close();
    await harness.close(BACKGROUND_CONTEXT);
  }
});
