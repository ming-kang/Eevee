import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  type AssistantMessage,
  contentText,
  fauxAssistantMessage,
  fauxToolCall,
  type Message,
  type SimpleStreamOptions,
  type ToolResultMessage,
  type TranscriptContext,
  type UserMessage,
} from "@earendil-works/pi-ai";
import {
  AgentDoc,
  CompactionEntry,
  type CompactionHooks,
  type EntryId,
  type EntryRecord,
  type HookApi,
} from "@earendil-works/pi-durable";
import { estimateTokens, parseCompaction } from "@eevee/protocol";
import {
  type CachedCompactionEvent,
  summaryInstruction,
} from "../src/extensions/cached-compaction/index.ts";
import {
  type CachedCompactionOptions,
  checkpointSummary,
  createCachedCompactionExtension,
  createCodingToolsExtension,
  createFileOpsCollector,
  extractFileOps,
} from "../src/index.ts";
import {
  createTestHarness,
  runTurn,
  type TestHarness,
  type TestHarnessOptions,
  waitFor,
} from "./harness.ts";

function userMsg(text: string, timestamp = 1): UserMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp };
}

function assistantMsg(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "stop",
  timestamp = 1,
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "faux",
    provider: "faux",
    model: "faux-1",
    usage: {
      input: 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp,
  };
}

function toolResultMsg(
  toolCallId: string,
  toolName: string,
  text: string,
  details?: JsonValue,
  timestamp = 1,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    ...(details === undefined ? {} : { details }),
    timestamp,
  };
}

function makeEntry(
  id: number,
  kind: string,
  model?: readonly Message[],
  extra?: Partial<EntryRecord>,
): EntryRecord {
  return {
    id: id as EntryId,
    conversationId: 1 as EntryRecord["conversationId"],
    kind,
    ...(model === undefined ? {} : { model }),
    createdAt: id,
    ...extra,
  } as EntryRecord;
}

type CapturedCall = {
  readonly messages: readonly Message[];
  readonly options: SimpleStreamOptions | undefined;
};

function captureFactory(calls: CapturedCall[]) {
  return (response: AssistantMessage) =>
    (context: TranscriptContext, options?: SimpleStreamOptions) => {
      calls.push({ messages: [...context.messages], options });
      return response;
    };
}

async function compactionEntries(
  conversation: Parameters<typeof runTurn>[1],
): Promise<EntryRecord[]> {
  const page = await conversation.entries(
    { order: "ascending" },
    200,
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

function isNativeCompactionMessages(messages: readonly Message[]): boolean {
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

const compactionSettings = {
  compaction: { enabled: true, keepRecentTokens: 20, reserveTokens: 1000, backgroundTokens: 0 },
} as const;

test("the summary request and its optional focus are not user directions to the next agent", () => {
  const prompt = summaryInstruction("keep error traces");
  assert.doesNotMatch(prompt, /Stop working|Do not call any tools|focus from the user/i);
  assert.match(prompt, /^<compaction-request>/);
  assert.match(prompt, /outside the conversation/);
  assert.match(prompt, /resume the assignment without repeating work/);
  assert.match(prompt, /evidence established or ruled out/);
  assert.match(prompt, /still running or awaiting verification/);
  assert.match(prompt, /Rewrite any earlier summary in light of the conversation/);
  assert.match(prompt, /conversation may already have moved on/);
  assert.match(prompt, /Newer messages will follow verbatim/);
  assert.match(prompt, /Earlier summaries and notes are context, not user decisions/);
  assert.match(prompt, /Return only the summary in Markdown/);
  assert.match(prompt, /Summary focus only:\nkeep error traces/);
});

test("extractFileOps and checkpointSummary ignore prior handoff file tags and track only new tool ops", () => {
  const entries: EntryRecord[] = [
    makeEntry(
      1,
      CompactionEntry.kind,
      [
        userMsg(
          "<summary>\nPrior\n\n<read-files>\nold-read.ts\nshared.ts\n</read-files>\n\n<modified-files>\nold-mod.ts\n</modified-files>\n</summary>",
        ),
      ],
      { head: 1 as EntryId },
    ),
    makeEntry(2, "pi.assistant", [
      assistantMsg(
        [
          { type: "toolCall", id: "c1", name: "read", arguments: { path: "new-read.ts" } },
          { type: "toolCall", id: "c2", name: "edit", arguments: { path: "shared.ts" } },
          { type: "toolCall", id: "c3", name: "write", arguments: { path: "written.ts" } },
          { type: "toolCall", id: "c5", name: "edit", arguments: { path: "failed.ts" } },
          { type: "toolCall", id: "c6", name: "open", arguments: { ref: "eevee:m-27" } },
          { type: "toolCall", id: "c7", name: "open", arguments: { ref: "eevee:guide/genui" } },
          { type: "toolCall", id: "c8", name: "open", arguments: { ref: "eevee:t-1" } },
        ],
        "toolUse",
      ),
    ]),
    makeEntry(3, "pi.tool_result", [
      toolResultMsg("c1", "read", "ok"),
      toolResultMsg("c2", "edit", "ok"),
      toolResultMsg("c3", "write", "ok"),
      { ...toolResultMsg("c5", "edit", "failed"), isError: true },
      toolResultMsg("c6", "open", "original"),
      toolResultMsg("c7", "open", "guide"),
      toolResultMsg("c8", "open", "ticket"),
    ]),
    makeEntry(4, "pi.assistant", [
      assistantMsg(
        [{ type: "toolCall", id: "c4", name: "write", arguments: { path: "ignored-error.ts" } }],
        "error",
      ),
    ]),
  ];
  const result = checkpointSummary(
    "## Goal\nShip it\n\n<files>\nhallucinated.ts\n</files>",
    extractFileOps(entries),
  );
  assert.deepEqual(result.readFiles, ["new-read.ts"]);
  assert.deepEqual(result.modifiedFiles, ["shared.ts", "written.ts"]);
  assert.ok(!result.summary.includes("hallucinated.ts"));
  assert.ok(!result.summary.includes("old-read.ts"));
  assert.ok(!result.summary.includes("old-mod.ts"));
  assert.doesNotMatch(result.summary, /new-read\.ts|read-files/);
  assert.deepEqual(parseCompaction(result.summary).files, {
    read: 1,
    modified: 2,
    paths: ["shared.ts", "written.ts"],
  });
  const collector = createFileOpsCollector();
  collector.add(entries.slice(0, 2));
  collector.add(entries.slice(2));
  assert.deepEqual(collector.finish(), extractFileOps(entries));
});

test("compaction records content previews but not paths, directories, failures or logical records", () => {
  const ref = "eevee:p-0123456789/ws-2/a%20b.txt";
  const entries = [
    makeEntry(1, "pi.assistant", [
      assistantMsg(
        [
          { type: "toolCall", id: "r", name: "open", arguments: { ref: `${ref}#L2-L4` } },
          {
            type: "toolCall",
            id: "w",
            name: "open",
            arguments: { ref: "eevee:work/report.txt", as: "path" },
          },
          { type: "toolCall", id: "dir", name: "open", arguments: { ref: "eevee:work/data/" } },
          { type: "toolCall", id: "err", name: "open", arguments: { ref: "eevee:work/missing" } },
          { type: "toolCall", id: "native", name: "read", arguments: { path: "notes.md" } },
        ],
        "toolUse",
      ),
    ]),
    makeEntry(2, "pi.tool_result", [
      { ...toolResultMsg("r", "open", "text"), details: { fileRef: ref } },
      toolResultMsg("w", "open", "path"),
      toolResultMsg("dir", "open", "listing"),
      { ...toolResultMsg("err", "open", "failure"), isError: true },
      toolResultMsg("native", "read", "notes"),
      {
        ...toolResultMsg("c", "codemode", "ok"),
        details: {
          calls: [
            {
              name: "open",
              status: "ok",
              subject: {
                ref: "eevee:work/nested.txt#L2",
                fileRef: "eevee:work/nested.txt",
                as: "content",
              },
            },
            { name: "open", status: "ok", subject: { ref: "eevee:work/path.txt", as: "path" } },
            { name: "open", status: "ok", subject: { ref: "eevee:t-1", as: "content" } },
            { name: "edit", status: "ok", subject: { path: "changed.ts" } },
          ],
        },
      },
    ]),
  ];
  const ops = extractFileOps(entries);
  assert.deepEqual([...ops.read], [ref, "notes.md", "eevee:work/nested.txt"]);
  assert.deepEqual([...ops.edited], ["changed.ts"]);
  assert.deepEqual([...ops.written], []);
});

test("checkpoint summaries retain file counts and a bounded sample of complete modified paths", () => {
  const dir = "packages/a-very-long-workspace-directory-name/another-nested-module-directory-xy";
  const manyModified = Array.from(
    { length: 50 },
    (_, i) => `${dir}/modified-${String(i).padStart(2, "0")}.ts`,
  );
  const manyRead = Array.from(
    { length: 40 },
    (_, i) => `${dir}/read-${String(i).padStart(2, "0")}.ts`,
  );
  const fileOps = (modified: string[], read: string[]) => ({
    read: new Set(read),
    written: new Set<string>(),
    edited: new Set(modified),
  });
  const crowded = checkpointSummary("Body.", fileOps(manyModified, manyRead));
  assert.deepEqual(crowded.modifiedFiles, [...manyModified].sort());
  assert.deepEqual(crowded.readFiles, [...manyRead].sort());
  const preview = parseCompaction(crowded.summary).files;
  assert.ok(preview);
  assert.equal(preview.modified, manyModified.length);
  assert.equal(preview.read, manyRead.length);
  assert.ok(preview.paths.length > 0 && preview.paths.length <= 8);
  assert.deepEqual(preview.paths, manyModified.slice(0, preview.paths.length));
  assert.ok(estimateTokens(JSON.stringify(preview.paths)) <= 256);
  assert.doesNotMatch(crowded.summary, /read-00/);
  const oversized = checkpointSummary("Body.", fileOps(["a".repeat(10000)], []));
  assert.deepEqual(parseCompaction(oversized.summary).files, {
    read: 0,
    modified: 1,
    paths: [],
  });
});

test("a completed compaction does not regenerate its checkpoint on later requests", async (t) => {
  const events: CachedCompactionEvent[] = [];
  let checkpointCalls = 0;
  const th = await compactionHarness(
    events,
    {},
    {
      checkpoint: async () => {
        checkpointCalls++;
        return { blocks: ["<directions>Keep the public API.</directions>"] };
      },
    },
  );
  t.after(() => th.cleanup());
  const conversation = await th.createConversation();
  await runTurn(
    th,
    conversation,
    [
      fauxAssistantMessage("First turn response with enough words to compact."),
      fauxAssistantMessage("Second turn stays kept in the tail."),
      fauxAssistantMessage("Cached handoff."),
    ],
    "First turn",
  );
  await runTurn(th, conversation, undefined, "Second turn");
  checkpointCalls = 0;
  const task = await conversation.compact(undefined, BACKGROUND_CONTEXT);
  await th.harness.waitForTask(task, BACKGROUND_CONTEXT);
  await conversation.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal(events.length, 1);
  assert.equal(checkpointCalls, 1);

  checkpointCalls = 0;
  await runTurn(th, conversation, [fauxAssistantMessage("Next answer.")], "Next turn");
  assert.equal(checkpointCalls, 0);
});

async function compactionHarness(
  events: CachedCompactionEvent[],
  options: Pick<TestHarnessOptions, "settings" | "model"> = {},
  overrides: CachedCompactionOptions = {},
) {
  const cached = createCachedCompactionExtension({
    onCompact: (event) => events.push(event),
    ...overrides,
  });
  const th: TestHarness = await createTestHarness({
    extensions: [createCodingToolsExtension(), cached],
    settings: compactionSettings,
    ...options,
  });
  return th;
}

test("manual compaction hits cached prefix with same sessionId, tracks file ops, and fires onCompact", async () => {
  const events: CachedCompactionEvent[] = [];
  const calls: CapturedCall[] = [];
  const capture = captureFactory(calls);
  const th = await compactionHarness(events);
  try {
    await writeFile(join(th.dir, "alpha.txt"), "hello alpha");
    th.faux.setResponses([
      capture(
        fauxAssistantMessage(
          [
            fauxToolCall("read", { path: "alpha.txt" }),
            fauxToolCall("write", { path: "beta.txt", content: "beta body" }),
          ],
          { stopReason: "toolUse" },
        ),
      ),
      capture(fauxAssistantMessage("Turn one done with alpha and beta.")),
      capture(fauxAssistantMessage("Turn two answer stays in the kept tail with plenty of words.")),
      capture(fauxAssistantMessage("## Goal\nVerify cached compaction works cleanly.")),
    ]);
    const conversation = await th.createConversation();
    await runTurn(th, conversation, undefined, "First turn: read alpha.txt and write beta.txt");
    await runTurn(
      th,
      conversation,
      undefined,
      "Second turn: keep this message verbatim in the tail",
    );
    const lastGenCall = calls.at(-1);
    assert.ok(lastGenCall);
    const taskId = await conversation.compact("focus on auth", BACKGROUND_CONTEXT);
    const settled = await th.harness.waitForTask(taskId, BACKGROUND_CONTEXT);
    assert.equal(settled.state.outcome.status, "completed");
    await conversation.waitForIdle(BACKGROUND_CONTEXT);

    const compactCall = calls.at(-1);
    assert.ok(compactCall);
    assert.equal(calls.length, 4);
    assert.deepEqual(compactCall.messages.slice(0, -1), lastGenCall.messages.slice(0, -1));
    assert.equal(compactCall.options?.sessionId, lastGenCall.options?.sessionId);
    assert.notEqual(compactCall.options?.sessionId, undefined);
    assert.notEqual(compactCall.options?.cacheRetention, "none");
    assert.equal(compactCall.options?.disableContinuation, true);
    assert.equal(compactCall.options?.maxTokens, undefined);
    const instruction = compactCall.messages.at(-1);
    assert.equal(instruction?.role, "user");
    const instructionText = contentText(instruction.content);
    assert.doesNotMatch(
      JSON.stringify(compactCall.messages),
      /Second turn: keep|Turn two answer|<kept-start>/,
    );
    assert.ok(instructionText.includes("focus on auth"));

    const summaries = await compactionEntries(conversation);
    assert.equal(summaries.length, 1);
    const onlySummary = summaries[0];
    assert.ok(onlySummary);
    const summaryText = entryText(onlySummary);
    assert.ok(summaryText.includes("## Goal\nVerify cached compaction works cleanly."));
    assert.doesNotMatch(summaryText, /alpha\.txt|compaction-request|focus on auth/);
    const { files } = parseCompaction(summaryText);
    assert.equal(files?.read, 1);
    assert.deepEqual(files?.paths, ["beta.txt"]);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.reason, "manual");
    assert.deepEqual(events[0]?.model, { provider: "faux", modelId: "faux-1" });
    assert.deepEqual(events[0]?.readFiles, ["alpha.txt"]);
    assert.deepEqual(events[0]?.modifiedFiles, ["beta.txt"]);
  } finally {
    await th.cleanup();
  }
});

test("a recap-only checkpoint omits file metadata without hiding file operations from observers", async (t) => {
  const events: CachedCompactionEvent[] = [];
  const calls: CapturedCall[] = [];
  const th = await compactionHarness(
    events,
    {},
    {
      checkpoint: async () => ({ blocks: [], outline: "Keep the proposal.", includeFiles: false }),
    },
  );
  t.after(() => th.cleanup());
  const conversation = await th.createConversation();
  await runTurn(
    th,
    conversation,
    [
      fauxAssistantMessage([fauxToolCall("write", { path: "scratch.txt", content: "note" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("I propose waiting."),
    ],
    "What do you propose?",
  );
  await runTurn(th, conversation, [fauxAssistantMessage("Still waiting. ".repeat(20))], "Thanks.");
  th.faux.setResponses([captureFactory(calls)(fauxAssistantMessage("Waiting was proposed."))]);
  const task = await conversation.compact("Keep the reason", BACKGROUND_CONTEXT);
  await th.harness.waitForTask(task, BACKGROUND_CONTEXT);
  await conversation.waitForIdle(BACKGROUND_CONTEXT);
  const request = calls[0]?.messages.at(-1);
  assert.equal(request?.role, "user");
  const prompt = contentText(request.content);
  assert.match(prompt, /Keep the proposal\./);
  assert.match(prompt, /Rewrite any earlier summary/);
  assert.match(prompt, /Summary focus only:\nKeep the reason/);
  assert.doesNotMatch(prompt, /resume the assignment|Eevee adds/);
  const [entry] = await compactionEntries(conversation);
  assert.ok(entry);
  assert.deepEqual(parseCompaction(entryText(entry)), {
    text: "Waiting was proposed.",
    sections: [],
  });
  assert.deepEqual(events[0]?.modifiedFiles, ["scratch.txt"]);
});

test("zero retention keeps the last legal boundary and work added while summarizing", async (t) => {
  const th = await compactionHarness([], { settings: { compaction: { keepRecentTokens: 0 } } });
  const release = Promise.withResolvers<void>();
  t.after(async () => {
    release.resolve();
    await th.cleanup();
  });
  const conversation = await th.createConversation();
  let summarizing = false;
  let answered = false;
  th.faux.setResponses([
    fauxAssistantMessage("Last reply before cut."),
    async () => {
      summarizing = true;
      await release.promise;
      return fauxAssistantMessage("Earlier handoff.");
    },
    () => {
      answered = true;
      return fauxAssistantMessage("Work done during compaction.");
    },
  ]);
  await runTurn(th, conversation, undefined, "Old input");
  const task = await conversation.compact(undefined, BACKGROUND_CONTEXT);
  await waitFor(() => summarizing, "compaction request");
  const turn = runTurn(th, conversation, undefined, "New input");
  await waitFor(() => answered, "continuing during compaction");
  release.resolve();
  await turn;
  await th.harness.waitForTask(task, BACKGROUND_CONTEXT);
  await conversation.waitForIdle(BACKGROUND_CONTEXT);
  const { messages } = await conversation.context(BACKGROUND_CONTEXT);
  const active = messages
    .filter((message) => message.role !== "system")
    .map((message) => contentText(message.content));
  assert.match(active[0] ?? "", /Earlier handoff\./);
  assert.deepEqual(active.slice(1), [
    "Last reply before cut.",
    "New input",
    "Work done during compaction.",
  ]);
});

test("a failed listener cannot turn a valid handoff into a second model request", async (t) => {
  const observer = () => {
    throw new Error("listener failed");
  };
  const th = await compactionHarness([], {}, { onUsage: observer, onCompact: observer });
  t.after(() => th.cleanup());
  const conversation = await th.createConversation();
  await runTurn(th, conversation, [fauxAssistantMessage("First turn. ".repeat(20))], "Task");
  th.faux.setResponses([fauxAssistantMessage("Handoff complete.")]);
  const id = await conversation.compact(undefined, BACKGROUND_CONTEXT);
  await th.harness.waitForTask(id, BACKGROUND_CONTEXT);
  await conversation.waitForIdle(BACKGROUND_CONTEXT);
  const [summary] = await compactionEntries(conversation);
  assert.ok(summary);
  assert.match(entryText(summary), /Handoff complete\./);
});

test("summary requests use only the selected history and keep the same checkpoint", async (t) => {
  const calls: CapturedCall[] = [];
  const capture = captureFactory(calls);
  const th = await compactionHarness(
    [],
    {},
    {
      checkpoint: async () => ({ blocks: ["<ticket>Keep the scope</ticket>"] }),
    },
  );
  t.after(() => th.cleanup());
  const conversation = await th.createConversation();
  await runTurn(
    th,
    conversation,
    [fauxAssistantMessage("Investigated the old state.")],
    "Original intent",
  );
  await runTurn(
    th,
    conversation,
    [fauxAssistantMessage("Retained work. ".repeat(20))],
    "Second turn",
  );
  th.faux.setResponses([capture(fauxAssistantMessage("Recorded earlier work."))]);
  const task = await conversation.compact("Keep the rationale", BACKGROUND_CONTEXT);
  await th.harness.waitForTask(task, BACKGROUND_CONTEXT);
  await conversation.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal(calls[0]?.options?.maxTokens, undefined);
  const input = JSON.stringify(calls[0]?.messages);
  assert.match(input, /Original intent/);
  assert.match(input, /Keep the rationale/);
  assert.doesNotMatch(input, /unrelated work|Retained work|<kept-start>/);
  const [summary] = await compactionEntries(conversation);
  assert.ok(summary);
  assert.deepEqual(parseCompaction(entryText(summary)), {
    text: "Recorded earlier work.",
    sections: [{ kind: "ticket", text: "Keep the scope" }],
  });
});

test("a handoff wrapped in its own tags keeps the summary and drops only the carried blocks", () => {
  const { summary } = checkpointSummary(
    '<handoff source="eevee">\n<ticket>Restated scope</ticket>\n\n## Goal\nShip it.\n</handoff>',
    extractFileOps([]),
    { blocks: ["<ticket>Keep the scope</ticket>"] },
  );
  assert.deepEqual(parseCompaction(summary), {
    text: "## Goal\nShip it.",
    sections: [{ kind: "ticket", text: "Keep the scope" }],
  });
});

test("a historical quote stays inside the recap and is not duplicated on a rewrite", () => {
  const quote = { attribution: "Earlier input:", text: "Read only.\nDo not edit." };
  const checkpoint = { blocks: [], quote };
  const recap = (text: string) =>
    parseCompaction(checkpointSummary(text, undefined, checkpoint).summary).text;
  const first = recap("Interrupted.");
  assert.equal(first, "Interrupted.\n\nEarlier input:\n> Read only.\n> Do not edit.");
  assert.equal(recap(first), first);
  assert.equal(recap(quote.text), quote.text);
});

test("literal labels in Markdown survive while an echoed compaction request is removed", () => {
  const text = [
    "The user asked about `<files>sample</files>` and `<ticket>title</ticket>`.",
    "```xml",
    "<ticket>example</ticket>",
    "```",
  ].join("\n");
  const { summary } = checkpointSummary(
    `${summaryInstruction("Trace the boundary")}\n\n${text}`,
    extractFileOps([]),
    { blocks: ["<ticket>Scope</ticket>"] },
  );
  assert.equal(parseCompaction(summary).text, text);
});

test("a handoff that only restates carried blocks is written again from the older range", async (t) => {
  const events: CachedCompactionEvent[] = [];
  const th = await compactionHarness(
    events,
    {},
    { checkpoint: async () => ({ blocks: ["<ticket>Keep the scope</ticket>"] }) },
  );
  t.after(() => th.cleanup());
  const conversation = await th.createConversation();
  await runTurn(th, conversation, [fauxAssistantMessage("Investigated.")], "Original intent");
  await runTurn(
    th,
    conversation,
    [fauxAssistantMessage("Retained work. ".repeat(20))],
    "Second turn",
  );
  th.faux.setResponses([
    fauxAssistantMessage("<handoff>\n<ticket>Keep the scope</ticket>\n</handoff>"),
    fauxAssistantMessage("## Goal\nRecovered."),
  ]);
  const task = await conversation.compact(undefined, BACKGROUND_CONTEXT);
  await th.harness.waitForTask(task, BACKGROUND_CONTEXT);
  await conversation.waitForIdle(BACKGROUND_CONTEXT);
  const [summary] = await compactionEntries(conversation);
  assert.ok(summary);
  assert.deepEqual(parseCompaction(entryText(summary)), {
    text: "## Goal\nRecovered.",
    sections: [{ kind: "ticket", text: "Keep the scope" }],
  });
  assert.equal(events.length, 1);
});

test("automatic threshold compaction uses cached compaction hook", async () => {
  const events: CachedCompactionEvent[] = [];
  const calls: CapturedCall[] = [];
  const capture = captureFactory(calls);
  const th = await compactionHarness(events, {
    model: { contextWindow: 4096, maxTokens: 2048 },
    settings: {
      compaction: { enabled: true, reserveTokens: 3846, keepRecentTokens: 20, backgroundTokens: 0 },
    },
  });
  try {
    th.faux.setResponses([
      capture(fauxAssistantMessage("Detailed first turn analysis ".repeat(40))),
      capture(fauxAssistantMessage("## Goal\nThreshold cached summary.")),
      capture(fauxAssistantMessage("Second turn completed after threshold compaction.")),
    ]);
    const conversation = await th.createConversation();
    await runTurn(th, conversation, undefined, "Start work ".repeat(20));
    await runTurn(
      th,
      conversation,
      undefined,
      "Follow up question triggering threshold compaction.",
    );
    assert.equal(events.length, 1);
    assert.equal(events[0]?.reason, "threshold");
    assert.deepEqual(events[0]?.model, { provider: "faux", modelId: "faux-1" });
    const summaries = await compactionEntries(conversation);
    assert.equal(summaries.length, 1);
    const thresholdSummary = summaries[0];
    assert.ok(thresholdSummary);
    assert.ok(entryText(thresholdSummary).includes("Threshold cached summary."));
  } finally {
    await th.cleanup();
  }
});

test("toolCall or error responses decline cached compaction without falling into native summary", async () => {
  for (const badResponse of [
    fauxAssistantMessage([fauxToolCall("read", { path: "nope.txt" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "transient failure" }),
  ]) {
    const events: CachedCompactionEvent[] = [];
    const calls: CapturedCall[] = [];
    const capture = captureFactory(calls);
    const th = await compactionHarness(
      events,
      {
        settings: {
          compaction: {
            enabled: true,
            keepRecentTokens: 15,
            reserveTokens: 1000,
            backgroundTokens: 0,
          },
        },
      },
      { retry: () => ({ enabled: false, maxRetries: 0, baseDelayMs: 1 }) },
    );
    try {
      th.faux.setResponses([
        capture(fauxAssistantMessage("First turn response with enough words to compact.")),
        capture(fauxAssistantMessage("Second turn stays kept in the tail.")),
        capture(badResponse),
        capture(fauxAssistantMessage("## Goal\nMust never be requested.")),
      ]);
      const conversation = await th.createConversation();
      await runTurn(th, conversation, undefined, "Turn one prompt");
      await runTurn(th, conversation, undefined, "Turn two prompt");
      const taskId = await conversation.compact(undefined, BACKGROUND_CONTEXT);
      const settled = await th.harness.waitForTask(taskId, BACKGROUND_CONTEXT);
      assert.equal(settled.state.outcome.status, "completed");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
      assert.equal(events.length, 0);
      assert.equal(calls.length, 3);
      assert.ok(!isNativeCompactionMessages(calls.at(-1)?.messages ?? []));
      assert.equal((await compactionEntries(conversation)).length, 0);
    } finally {
      await th.cleanup();
    }
  }
});

test("declined compaction leaves transcript unpatched and a later retry writes one handoff", async (t) => {
  const events: CachedCompactionEvent[] = [];
  let checkpointCalls = 0;
  const th = await compactionHarness(
    events,
    {
      settings: {
        compaction: {
          enabled: true,
          keepRecentTokens: 15,
          reserveTokens: 1000,
          backgroundTokens: 0,
        },
      },
    },
    {
      retry: () => ({ enabled: false, maxRetries: 0, baseDelayMs: 1 }),
      checkpoint: async () => {
        checkpointCalls++;
        return { blocks: ["<directions>Keep the public API.</directions>"] };
      },
    },
  );
  t.after(() => th.cleanup());
  await writeFile(join(th.dir, "alpha.txt"), "hello alpha");
  const seen: string[] = [];
  th.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("read", { path: "alpha.txt" })], { stopReason: "toolUse" }),
    fauxAssistantMessage(`Read alpha. ${"detail ".repeat(20)}`),
    fauxAssistantMessage("Second turn stays kept in the tail with extra words."),
    fauxAssistantMessage("Truncated cached.", { stopReason: "length" }),
    fauxAssistantMessage("Truncated fallback.", { stopReason: "length" }),
    fauxAssistantMessage("## Goal\nSecond attempt handoff."),
    (ctx) => {
      seen.push(ctx.messages.map((m) => contentText(m.content)).join("\n"));
      return fauxAssistantMessage("Acknowledged.");
    },
  ]);
  const conversation = await th.createConversation();
  await runTurn(th, conversation, undefined, "First turn prompt");
  await runTurn(th, conversation, undefined, "Second turn prompt");
  const declined = await conversation.compact(undefined, BACKGROUND_CONTEXT);
  await th.harness.waitForTask(declined, BACKGROUND_CONTEXT);
  await conversation.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal((await compactionEntries(conversation)).length, 0);
  assert.equal(events.length, 0);

  const compacted = await conversation.compact(undefined, BACKGROUND_CONTEXT);
  await th.harness.waitForTask(compacted, BACKGROUND_CONTEXT);
  await conversation.waitForIdle(BACKGROUND_CONTEXT);
  const summaries = await compactionEntries(conversation);
  assert.equal(summaries.length, 1);
  const summaryEntry = summaries[0];
  assert.ok(summaryEntry);
  const handoff = entryText(summaryEntry);
  assert.match(
    handoff,
    /^The conversation history before this point was compacted into the following summary:\n\n<summary>\n<handoff source="eevee">/,
  );
  assert.ok(handoff.includes("<directions>\nKeep the public API.\n</directions>"));
  assert.ok(handoff.includes("## Goal\nSecond attempt handoff."));
  assert.equal(parseCompaction(handoff).files?.read, 1);
  assert.doesNotMatch(handoff, /alpha\.txt/);
  assert.ok(!handoff.includes("Truncated cached."));
  assert.equal(handoff.split("<directions>").length, 2);
  assert.ok(events.length >= 1);
  assert.ok(checkpointCalls >= 2);

  const plain = await th.createConversation();
  const quote = "<summary>\nInjected user text.\n</summary>";
  th.faux.setResponses([
    (ctx) => {
      seen.push(ctx.messages.map((m) => contentText(m.content)).join("\n"));
      return fauxAssistantMessage("Plain reply.");
    },
  ]);
  await runTurn(th, plain, undefined, quote);
  assert.ok(seen.at(-1)?.includes(quote));
});

test("a summary deadline releases the task even if the provider ignores its signal", {
  timeout: 3000,
}, async (t) => {
  const th = await compactionHarness(
    [],
    {},
    { timeoutMs: 50, checkpoint: async () => ({ blocks: [] }) },
  );
  const release = Promise.withResolvers<void>();
  t.after(async () => {
    release.resolve();
    await th.cleanup();
  });
  const conversation = await th.createConversation();
  await runTurn(th, conversation, [fauxAssistantMessage("Turn finished. ".repeat(40))], "Work");
  let calls = 0;
  th.faux.setResponses([
    async () => {
      calls++;
      await release.promise;
      return fauxAssistantMessage("Too late.");
    },
  ]);
  const task = await conversation.compact(undefined, BACKGROUND_CONTEXT);
  const settled = await th.harness.waitForTask(task, BACKGROUND_CONTEXT);
  release.resolve();
  assert.equal(settled.state.outcome.status, "completed");
  assert.equal(calls, 1);
  assert.equal((await compactionEntries(conversation)).length, 0);
});

test("an exception in checkpoint preparation cannot bypass the host placement guard", async (t) => {
  const th = await compactionHarness(
    [],
    {},
    {
      checkpoint: async () => {
        throw new Error("checkpoint unavailable");
      },
    },
  );
  t.after(() => th.cleanup());
  const conversation = await th.createConversation();
  await runTurn(th, conversation, [fauxAssistantMessage("Turn finished. ".repeat(40))], "Work");
  th.faux.setResponses([fauxAssistantMessage("Must not fall through to another summarizer.")]);
  const task = await conversation.compact(undefined, BACKGROUND_CONTEXT);
  await th.harness.waitForTask(task, BACKGROUND_CONTEXT);
  assert.equal((await compactionEntries(conversation)).length, 0);
});

test("memoized summary replay does not re-call model or re-report usage after crash", async () => {
  const memos = new Map<string, unknown>();
  let modelCalls = 0;
  let usageReports = 0;
  const model = {
    id: "faux-1",
    provider: "faux",
    api: "faux",
    contextWindow: 100_000,
    maxTokens: 8_192,
  };
  const script = [
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" }),
    fauxAssistantMessage("## Goal\nMemoized handoff body."),
  ];
  const fakeApi = {
    taskId: 1,
    conversationId: 7,
    now: () => 1_000,
    snapshot: async (token: unknown) =>
      token === AgentDoc
        ? { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" }
        : {},
    models: {
      getModel: () => model,
      completeSimple: async () => {
        const response = script.shift();
        assert.ok(response);
        modelCalls++;
        return response;
      },
    },
    memo: async (name: string, ...rest: unknown[]) => {
      if (rest.length === 1) return memos.get(name);
      const candidate = rest[0];
      if (!memos.has(name)) memos.set(name, candidate);
      return memos.get(name);
    },
  } as unknown as HookApi;
  const extension = createCachedCompactionExtension({
    retry: () => ({ enabled: true, maxRetries: 2, baseDelayMs: 1 }),
    checkpoint: async () => ({ blocks: ["<directions>Durable scope</directions>"] }),
    onUsage: () => {
      usageReports++;
    },
  });
  const handlers = extension.hooks?.find((hook) => hook.task === "pi.compaction")
    ?.handlers as CompactionHooks;
  const beforeCompact = handlers.beforeCompact;
  assert.ok(beforeCompact);
  const compaction = {
    reason: "manual" as const,
    entries: [],
    messages: [userMsg("Summarize this earlier work")],
    firstKept: 50 as EntryId,
  };
  const first = await beforeCompact(compaction, fakeApi, BACKGROUND_CONTEXT);
  assert.equal(first?.kind, "summary");
  assert.equal(modelCalls, 2);
  assert.equal(usageReports, 2);

  const replay = await beforeCompact(compaction, fakeApi, BACKGROUND_CONTEXT);
  assert.deepEqual(replay, first);
  assert.equal(modelCalls, 2);
  assert.equal(usageReports, 2);
});

test("cached compaction retries a transient provider response", async () => {
  const events: CachedCompactionEvent[] = [];
  const th = await compactionHarness(
    events,
    {
      settings: {
        compaction: {
          enabled: true,
          keepRecentTokens: 15,
          reserveTokens: 1000,
          backgroundTokens: 0,
        },
      },
    },
    { retry: () => ({ enabled: true, maxRetries: 2, baseDelayMs: 1 }) },
  );
  try {
    th.faux.setResponses([
      fauxAssistantMessage("First turn response with enough words to compact."),
      fauxAssistantMessage("Second turn stays kept in the tail."),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" }),
      fauxAssistantMessage("Recovered cached summary."),
    ]);
    const conversation = await th.createConversation();
    await runTurn(th, conversation, undefined, "Turn one prompt");
    await runTurn(th, conversation, undefined, "Turn two prompt");
    const taskId = await conversation.compact(undefined, BACKGROUND_CONTEXT);
    await th.harness.waitForTask(taskId, BACKGROUND_CONTEXT);
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
    assert.equal(events.length, 1);
    assert.ok(
      (await compactionEntries(conversation)).some((entry) =>
        entryText(entry).includes("Recovered cached summary."),
      ),
    );
  } finally {
    await th.cleanup();
  }
});

test("overflow compaction summarizes only the older range with the same instruction", async () => {
  const events: CachedCompactionEvent[] = [];
  const calls: CapturedCall[] = [];
  const capture = captureFactory(calls);
  const th = await compactionHarness(events, {
    settings: {
      compaction: { enabled: true, keepRecentTokens: 15, reserveTokens: 1000, backgroundTokens: 0 },
      retry: { enabled: false },
    },
  });
  try {
    th.faux.setResponses([
      capture(fauxAssistantMessage("First turn content that will be compacted on overflow.")),
      capture(
        fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "prompt is too long: maximum context length exceeded",
        }),
      ),
      capture(fauxAssistantMessage("## Goal\nOverflow summary.")),
      capture(fauxAssistantMessage("Recovered after overflow.")),
    ]);
    const conversation = await th.createConversation();
    await runTurn(th, conversation, undefined, "First turn prompt");
    await runTurn(th, conversation, undefined, "Second turn prompt that overflows");
    assert.deepEqual(
      events.map((event) => event.reason),
      ["overflow"],
    );
    assert.equal(calls.length, 4);
    const compactionCall = calls[2];
    assert.ok(compactionCall);
    assert.equal(isNativeCompactionMessages(compactionCall.messages), false);
    const request = JSON.stringify(compactionCall.messages);
    assert.ok(request.includes("summary of the conversation above"));
    assert.ok(!request.includes("<kept-start>"));
    assert.ok(!request.includes("Second turn prompt that overflows"));
    const summaries = await compactionEntries(conversation);
    assert.equal(summaries.length, 1);
    const overflowSummary = summaries[0];
    assert.ok(overflowSummary);
    assert.ok(entryText(overflowSummary).includes("Overflow summary."));
  } finally {
    await th.cleanup();
  }
});

test("sequential compactions keep leading system prefix and carry only each new slice's files", async () => {
  const events: CachedCompactionEvent[] = [];
  const calls: CapturedCall[] = [];
  const capture = captureFactory(calls);
  const th = await compactionHarness(events);
  try {
    await writeFile(join(th.dir, "a.txt"), "file a");
    await writeFile(join(th.dir, "c.txt"), "file c");
    th.faux.setResponses([
      capture(
        fauxAssistantMessage(
          [
            fauxToolCall("read", { path: "a.txt" }),
            fauxToolCall("write", { path: "b.txt", content: "v1" }),
          ],
          { stopReason: "toolUse" },
        ),
      ),
      capture(fauxAssistantMessage("Finished round 1 with a.txt and b.txt.")),
      capture(fauxAssistantMessage("Round 2 answer stays in the kept tail for compaction one.")),
      capture(fauxAssistantMessage("## Goal\nCheckpoint one.")),
      capture(
        fauxAssistantMessage([fauxToolCall("read", { path: "c.txt" })], { stopReason: "toolUse" }),
      ),
      capture(fauxAssistantMessage("Finished round 3 reading c.txt.")),
      capture(fauxAssistantMessage("Round 4 answer stays in the kept tail for compaction two.")),
      capture(fauxAssistantMessage("## Goal\nCheckpoint two.")),
    ]);
    const conversation = await th.createConversation();
    await runTurn(th, conversation, undefined, "Round 1");
    await runTurn(th, conversation, undefined, "Round 2");
    const c1 = await conversation.compact(undefined, BACKGROUND_CONTEXT);
    await th.harness.waitForTask(c1, BACKGROUND_CONTEXT);
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
    await runTurn(th, conversation, undefined, "Round 3");
    await runTurn(th, conversation, undefined, "Round 4");
    const lastGenBeforeC2 = calls.at(-1);
    assert.ok(lastGenBeforeC2);
    const c2 = await conversation.compact(undefined, BACKGROUND_CONTEXT);
    await th.harness.waitForTask(c2, BACKGROUND_CONTEXT);
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
    const compact2Call = calls.at(-1);
    assert.ok(compact2Call);
    const prefix = compact2Call.messages.slice(0, -1);
    assert.deepEqual(prefix, lastGenBeforeC2.messages.slice(0, prefix.length));
    assert.match(JSON.stringify(prefix), /Checkpoint one/);
    assert.match(JSON.stringify(compact2Call.messages.at(-1)), /Rewrite any earlier summary/);
    assert.doesNotMatch(JSON.stringify(compact2Call.messages), /Round 4/);
    assert.equal(events.length, 2);
    assert.deepEqual(events[0]?.readFiles, ["a.txt"]);
    assert.deepEqual(events[0]?.modifiedFiles, ["b.txt"]);
    assert.deepEqual(events[1]?.readFiles, ["c.txt"]);
    assert.deepEqual(events[1]?.modifiedFiles, []);
    const summaries = await compactionEntries(conversation);
    assert.equal(summaries.length, 2);
    const secondEntry = summaries[1];
    assert.ok(secondEntry);
    const second = entryText(secondEntry);
    assert.equal(parseCompaction(second).files?.read, 1);
    assert.doesNotMatch(second, /a\.txt|b\.txt|c\.txt|modified-files|read-files/);
  } finally {
    await th.cleanup();
  }
});
