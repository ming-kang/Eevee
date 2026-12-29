import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryModelMessagePayload, LiveState } from "@eevee/protocol";
import { chatTail } from "./chat-work.ts";
import { groupModelErrorItems } from "./model-error-groups.ts";
import { isToolStep, reduceTranscript, type TranscriptItem } from "./transcript.ts";
import { entryIdFromKey } from "./transcript-history.ts";
import { findMatches } from "./transcript-targets.ts";
import { workerExchange, workerFocus, workerSpeaker, workerTail } from "./worker-exchange.ts";

const entry = (id: number, kind: string, message: EntryModelMessagePayload, data?: unknown) => ({
  id,
  conversationId: 3,
  kind,
  model: [message],
  data,
});
const router = (id: number, text: string, assignment?: unknown) =>
  entry(
    id,
    "eevee.router-message",
    { role: "user", content: "[Router]\n<ticket>internal</ticket>" },
    { text, assignment },
  );
const answer = (id: number, content: unknown, stopReason = "stop") =>
  entry(id, "pi.assistant", { role: "assistant", content, stopReason });
const call = (id: string, name: string, args = {}) => ({
  type: "toolCall",
  id,
  name,
  arguments: args,
});
const result = (id: number, toolCallId: string, isError = false) =>
  entry(id, "pi.tool-result", { role: "toolResult", toolCallId, content: "ok", isError });
const describe = (row: TranscriptItem) => {
  if (row.kind === "worked")
    return row.steps.map((step) => (isToolStep(step) ? step.name : step.thinking));
  if (row.kind === "assistant" || row.kind === "notice" || row.kind === "user")
    return [workerSpeaker(row), row.text];
  return row.kind;
};

test("a Worker exchange splits one work group at each delivered Router message, preserving its real source", () => {
  const source = reduceTranscript([
    router(1, "Check the route", { ticketId: "t-1", title: "Route" }),
    answer(
      2,
      [
        { type: "thinking", thinking: "Compare notes" },
        call("a", "read"),
        call("b", "message_router", { message: "  Pier closed  " }),
        call("c", "bash"),
        call("d", "message_router", { message: "Use the bridge" }),
      ],
      "toolUse",
    ),
    result(3, "a"),
    result(4, "b"),
    result(5, "c"),
    result(6, "d"),
    router(7, "Update the map"),
    answer(8, [call("e", "edit")], "toolUse"),
    result(9, "e"),
    answer(10, "Map updated"),
    answer(11, [call("f", "end_turn")], "toolUse"),
    result(12, "f"),
  ]);
  const rows = workerExchange(source);
  assert.deepEqual(rows.map(describe), [
    ["Router", "Check the route"],
    ["Compare notes", "read"],
    ["Worker", "Pier closed"],
    ["bash"],
    ["Worker", "Use the bridge"],
    ["Router", "Update the map"],
    ["edit"],
    ["Worker", "Map updated"],
  ]);
  assert.equal(rows[0]?.kind === "notice" && rows[0].references?.[0]?.detail, "t-1");
  assert.equal(new Set(rows.map((row) => row.key)).size, rows.length);
  assert.equal(findMatches(rows, "Pier closed").length, 1);
  assert.equal(entryIdFromKey(rows[2]?.key ?? ""), 2);
  assert.equal(workerFocus(rows, "2:0")?.key, rows[2]?.key);
  assert.equal(workerFocus(rows, "8:0")?.stepKey, "e");
  assert.equal(source[1]?.kind === "worked" && source[1].steps.length, 5);
});

test("an empty Router notice never creates a bubble; an assignment retains its ticket reference", () => {
  const empty = { kind: "notice", key: "3:0", from: "router", text: " \n" } as const;
  const rows = workerExchange([
    ...reduceTranscript([router(1, "Check the route"), answer(2, "Done")]),
    empty,
    { ...empty, key: "4:0", references: [{ kind: "ticket", label: "Route", detail: "t-1" }] },
  ]);
  for (const row of rows) {
    if (
      (row.kind === "assistant" || row.kind === "notice" || row.kind === "user") &&
      workerSpeaker(row)
    )
      assert.ok(row.text.trim().length > 0, row.key);
  }
  assert.equal(workerSpeaker(empty), undefined);
  assert.deepEqual(
    rows.map((row) => row.key),
    ["1:0", "2:0", "4:0"],
  );
  const reference = rows.at(-1);
  assert.ok(reference?.kind === "notice");
  assert.equal(reference.references?.[0]?.detail, "t-1");
  assert.equal(reference.from, undefined);
});

test("notices, interim messages, interrupted replies and unconfirmed calls never impersonate either sender", () => {
  const task = { taskId: "task-2", command: "npm test", status: "completed", exitCode: 0 };
  const rows = workerExchange(
    reduceTranscript([
      entry(1, "pi.user", { role: "user", content: "not guidance" }),
      entry(2, "eevee.task-notification", { role: "user", content: "model wrapper" }, task),
      answer(3, [{ type: "text", text: "I'll check" }, call("a", "read")], "toolUse"),
      result(4, "a"),
      answer(5, "cut off", "length"),
      answer(6, "interrupted", "aborted"),
      answer(
        7,
        [
          call("b", "message_router", { message: "failure" }),
          call("c", "message_router", { message: "pending" }),
        ],
        "toolUse",
      ),
      result(8, "b", true),
      entry(9, "pi.compaction", { role: "user", content: "Prior route" }),
    ]),
  );
  assert.deepEqual(rows.map(describe), [
    [undefined, "not guidance"],
    [undefined, "npm test"],
    [undefined, "I'll check"],
    ["read"],
    [undefined, "cut off"],
    [undefined, "interrupted"],
    ["message_router", "message_router"],
    "compaction",
  ]);
  assert.deepEqual(rows[1]?.kind === "notice" && rows[1].task, task);
  assert.equal(findMatches(rows, "Prior route")[0]?.key, "9:0");
});

test("task results project identically on either side of the live seam and never cross delivered speech", () => {
  const task = (id: number, status = "completed") =>
    entry(
      id,
      "eevee.task-notification",
      { role: "user", content: "model wrapper" },
      {
        taskId: `task-${id}`,
        command: `node check.mjs --id ${id}`,
        status,
      },
    );
  const source = reduceTranscript([
    answer(1, [call("first", "read")], "toolUse"),
    result(2, "first"),
    task(3),
    task(4),
    answer(
      5,
      [call("second", "bash"), call("send", "message_router", { message: "Ready to review" })],
      "toolUse",
    ),
    result(6, "second"),
    result(7, "send"),
    task(8),
    task(9, "timed_out"),
    task(10),
    answer(11, "Final notes"),
    task(12),
    task(13),
  ]);
  const expected = workerExchange(source);
  assert.deepEqual(expected.map(describe), [
    ["read", "bash"],
    ["Worker", "Ready to review"],
    [undefined, "node check.mjs --id 8"],
    ["Worker", "Final notes"],
    [undefined, "node check.mjs --id 12"],
  ]);
  assert.deepEqual(
    expected.map((row) => "taskResults" in row && row.taskResults?.map(({ key }) => key)),
    [["3:0", "4:0"], false, ["8:0", "9:0", "10:0"], false, ["12:0", "13:0"]],
  );
  for (let cut = 0; cut <= source.length; cut++) {
    const { prefix, tail } = workerTail(source.slice(0, cut))(source.slice(cut));
    assert.deepEqual(prefix.concat(tail), expected, `seam at ${cut}`);
  }
  assert.ok(source.every((row) => !("taskResults" in row)));
});

test("live notes follow a sent message, not the preceding tools; live and failed drafts aren't deliveries", () => {
  assert.deepEqual(workerExchange([]), []);
  const before = workerExchange(
    reduceTranscript(
      [
        answer(
          1,
          [call("first", "read"), call("send", "message_router", { message: "ready" })],
          "toolUse",
        ),
        result(2, "first"),
        result(3, "send"),
      ],
      {
        run: { taskId: 1 },
        generation: { message: { content: [{ type: "thinking", thinking: "next" }] } },
      } as LiveState,
    ),
  );
  assert.deepEqual(before.map(describe), [["read"], ["Worker", "ready"], [undefined, ""]]);
  assert.equal(before[2]?.kind === "assistant" && before[2].thinking, "next");
  const draft = workerExchange([
    { kind: "assistant", key: "streaming", text: "draft", streaming: true },
  ]);
  assert.deepEqual(draft.map(describe), [[undefined, "draft"]]);
  const failed = groupModelErrorItems(reduceTranscript([answer(1, "draft", "error")]), []);
  assert.deepEqual(workerExchange(failed.prefix).map(describe), ["error"]);
  const tools = workerExchange(reduceTranscript([answer(4, [call("second", "read")], "toolUse")]));
  const joined = chatTail(tools)(
    workerExchange(reduceTranscript([answer(5, [call("third", "bash")], "toolUse")])),
  );
  assert.deepEqual(joined.tail.map(describe), [["read", "bash"]]);
});
