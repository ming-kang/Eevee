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
  CompactionEntry,
  type EntryId,
  type EntryRecord,
  SystemEntry,
} from "@earendil-works/pi-durable";
import {
  CACHED_COMPACTION_EXTENSION,
  type CachedCompactionEvent,
  checkpointSummary,
  createCachedCompactionExtension,
  createCodingToolsExtension,
  extractFileOps,
  keptStart,
  reconstructConversationMessages,
  summaryInstruction,
} from "../src/index.ts";
import { createTestHarness, runTurn } from "./harness.ts";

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
});

test("extractFileOps and checkpointSummary track direct and prior compaction files", () => {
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
        ],
        "toolUse",
      ),
    ]),
    makeEntry(3, "pi.tool_result", [
      toolResultMsg("c1", "read", "ok"),
      toolResultMsg("c2", "edit", "ok"),
      toolResultMsg("c3", "write", "ok"),
      { ...toolResultMsg("c5", "edit", "failed"), isError: true },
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
  assert.deepEqual(result.readFiles, ["new-read.ts", "old-read.ts"]);
  assert.deepEqual(result.modifiedFiles, ["old-mod.ts", "shared.ts", "written.ts"]);
  assert.ok(!result.summary.includes("hallucinated.ts"));
  assert.ok(result.summary.includes("<read-files>\nnew-read.ts\nold-read.ts\n</read-files>"));
  assert.ok(
    result.summary.includes(
      "<modified-files>\nold-mod.ts\nshared.ts\nwritten.ts\n</modified-files>",
    ),
  );
});

test("reconstructConversationMessages mirrors leadWithSystem, edits, tool ordering, and head dedupe", () => {
  const baseSys = systemMsg("base prompt", 2);
  const u1 = userMsg("turn 1", 1);
  const a1 = assistantMsg(
    [
      { type: "toolCall", id: "c1", name: "read", arguments: { path: "x.ts" } },
      { type: "toolCall", id: "c2", name: "read", arguments: { path: "y.ts" } },
    ],
    "toolUse",
    3,
  );
  const tr2 = toolResultMsg("c2", "read", "y", undefined, 4);
  const droppedErr = assistantMsg([{ type: "text", text: "boom" }], "error", 5);
  const u2 = userMsg("turn 2", 6);
  const u3 = userMsg("turn 3", 7);
  const head = makeEntry(8, CompactionEntry.kind, [userMsg("<summary>prev</summary>", 8)], {
    head: 1 as EntryId,
  });
  const summarized: EntryRecord[] = [
    head,
    makeEntry(1, "pi.user", [u1]),
    makeEntry(2, SystemEntry.kind, [baseSys]),
    makeEntry(3, "pi.assistant", [a1]),
    makeEntry(4, "pi.tool-result", [tr2]),
    makeEntry(5, "pi.assistant", [droppedErr]),
  ];
  const kept: EntryRecord[] = [
    makeEntry(6, "pi.user", [u2]),
    makeEntry(7, "pi.user", [u3], { edits: [{ target: 1 as EntryId, action: "omit" }] }),
    head,
    makeEntry(9, SystemEntry.kind, [systemMsg("post-head baseline", 9)], {
      edits: [{ target: 2 as EntryId, action: "omit" }],
    }),
  ];
  const reconstructed = reconstructConversationMessages(summarized, kept);
  assert.equal(reconstructed.messages[0]?.role, "system");
  assert.deepEqual((reconstructed.messages[0] as SystemMessage).sections, {
    base: "post-head baseline",
  });
  assert.equal(
    reconstructed.messages.some((m) => m.role === "user" && contentText(m.content) === "turn 1"),
    false,
  );
  assert.equal(
    reconstructed.messages.some((m) => m.role === "assistant" && m.stopReason === "error"),
    false,
  );
  const assistantIndex = reconstructed.messages.indexOf(a1);
  assert.ok(assistantIndex > 0);
  const firstResult = reconstructed.messages[assistantIndex + 1] as ToolResultMessage;
  const secondResult = reconstructed.messages[assistantIndex + 2] as ToolResultMessage;
  assert.equal(firstResult.toolCallId, "c1");
  assert.equal(firstResult.isError, true);
  assert.equal(secondResult.toolCallId, "c2");
  assert.equal(
    reconstructed.messages.filter(
      (m) => m.role === "user" && contentText(m.content).includes("<summary>prev</summary>"),
    ).length,
    1,
  );
  assert.ok(reconstructed.keptMessages.includes(u2) && reconstructed.keptMessages.includes(u3));
});

test("manual compaction hits cached prefix with same sessionId, tracks file ops, and fires onCompact", async () => {
  const events: CachedCompactionEvent[] = [];
  const calls: CapturedCall[] = [];
  const capture = captureFactory(calls);
  const cachedExt = createCachedCompactionExtension({ onCompact: (event) => events.push(event) });
  assert.equal(cachedExt.name, CACHED_COMPACTION_EXTENSION);
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension(), cachedExt],
    settings: compactionSettings,
  });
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
    assert.ok(settled.state.outcome.result.submissionId !== undefined);
    await conversation.waitForIdle(BACKGROUND_CONTEXT);

    const compactCall = calls.at(-1);
    assert.ok(compactCall);
    assert.equal(calls.length, 4);
    assert.ok(compactCall.messages.length > lastGenCall.messages.length);
    assert.deepEqual(
      compactCall.messages.slice(0, lastGenCall.messages.length),
      lastGenCall.messages,
    );
    assert.equal(compactCall.options?.sessionId, lastGenCall.options?.sessionId);
    assert.notEqual(compactCall.options?.sessionId, undefined);
    assert.notEqual(compactCall.options?.cacheRetention, "none");
    assert.equal(compactCall.options?.disableContinuation, true);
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

test("automatic threshold compaction uses cached compaction hook", async () => {
  const events: CachedCompactionEvent[] = [];
  const calls: CapturedCall[] = [];
  const capture = captureFactory(calls);
  const th = await createTestHarness({
    extensions: [
      createCodingToolsExtension(),
      createCachedCompactionExtension({ onCompact: (event) => events.push(event) }),
    ],
    model: { contextWindow: 600, maxTokens: 256 },
    settings: {
      compaction: { enabled: true, reserveTokens: 350, keepRecentTokens: 20, backgroundTokens: 0 },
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
    const gen1 = calls[0];
    assert.ok(gen1);
    await runTurn(
      th,
      conversation,
      undefined,
      "Follow up question triggering threshold compaction.",
    );
    assert.equal(events.length, 1);
    assert.equal(events[0]?.reason, "threshold");
    assert.deepEqual(events[0]?.model, { provider: "faux", modelId: "faux-1" });
    const compactCall = calls[1];
    assert.ok(compactCall);
    assert.deepEqual(compactCall.messages.slice(0, gen1.messages.length), gen1.messages);
    assert.equal(compactCall.options?.sessionId, gen1.options?.sessionId);
    assert.notEqual(compactCall.options?.cacheRetention, "none");
    assert.equal(compactCall.options?.disableContinuation, true);
    const summaries = await compactionEntries(conversation);
    assert.equal(summaries.length, 1);
    const thresholdSummary = summaries[0];
    assert.ok(thresholdSummary);
    assert.ok(entryText(thresholdSummary).includes("Threshold cached summary."));
  } finally {
    await th.cleanup();
  }
});

test("toolCall or error responses during cached compaction fall back cleanly to native compaction", async () => {
  for (const badResponse of [
    fauxAssistantMessage([fauxToolCall("read", { path: "nope.txt" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "transient failure" }),
  ]) {
    const events: CachedCompactionEvent[] = [];
    const calls: CapturedCall[] = [];
    const capture = captureFactory(calls);
    const th = await createTestHarness({
      extensions: [
        createCodingToolsExtension(),
        createCachedCompactionExtension({ onCompact: (event) => events.push(event) }),
      ],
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
      th.faux.setResponses([
        capture(fauxAssistantMessage("First turn response with enough words to compact.")),
        capture(fauxAssistantMessage("Second turn stays kept in the tail.")),
        capture(badResponse),
        capture(fauxAssistantMessage("## Goal\nNative fallback summary.")),
      ]);
      const conversation = await th.createConversation();
      await runTurn(th, conversation, undefined, "Turn one prompt");
      await runTurn(th, conversation, undefined, "Turn two prompt");
      const taskId = await conversation.compact(undefined, BACKGROUND_CONTEXT);
      const settled = await th.harness.waitForTask(taskId, BACKGROUND_CONTEXT);
      assert.equal(settled.state.outcome.status, "completed");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
      assert.equal(events.length, 0);
      assert.equal(calls.length, 4);
      const nativeCall = calls[3];
      assert.ok(nativeCall);
      assert.equal(nativeCall.options?.cacheRetention, "none");
      assert.equal(isNativeCompactionMessages(nativeCall.messages), true);
      const summaries = await compactionEntries(conversation);
      assert.equal(summaries.length, 1);
      const fallbackSummary = summaries[0];
      assert.ok(fallbackSummary);
      assert.ok(entryText(fallbackSummary).includes("Native fallback summary."));
    } finally {
      await th.cleanup();
    }
  }
});

test("cached compaction retries a transient provider response before falling back", async () => {
  const events: CachedCompactionEvent[] = [];
  const th = await createTestHarness({
    extensions: [
      createCodingToolsExtension(),
      createCachedCompactionExtension({ onCompact: (event) => events.push(event) }),
    ],
    settings: {
      compaction: { enabled: true, keepRecentTokens: 15, reserveTokens: 1000, backgroundTokens: 0 },
    },
  });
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
  const th = await createTestHarness({
    extensions: [
      createCodingToolsExtension(),
      createCachedCompactionExtension({ onCompact: (event) => events.push(event) }),
    ],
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

test("sequential compactions keep leading system prefix and accumulate file operations", async () => {
  const events: CachedCompactionEvent[] = [];
  const calls: CapturedCall[] = [];
  const capture = captureFactory(calls);
  const th = await createTestHarness({
    extensions: [
      createCodingToolsExtension(),
      createCachedCompactionExtension({ onCompact: (event) => events.push(event) }),
    ],
    settings: compactionSettings,
  });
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
    assert.equal(compact2Call.messages[0]?.role, "system");
    assert.deepEqual(
      compact2Call.messages.slice(0, lastGenBeforeC2.messages.length),
      lastGenBeforeC2.messages,
    );
    assert.equal(events.length, 2);
    assert.deepEqual(events[0]?.readFiles, ["a.txt"]);
    assert.deepEqual(events[0]?.modifiedFiles, ["b.txt"]);
    assert.deepEqual(events[1]?.readFiles, ["a.txt", "c.txt"]);
    assert.deepEqual(events[1]?.modifiedFiles, ["b.txt"]);
    const summaries = await compactionEntries(conversation);
    assert.equal(summaries.length, 2);
    const secondEntry = summaries[1];
    assert.ok(secondEntry);
    const secondSummary = entryText(secondEntry);
    assert.ok(secondSummary.includes("<read-files>\na.txt\nc.txt\n</read-files>"));
    assert.ok(secondSummary.includes("<modified-files>\nb.txt\n</modified-files>"));
  } finally {
    await th.cleanup();
  }
});
