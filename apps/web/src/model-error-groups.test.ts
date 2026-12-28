import assert from "node:assert/strict";
import { test } from "node:test";
import {
  asConversationView,
  BACKGROUND_CONTEXT,
  ConversationTranscript,
  type ConversationViewPayload,
  type EntryId,
  type EntryModelMessagePayload,
  type EntryRecordPayload,
  type LiveState,
} from "@eevee/protocol";
import { groupModelErrorItems, type ModelAttempt } from "./model-error-groups.ts";
import { failureLabels, failureSection } from "./run-feedback.ts";
import {
  isToolStep,
  type Prose,
  reduceSettledTranscript,
  reduceTranscript,
  splitLiveTranscript,
  stoppedBetweenReplies,
  type TranscriptItem,
} from "./transcript.ts";
import { reduceTranscriptItems } from "./transcript-history.ts";

type Msg = EntryModelMessagePayload;

const e = (
  id: number,
  model: Msg[],
  kind = "pi.assistant",
  byTaskId?: number,
): EntryRecordPayload => ({
  id,
  conversationId: 1,
  kind,
  model,
  ...(byTaskId !== undefined ? { byTaskId } : {}),
});
const u = (text: string, at = 1000): Msg => ({ role: "user", content: text, timestamp: at });
const a = (content: unknown = "ok", extra: Partial<Msg> = {}): Msg => ({
  role: "assistant",
  content:
    typeof content === "string" && content !== "" ? [{ type: "text", text: content }] : content,
  stopReason: "stop",
  ...extra,
});
const fail = (message: string, partial?: string): Msg =>
  a(partial ? [{ type: "text", text: partial }] : [], {
    stopReason: "error",
    errorMessage: message,
  });
const call = (id: string, name = "read") => ({
  type: "toolCall",
  id,
  name,
  arguments: { path: "note.txt" },
});

const liveWith = (value: Record<string, unknown>) => value as unknown as LiveState;
const idle: LiveState = {};

function itemsOf(entries: readonly EntryRecordPayload[], live?: LiveState): TranscriptItem[] {
  return [...reduceTranscript(entries, live)];
}

function errorItems(items: readonly TranscriptItem[]): Prose[] {
  return items.filter((item): item is Prose => item.kind === "error");
}

function singleGroupResult(entries: readonly EntryRecordPayload[], live: LiveState = idle) {
  const all = itemsOf(entries, live);
  return groupModelErrorItems(all, [], live);
}

const attemptIds = (attempts?: readonly ModelAttempt[]) => attempts?.map((item) => item.entryId);

test("auto retry recovery removes every failed attempt and its partial text from body", () => {
  const entries = [
    e(1, [u("Start")], "pi.user"),
    e(2, [fail("HTTP 503 upstream req-A", "partial draft one")], "pi.assistant", 12),
    e(3, [fail("fetch failed ECONNRESET req-B")], "pi.assistant", 12),
    e(4, [a("Final answer")], "pi.assistant", 12),
  ];
  const snapshot = structuredClone(entries);
  const result = singleGroupResult(entries);
  assert.equal(errorItems(result.prefix).length, 0);
  assert.deepEqual(
    result.prefix
      .filter((item): item is Prose => item.kind === "assistant")
      .map((item) => item.text),
    ["Final answer"],
  );
  assert.equal(result.attempts, undefined);
  assert.deepEqual(entries, snapshot);
});

test("pure toolUse retry recovery removes prior attempt errors without needing an assistant text row", () => {
  const entries = [
    e(1, [u("Do it")], "pi.user"),
    e(2, [fail("503 try one")], "pi.assistant", 12),
    e(3, [a([call("c1", "read")], { stopReason: "toolUse" })], "pi.assistant", 12),
    e(
      4,
      [{ role: "toolResult", toolCallId: "c1", toolName: "read", content: "data" }],
      "pi.tool-result",
      15,
    ),
    e(5, [a("All done")], "pi.assistant", 16),
  ];
  const result = singleGroupResult(entries);
  assert.equal(errorItems(result.prefix).length, 0);
  const steps = result.prefix
    .flatMap((item) => (item.kind === "worked" ? item.steps : []))
    .filter(isToolStep);
  assert.deepEqual(
    steps.map((step) => [step.name, step.status]),
    [["read", "done"]],
  );
});

test("bottom-latest hides current runFailure attempts in body and returns all loaded attempts for bottom", () => {
  const entries = [
    e(1, [u("Run")], "pi.user"),
    e(2, [fail("503 one", "draft words")], "pi.assistant", 12),
    e(3, [fail("503 two")], "pi.assistant", 12),
    e(4, [fail("503 three")], "pi.assistant", 12),
    e(5, [fail("503 four")], "pi.assistant", 12),
  ];
  const live = liveWith({
    runFailure: { taskId: 12, inputs: [11], reason: "model_error", detail: "503 four", first: 1 },
  });
  const result = singleGroupResult(entries, live);
  assert.equal(errorItems(result.prefix).length, 0);
  assert.deepEqual(attemptIds(result.attempts), [2, 3, 4, 5]);
  assert.equal(result.attempts?.[0]?.partial, "draft words");
  assert.equal(result.attempts?.[3]?.text, "503 four");

  const nonRetry = singleGroupResult(
    [e(1, [u("Hi")], "pi.user"), e(2, [fail("401 invalid key")], "pi.assistant", 8)],
    liveWith({
      runFailure: {
        taskId: 8,
        inputs: [],
        reason: "model_error",
        detail: "401 invalid key",
        first: 1,
      },
    }),
  );
  assert.equal(errorItems(nonRetry.prefix).length, 0);
  assert.equal(nonRetry.attempts?.length, 1);
});

test("bottom-latest still leaves non-entry runFailure reasons to bottom without inventing attempts", () => {
  const entries = [e(1, [u("Long task")], "pi.user")];
  const all = itemsOf(entries);
  for (const reason of ["turn_limit", "no_model", "interrupted"]) {
    const result = groupModelErrorItems(
      all,
      [],
      liveWith({ runFailure: { taskId: 99, inputs: [], reason, detail: "why", first: 1 } }),
    );
    assert.equal(result.prefix, all);
    assert.equal(result.attempts, undefined);
  }
});

test("active retry backoff suppresses attempt errors in body and reports no bottom attempts", () => {
  const entries = [
    e(1, [u("Go")], "pi.user"),
    e(2, [fail("timeout 1")], "pi.assistant", 12),
    e(3, [fail("timeout 2")], "pi.assistant", 12),
  ];
  const live = liveWith({
    run: { taskId: 12, inputs: [], turns: 0 },
    generation: { attempt: 2, retry: { from: 100, at: 5000, error: "timeout 2" } },
  });
  const result = singleGroupResult(entries, live);
  assert.equal(errorItems(result.prefix).length, 0);
  assert.equal(result.attempts, undefined);
});

test("manual continue retry success exits attempts from body even with new task id and no new user entry", () => {
  const entries = [
    e(1, [u("Original")], "pi.user"),
    e(2, [fail("E1")], "pi.assistant", 12),
    e(3, [fail("E2")], "pi.assistant", 12),
    e(4, [a("Worked after manual retry")], "pi.assistant", 25),
  ];
  assert.equal(errorItems(singleGroupResult(entries).prefix).length, 0);
});

test("later unrelated user turn success does not erase earlier unresolved failure, even with identical text", () => {
  const entries = [
    e(1, [u("First")], "pi.user"),
    e(2, [fail("503 same")], "pi.assistant", 10),
    e(3, [fail("503 same")], "pi.assistant", 10),
    e(4, [u("Second")], "pi.user"),
    e(5, [fail("503 same")], "pi.assistant", 20),
    e(6, [fail("503 same")], "pi.assistant", 20),
    e(7, [a("Second succeeded")], "pi.assistant", 21),
  ];
  const result = singleGroupResult(entries);
  const errors = errorItems(result.prefix);
  assert.equal(errors.length, 1);
  assert.deepEqual(errors[0]?.attempts && attemptIds(errors[0].attempts), [2, 3]);
  const firstErrorPos = result.prefix.findIndex((item) => item.kind === "error");
  const secondUserPos = result.prefix.findIndex((item) => item.key === "4:0");
  assert.ok(firstErrorPos !== -1 && firstErrorPos < secondUserPos);

  const bothUnresolved = singleGroupResult(entries.slice(0, 6));
  assert.equal(errorItems(bothUnresolved.prefix).length, 2);
  assert.notEqual(
    errorItems(bothUnresolved.prefix)[0]?.key,
    errorItems(bothUnresolved.prefix)[1]?.key,
  );
});

test("notice, question and gap are boundaries for cross-task continuation recovery", () => {
  const base = [e(1, [u("First")], "pi.user"), e(2, [fail("boom")], "pi.assistant", 10)];
  const tailAssistant = e(4, [a("Later run reply")], "pi.assistant", 20);
  const middleCases: TranscriptItem[][] = [
    [{ kind: "notice", key: "n", text: "Worker replied" }],
    [{ kind: "notice", key: "n", text: "Answered", questionId: 1 as never }],
    [{ kind: "gap", key: "gap:2:4", after: 2, before: 4 }],
    [{ kind: "compaction", key: "c", entryId: 1, text: "summary", sections: [] }],
  ];
  for (const middle of middleCases) {
    const all = [...itemsOf(base), ...middle, ...itemsOf([tailAssistant])];
    const result = groupModelErrorItems(all, [], idle);
    const errors = errorItems(result.prefix);
    if (middle[0]?.kind === "compaction") {
      assert.equal(errors.length, 0);
    } else {
      assert.equal(errors.length, 1);
      assert.equal(errors[0]?.attempts?.length, 1);
    }
  }
});

test("question card row acts as a question boundary", () => {
  const raw = itemsOf([
    e(1, [u("First")], "pi.user"),
    e(2, [fail("failed")], "pi.assistant", 10),
    e(5, [a("Answered")], "pi.assistant", 30),
  ]);
  const questionItem: TranscriptItem = {
    kind: "question",
    key: "question:1",
    text: "Pick one",
    item: {
      id: 1 as never,
      ticketId: "t-1" as never,
      status: "answered",
      items: [],
      createdAt: 1,
    } as never,
  };
  const all = [raw[1], questionItem, raw.at(-1)].filter(
    (x): x is TranscriptItem => x !== undefined,
  );
  const result = groupModelErrorItems(all, [], idle);
  assert.equal(errorItems(result.prefix).length, 1);
});

test("same-task recovery works across a gap, cross-task continuation does not", () => {
  const gap: TranscriptItem = { kind: "gap", key: "gap:2:4", after: 2, before: 4 };
  const before = itemsOf([e(1, [u("Hi")], "pi.user"), e(2, [fail("net")], "pi.assistant", 10)]);
  const sameTaskAfter = itemsOf([e(5, [a("Done by same task")], "pi.assistant", 10)]);
  const crossTaskAfter = itemsOf([e(5, [a("Done by other task")], "pi.assistant", 30)]);
  assert.equal(
    errorItems(groupModelErrorItems([...before, gap, ...sameTaskAfter], [], idle).prefix).length,
    0,
  );
  const cross = groupModelErrorItems([...before, gap, ...crossTaskAfter], [], idle);
  assert.equal(errorItems(cross.prefix).length, 1);
  assert.ok(cross.prefix.some((item) => item.kind === "gap"));
});

test("user stop during backoff or mid-stream does not surface connection error boxes", () => {
  const backoffEntries = [
    e(1, [u("Stop in backoff")], "pi.user"),
    e(2, [fail("Connection timed out")], "pi.assistant", 12),
  ];
  const abortLive = liveWith({
    runFailure: { taskId: 12, inputs: [11], reason: "aborted", first: 1 },
  });
  const backoff = singleGroupResult(backoffEntries, abortLive);
  assert.equal(errorItems(backoff.prefix).length, 0);
  assert.equal(stoppedBetweenReplies(backoff.prefix, abortLive), true);

  const midstream = singleGroupResult(
    [
      e(1, [u("Stop streaming")], "pi.user"),
      e(2, [fail("E1")], "pi.assistant", 12),
      e(3, [a("partial before stop", { stopReason: "aborted" })], "pi.assistant", 12),
      e(4, [u("Next prompt")], "pi.user"),
      e(5, [a("Next answer")], "pi.assistant", 30),
    ],
    idle,
  );
  assert.equal(errorItems(midstream.prefix).length, 0);
  assert.ok(
    midstream.prefix.some((item) => item.kind === "assistant" && item.completion === "aborted"),
  );
});

test("failed attempt partial text stays in diagnostics attempts and labels classify auth/quota correctly", () => {
  const unresolved = singleGroupResult([
    e(1, [u("Try")], "pi.user"),
    e(2, [{ ...fail("401 Unauthorized", "half sentence"), timestamp: 1000 }], "pi.assistant", 12),
    e(3, [{ ...fail("401 Unauthorized again"), timestamp: 1001 }], "pi.assistant", 12),
  ]);
  const errors = errorItems(unresolved.prefix);
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.key, "error:2:0");
  assert.deepEqual(errors[0]?.attempts, [
    { entryId: 2, at: 1000, text: "401 Unauthorized", partial: "half sentence" },
    { entryId: 3, at: 1001, text: "401 Unauthorized again" },
  ] satisfies ModelAttempt[]);
  assert.equal(failureLabels("model_error", errors[0]?.text)[0], "Authentication failed");
  assert.equal(failureSection("model_error", errors[0]?.text), "providers");

  const toolFail = itemsOf([
    e(1, [u("Read")], "pi.user"),
    e(2, [a([call("c9", "read")], { stopReason: "toolUse" })], "pi.assistant", 12),
    e(
      3,
      [
        {
          role: "toolResult",
          toolCallId: "c9",
          toolName: "read",
          isError: true,
          content: "ENOENT",
        },
      ],
      "pi.tool-result",
      15,
    ),
  ]);
  assert.equal(errorItems(groupModelErrorItems(toolFail, [], idle).prefix).length, 0);
});

test("fallback without byTaskId only merges adjacent error entries and never across user turns", () => {
  const adjacent = singleGroupResult([
    e(1, [u("Hi")], "pi.user"),
    e(2, [fail("X")]),
    e(3, [fail("Y")]),
  ]);
  assert.equal(errorItems(adjacent.prefix).length, 1);
  assert.equal(errorItems(adjacent.prefix)[0]?.attempts?.length, 2);

  const splitByUser = singleGroupResult([
    e(2, [fail("X")]),
    e(3, [u("new")], "pi.user"),
    e(4, [fail("Y")]),
  ]);
  assert.equal(errorItems(splitByUser.prefix).length, 2);
});

test("preserves input references on clean prefix/tail and stable output reference across token ticks", () => {
  const clean = [e(1, [u("Hi")], "pi.user"), e(2, [a("ok")])];
  const cleanPrefix = itemsOf(clean);
  const cleanTail = itemsOf(clean);
  const cleanResult = groupModelErrorItems(
    cleanPrefix,
    cleanTail,
    liveWith({
      generation: { message: { role: "assistant", content: [{ type: "text", text: "tok" }] } },
    }),
  );
  assert.equal(cleanResult.prefix, cleanPrefix);
  assert.equal(cleanResult.tail, cleanTail);

  const prefixSource = itemsOf([
    e(1, [u("Hi")], "pi.user"),
    e(2, [fail("one")], "pi.assistant", 12),
    e(3, [a("recovered")], "pi.assistant", 12),
  ]);
  const tailSource = itemsOf([e(4, [a("more")], "pi.assistant", 12)]);
  const first = groupModelErrorItems(prefixSource, tailSource, idle);
  const second = groupModelErrorItems(
    prefixSource,
    tailSource,
    liveWith({
      generation: {
        attempt: 1,
        message: { role: "assistant", content: [{ type: "text", text: "tick" }] },
      },
    }),
  );
  assert.equal(first.prefix, second.prefix);
  assert.equal(first.tail, second.tail);
});

test("past unresolved attempts keep the same rendered prefix as a later reply streams", () => {
  const prefix = itemsOf([
    e(1, [u("First")], "pi.user"),
    e(2, [fail("503")], "pi.assistant", 12),
    e(3, [fail("timeout")], "pi.assistant", 12),
    e(4, [u("Unrelated question")], "pi.user"),
  ]);
  const frame = (text: string) =>
    groupModelErrorItems(
      prefix,
      [{ kind: "assistant", key: "streaming", text, streaming: true }],
      liveWith({ run: { taskId: 20, inputs: [], turns: 0 } }),
    );
  const first = frame("a");
  const second = frame("ab");
  assert.equal(errorItems(first.prefix).length, 1);
  assert.equal(second.prefix, first.prefix);
});

test("a manual retry that resumes with just a tool call clears the previous failure", () => {
  const result = singleGroupResult([
    e(1, [u("Go")], "pi.user"),
    e(2, [fail("503")], "pi.assistant", 12),
    e(3, [a([call("read1")], { stopReason: "toolUse" })], "pi.assistant", 20),
    e(4, [u("What did it say?")], "pi.user"),
  ]);
  assert.equal(errorItems(result.prefix).length, 0);
  assert.equal(
    result.prefix.some((row) => row.kind === "worked"),
    true,
  );
});

test("one historical group spanning prefix and tail emits in exactly one place", () => {
  const all = itemsOf([
    e(1, [u("Run")], "pi.user"),
    e(2, [fail("A1")], "pi.assistant", 12),
    e(3, [fail("A2")], "pi.assistant", 12),
    e(4, [fail("A3")], "pi.assistant", 12),
    e(5, [fail("A4")], "pi.assistant", 12),
  ]);
  const result = groupModelErrorItems(all.slice(0, 4), all.slice(4), idle);
  const errors = errorItems([...result.prefix, ...result.tail]);
  assert.equal(errors.length, 1);
  assert.equal(errorItems(result.prefix).length, 0);
  assert.equal(errorItems(result.tail).length, 1);
  assert.deepEqual(attemptIds(errors[0]?.attempts), [2, 3, 4, 5]);
});

test("cross-boundary continuation and same-task recovery in tail resolve prefix errors", () => {
  const all = itemsOf([
    e(1, [u("Run")], "pi.user"),
    e(2, [fail("A1")], "pi.assistant", 12),
    e(3, [fail("A2")], "pi.assistant", 12),
  ]);
  const continueOk = itemsOf([e(6, [a("Continue ok")], "pi.assistant", 20)]);
  const crossRecovered = groupModelErrorItems(
    all.slice(0, 3),
    [...all.slice(3), ...continueOk],
    idle,
  );
  assert.equal(errorItems([...crossRecovered.prefix, ...crossRecovered.tail]).length, 0);

  const userThenOk = [...itemsOf([e(5, [u("Different turn")], "pi.user")]), ...continueOk];
  const blocked = groupModelErrorItems(all.slice(0, 3), [...all.slice(3), ...userThenOk], idle);
  assert.equal(errorItems([...blocked.prefix, ...blocked.tail]).length, 1);

  const sameTaskOk = itemsOf([e(6, [a("Same task ok")], "pi.assistant", 12)]);
  const sameRecovered = groupModelErrorItems(
    all.slice(0, 3),
    [...all.slice(3), ...sameTaskOk],
    idle,
  );
  assert.equal(errorItems([...sameRecovered.prefix, ...sameRecovered.tail]).length, 0);
});

test("bottom-latest matches a group spanning prefix and tail and returns combined attempts", () => {
  const all = itemsOf([
    e(1, [u("Run")], "pi.user"),
    e(2, [fail("A1")], "pi.assistant", 12),
    e(3, [fail("A2")], "pi.assistant", 12),
    e(4, [fail("A3")], "pi.assistant", 12),
    e(5, [fail("A4")], "pi.assistant", 12),
  ]);
  const result = groupModelErrorItems(
    all.slice(0, 4),
    all.slice(4),
    liveWith({ runFailure: { taskId: 12, inputs: [], reason: "model_error", detail: "A4" } }),
  );
  assert.equal(errorItems(result.prefix).length, 0);
  assert.equal(errorItems(result.tail).length, 0);
  assert.deepEqual(attemptIds(result.attempts), [2, 3, 4, 5]);
});

test("pagination from ConversationTranscript replays recovered and unresolved groups without stacks", async () => {
  const entries: EntryRecordPayload[] = [e(1, [u("First")], "pi.user")];
  for (let i = 0; i < 4; i++) entries.push(e(2 + i, [fail(`old ${i}`)], "pi.assistant", 10));
  entries.push(e(10, [a("Old recovered")], "pi.assistant", 10));
  for (let i = 0; i < 30; i++) entries.push(e(20 + i, [a(`filler ${i}`)], "pi.assistant", 40 + i));
  entries.push(e(60, [u("Middle")], "pi.user"));
  entries.push(e(61, [fail("fail A")], "pi.assistant", 50));
  entries.push(e(62, [fail("fail B")], "pi.assistant", 50));
  entries.push(e(63, [u("Unrelated next")], "pi.user"));
  entries.push(e(80, [a("Middle answer")], "pi.assistant", 70));

  const sorted = [...entries].sort((x, y) => x.id - y.id);
  const transcript = new ConversationTranscript(
    async (query, limit) => {
      const matches = sorted.filter((item) => {
        if (query.minEntryId !== undefined && item.id < Number(query.minEntryId)) return false;
        if (query.maxEntryId !== undefined && item.id > Number(query.maxEntryId)) return false;
        return true;
      });
      const page = (query.order === "descending" ? matches.toReversed() : matches).slice(0, limit);
      return {
        items: page as never,
        ...(page.length < matches.length ? { next: {} } : {}),
      };
    },
    { pageSize: 8 },
  );
  const ctx = BACKGROUND_CONTEXT;
  const beforeEntry = entries.at(-6);
  assert.ok(beforeEntry);
  const view: ConversationViewPayload = {
    conversation: { id: 1 },
    entries: entries.slice(-5),
    before: beforeEntry.id as EntryId,
    docs: {},
  };
  let merged = transcript.merge(asConversationView(view));
  let guard = 0;
  while (merged.items[0]?.kind === "earlier" && guard++ < 20) {
    merged = await transcript.loadEarlier(ctx);
  }
  const reduced = reduceTranscriptItems(merged.items);
  const allItems = [...reduced.past, ...reduced.current.finalItems];
  const result = groupModelErrorItems(allItems, [], idle);
  const errors = errorItems(result.prefix);
  assert.equal(errors.length, 1);
  assert.deepEqual(attemptIds(errors[0]?.attempts), [61, 62]);
  assert.equal(result.attempts, undefined);
});

test("splitLiveTranscript shape integrates and removes failedAttempt partial bubbles from tail", () => {
  const entries = [
    e(1, [u("Hi")], "pi.user"),
    e(2, [fail("e1", "draft")], "pi.assistant", 10),
    e(3, [fail("e2")], "pi.assistant", 10),
  ];
  const live = liveWith({
    run: { taskId: 12, inputs: [], turns: 0 },
    generation: {
      attempt: 3,
      message: { role: "assistant", content: [{ type: "text", text: "streaming now" }] },
    },
  });
  const { prefix, tail } = splitLiveTranscript(reduceSettledTranscript(entries), live);
  const result = groupModelErrorItems(prefix, tail, live);
  assert.equal(errorItems(result.tail).length, 0);
  assert.ok(!result.tail.some((item) => item.kind === "assistant" && item.text === "draft"));
  assert.ok(result.tail.some((item) => item.kind === "assistant" && item.text === "streaming now"));
});
