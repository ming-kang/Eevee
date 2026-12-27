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
  type SystemMessage,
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
import { estimateTokens } from "@eevee/protocol";
import {
  type CachedCompactionEvent,
  keptStart,
  summaryInstruction,
} from "../src/extensions/cached-compaction/index.ts";
import {
  type CachedCompactionOptions,
  checkpointSummary,
  createCachedCompactionExtension,
  createCodingToolsExtension,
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

function systemMsg(prompt: string, timestamp = 1): SystemMessage {
  return { role: "system", content: "", sections: { base: prompt }, timestamp };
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

test("keptStart formats user/assistant previews, truncates at 400 chars, and counts duplicates", () => {
  const repeated = userMsg("continue", 10);
  const reply = assistantMsg(
    [
      { type: "text", text: "checking" },
      { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
    ],
    "toolUse",
    11,
  );
  const tailDuplicate = userMsg("continue", 10);
  const conversation: Message[] = [
    systemMsg("sys", 1),
    userMsg("continue", 10),
    repeated,
    reply,
    tailDuplicate,
  ];
  assert.deepEqual(keptStart(conversation, [repeated, reply, tailDuplicate]), {
    text: "continue",
    fromEnd: 2,
    count: 3,
  });
  assert.deepEqual(keptStart(conversation, [reply, tailDuplicate]), {
    text: "checking\n[tool call: read a.ts]",
    fromEnd: 1,
    count: 2,
  });
  const longMsg = userMsg("x".repeat(450), 20);
  const longBoundary = keptStart([systemMsg("sys"), longMsg], [longMsg]);
  assert.equal(longBoundary?.text.length, 401);
  assert.equal(longBoundary?.text.endsWith("…"), true);
  const sysMsg = systemMsg("delta", 21);
  const skipped = keptStart([systemMsg("sys"), sysMsg, longMsg], [sysMsg, longMsg]);
  assert.equal(skipped?.count, 1);
  assert.ok(skipped?.text.startsWith("xxxx"));
});

test("summaryInstruction embeds the kept-start block, kept count, and user focus", () => {
  const prompt = summaryInstruction(
    { text: "[tool call: read a.ts]", fromEnd: 2, count: 4 },
    "keep error traces",
  );
  const block = prompt.match(/<kept-start>\n([\s\S]*?)\n<\/kept-start>/)?.[1];
  assert.equal(block, "[tool call: read a.ts]");
  assert.match(prompt, /\b4\b/);
  assert.ok(prompt.includes("keep error traces"));
  assert.match(
    prompt,
    /## Current State[\s\S]*## Decisions & Failed Approaches[\s\S]*## Verification[\s\S]*## Continuation/,
  );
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
          { type: "toolCall", id: "c6", name: "read", arguments: { path: "eevee:m-27" } },
          { type: "toolCall", id: "c7", name: "read", arguments: { path: "eevee:guide/genui" } },
        ],
        "toolUse",
      ),
    ]),
    makeEntry(3, "pi.tool_result", [
      toolResultMsg("c1", "read", "ok"),
      toolResultMsg("c2", "edit", "ok"),
      toolResultMsg("c3", "write", "ok"),
      { ...toolResultMsg("c5", "edit", "failed"), isError: true },
      toolResultMsg("c6", "read", "original"),
      toolResultMsg("c7", "read", "guide"),
    ]),
    makeEntry(4, "pi.assistant", [
      assistantMsg(
        [{ type: "toolCall", id: "c4", name: "write", arguments: { path: "ignored-error.ts" } }],
        "error",
      ),
    ]),
  ];
  const result = checkpointSummary(
    "## Goal\nShip it\n\n<read-files>\nhallucinated.ts\n</read-files>",
    extractFileOps(entries),
  );
  assert.deepEqual(result.readFiles, ["new-read.ts"]);
  assert.deepEqual(result.modifiedFiles, ["shared.ts", "written.ts"]);
  assert.ok(!result.summary.includes("hallucinated.ts"));
  assert.ok(!result.summary.includes("old-read.ts"));
  assert.ok(!result.summary.includes("old-mod.ts"));
  assert.ok(result.summary.includes("<read-files>\nnew-read.ts\n</read-files>"));
  assert.ok(result.summary.includes("<modified-files>\nshared.ts\nwritten.ts\n</modified-files>"));
});

test("checkpointSummary bounds file lists, prioritizes whole modified paths and marks omission", () => {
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
  const fileTokens = (summary: string) =>
    estimateTokens(
      summary.slice(summary.indexOf("<read-files>"), summary.lastIndexOf("\n</handoff>")),
    );

  const crowded = checkpointSummary("Body.", fileOps(manyModified, manyRead));
  assert.deepEqual(crowded.modifiedFiles, [...manyModified].sort());
  assert.deepEqual(crowded.readFiles, [...manyRead].sort());
  const crowdedModified = crowded.summary.match(
    /<modified-files>\n([\s\S]*?)\n<\/modified-files>/,
  )?.[1];
  const crowdedRead = crowded.summary.match(/<read-files>\n([\s\S]*?)\n<\/read-files>/)?.[1];
  const modifiedLines = crowdedModified?.split("\n") ?? [];
  assert.match(modifiedLines.at(-1) ?? "", /^\(\+\d+ more\)$/);
  assert.ok(modifiedLines.length > 5);
  for (const line of modifiedLines.slice(0, -1)) assert.ok(manyModified.includes(line));
  const crowdedReadLines = crowdedRead?.split("\n") ?? [];
  assert.equal(crowdedReadLines.at(-1), `(+${manyRead.length - crowdedReadLines.length + 1} more)`);
  assert.ok(crowdedReadLines.length <= 2);
  assert.ok(modifiedLines.length > crowdedReadLines.length * 10);
  assert.ok(fileTokens(crowded.summary) <= 1024);

  const partial = checkpointSummary("Body.", fileOps(manyModified.slice(0, 5), manyRead));
  const partialRead = partial.summary.match(/<read-files>\n([\s\S]*?)\n<\/read-files>/)?.[1];
  const partialReadLines = partialRead?.split("\n") ?? [];
  assert.match(partialReadLines.at(-1) ?? "", /^\(\+\d+ more\)$/);
  for (const line of partialReadLines.slice(0, -1)) assert.ok(manyRead.includes(line));
  assert.ok(
    partial.summary.includes(
      `<modified-files>\n${manyModified.slice(0, 5).join("\n")}\n</modified-files>`,
    ),
  );
  assert.ok(fileTokens(partial.summary) <= 1024);
});

test("cached success skips recovery snapshot and checkpoint on later requests", async (t) => {
  const events: CachedCompactionEvent[] = [];
  let checkpointCalls = 0;
  let snapshotCalls = 0;
  const th = await compactionHarness(
    events,
    {},
    {
      snapshot: async (id, context, at) => {
        snapshotCalls++;
        return (await th.harness.conversation(id, context))?.context(context, { at });
      },
      checkpoint: async () => {
        checkpointCalls++;
        return { blocks: ["<scope>Keep the public API.</scope>"] };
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
  snapshotCalls = 0;
  await runTurn(th, conversation, [fauxAssistantMessage("Next answer.")], "Next turn");
  assert.equal(checkpointCalls, 0);
  assert.equal(snapshotCalls, 0);
});

async function compactionHarness(
  events: CachedCompactionEvent[],
  options: Pick<TestHarnessOptions, "settings" | "model"> = {},
  overrides: CachedCompactionOptions = {},
) {
  const cached = createCachedCompactionExtension({
    snapshot: async (id, context, at) =>
      (await th.harness.conversation(id, context))?.context(context, { at }),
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
    assert.deepEqual(
      compactCall.messages.slice(0, lastGenCall.messages.length),
      lastGenCall.messages,
    );
    assert.equal(compactCall.options?.sessionId, lastGenCall.options?.sessionId);
    assert.notEqual(compactCall.options?.sessionId, undefined);
    assert.notEqual(compactCall.options?.cacheRetention, "none");
    assert.equal(compactCall.options?.disableContinuation, true);
    assert.equal(compactCall.options?.maxTokens, undefined);
    const instruction = compactCall.messages.at(-1);
    assert.equal(instruction?.role, "user");
    const instructionText = contentText(instruction.content);
    assert.ok(/<kept-start>\n[\s\S]*\n<\/kept-start>/.test(instructionText));
    assert.ok(instructionText.includes("focus on auth"));

    const summaries = await compactionEntries(conversation);
    assert.equal(summaries.length, 1);
    const onlySummary = summaries[0];
    assert.ok(onlySummary);
    const summaryText = entryText(onlySummary);
    assert.ok(summaryText.includes("## Goal\nVerify cached compaction works cleanly."));
    assert.ok(summaryText.includes("<read-files>\nalpha.txt\n</read-files>"));
    assert.ok(summaryText.includes("<modified-files>\nbeta.txt\n</modified-files>"));
    assert.equal(events.length, 1);
    assert.equal(events[0]?.reason, "manual");
    assert.deepEqual(events[0]?.model, { provider: "faux", modelId: "faux-1" });
    assert.deepEqual(events[0]?.readFiles, ["alpha.txt"]);
    assert.deepEqual(events[0]?.modifiedFiles, ["beta.txt"]);
  } finally {
    await th.cleanup();
  }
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

test("a mismatched snapshot uses just the selected history and keeps the same checkpoint", async (t) => {
  const calls: CapturedCall[] = [];
  const capture = captureFactory(calls);
  const th = await compactionHarness(
    [],
    {},
    {
      snapshot: async () => ({
        head: undefined,
        entries: [],
        contributions: [],
        messages: [systemMsg("other"), userMsg("unrelated work")],
      }),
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
  assert.match(entryText(summary), /<ticket>Keep the scope<\/ticket>\s+Recorded earlier work\./);
});

test("a handoff wrapped in its own tags keeps the summary and drops only the carried blocks", () => {
  const { summary } = checkpointSummary(
    '<handoff source="eevee">\n<ticket>Restated scope</ticket>\n\n## Goal\nShip it.\n</handoff>',
    extractFileOps([]),
    ["<ticket>Keep the scope</ticket>"],
  );
  assert.equal(
    summary,
    '<handoff source="eevee">\n<ticket>Keep the scope</ticket>\n\n## Goal\nShip it.\n</handoff>',
  );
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
  assert.match(entryText(summary), /<ticket>Keep the scope<\/ticket>\s+## Goal\nRecovered\./);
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
      snapshot: undefined,
      retry: () => ({ enabled: false, maxRetries: 0, baseDelayMs: 1 }),
      checkpoint: async () => {
        checkpointCalls++;
        return { blocks: ["<scope>Keep the public API.</scope>"] };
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
  assert.ok(handoff.includes("<scope>Keep the public API.</scope>"));
  assert.ok(handoff.includes("## Goal\nSecond attempt handoff."));
  assert.ok(handoff.includes("<read-files>\nalpha.txt\n</read-files>"));
  assert.ok(!handoff.includes("Truncated cached."));
  assert.equal(handoff.split("<scope>").length, 2);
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
    checkpoint: async () => ({ blocks: ["<scope>Durable scope</scope>"] }),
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
    assert.deepEqual(
      compact2Call.messages.slice(0, lastGenBeforeC2.messages.length),
      lastGenBeforeC2.messages,
    );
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
    assert.match(second, /<read-files>\nc\.txt\n<\/read-files>/);
    assert.doesNotMatch(second, /a\.txt|b\.txt|modified-files/);
  } finally {
    await th.cleanup();
  }
});
