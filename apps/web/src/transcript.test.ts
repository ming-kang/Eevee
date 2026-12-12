import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryModelMessagePayload, EntryRecordPayload } from "@eevee/protocol";
import {
  applyLiveTranscript,
  buildQuotedTargets,
  diffStats,
  findMatches,
  findQuotedTarget,
  formatMessageTime,
  isGroupedMessage,
  latestRouterRetryKey,
  parseUserReferences,
  reduceSettledTranscript,
  reduceTranscript,
  splitLiveTranscript,
  type ToolStep,
  type TranscriptItem,
  toolAction,
  toolDiff,
  toolSummary,
  usageTokens,
  workedOpen,
} from "./transcript.ts";

const entry = (
  id: number,
  model: EntryModelMessagePayload[],
  kind = "message",
): EntryRecordPayload => ({ id, conversationId: 1, kind, model });
const call = (id: string, name: string, args = {}) => ({
  type: "toolCall",
  id,
  name,
  arguments: args,
});
const toolSteps = (item?: TranscriptItem): ToolStep[] =>
  item?.kind === "worked"
    ? item.steps.filter((step): step is ToolStep => step.kind !== "thought")
    : [];
const user: EntryModelMessagePayload = {
  role: "user",
  content: "Check the release",
  timestamp: 1000,
};
const reply = {
  role: "assistant",
  content: "Release is ready. Release notes follow.",
  timestamp: 5500,
  model: "example",
};

test("offers Router retry on only the latest completed, truncated, or stopped reply", () => {
  for (const stopReason of ["stop", "length", "aborted"]) {
    const settled = reduceSettledTranscript([
      entry(1, [user, reply]),
      entry(2, [user]),
      entry(3, [{ ...reply, stopReason, content: stopReason === "aborted" ? "" : reply.content }]),
      entry(4, [{ ...user, content: "Worker update" }], "eevee.notice"),
    ]);
    assert.equal(latestRouterRetryKey(settled, { busy: false }), "3:0");
    assert.equal(latestRouterRetryKey(settled, { busy: true }), undefined);
  }
});

test("uses a stopped user-only tail, but never retries a new unanswered message or a failed reply", () => {
  const entries = [entry(1, [user, reply]), entry(2, [user])];
  const tail = reduceSettledTranscript(entries);
  assert.equal(latestRouterRetryKey(tail, { busy: false }), undefined);
  assert.equal(
    latestRouterRetryKey(tail, { busy: false, runFailure: { reason: "aborted" } }),
    "2:0",
  );
  assert.equal(
    latestRouterRetryKey(tail, { busy: true, runFailure: { reason: "aborted" } }),
    undefined,
  );
  const failed = reduceSettledTranscript([
    ...entries,
    entry(3, [{ ...reply, stopReason: "error", errorMessage: "Failed" }]),
  ]);
  assert.equal(latestRouterRetryKey(failed, { busy: false }), undefined);
  assert.equal(latestRouterRetryKey(reduceSettledTranscript([]), { busy: false }), undefined);
});

test("tool verbs carry their operand and steps carry duration", () => {
  assert.equal(
    toolAction("read", { args: { path: "src/deep/file.ts" }, status: "running" }),
    "Reading file.ts",
  );
  assert.equal(
    toolAction("edit", { args: { path: "src\\deep\\file.ts" }, status: "done" }),
    "Edited file.ts",
  );
  assert.equal(toolAction("read", { status: "running" }), "Reading file");
  const items = reduceTranscript([
    entry(1, [user]),
    entry(2, [
      {
        role: "assistant",
        content: [call("a", "read", { path: "src/file.ts" })],
        timestamp: 1100,
      },
    ]),
    entry(3, [
      { role: "toolResult", toolCallId: "a", content: "ok", timestamp: 2600 },
      { role: "assistant", content: [{ type: "text", text: "Done." }], timestamp: 2700 },
    ]),
  ]);
  const group = items.find((item) => item.kind === "worked");
  assert.equal(toolSteps(group)[0]?.durationMs, 1500);
});

test("marks settled truncation, stopped turns and empty model completions", () => {
  const result = reduceTranscript([
    entry(1, [{ ...reply, stopReason: "length" }]),
    entry(2, [{ role: "assistant", stopReason: "aborted", content: "Partial" }]),
    entry(3, [{ role: "assistant", stopReason: "aborted", content: "" }]),
    entry(4, [{ role: "assistant", stopReason: "stop", content: "  " }]),
    entry(5, [{ role: "assistant", stopReason: "stop", content: "", errorMessage: "failure" }]),
    entry(6, [{ role: "assistant", stopReason: "toolUse", content: [call("x", "read")] }]),
  ]);
  assert.deepEqual(
    result.flatMap((item) => (item.kind === "assistant" ? [item.completion] : [])),
    ["length", "aborted", "aborted", "empty"],
  );
});

test("extracts file and ticket chips and removes only the matching legacy file mention", () => {
  const { text, references } = parseUserReferences(
    'See @"README.md" and @"Unrelated.md".\n<file name="README.md" path="docs/README.md" type="text/markdown" size="6">\n# Docs\n</file>\n\n<ticket id="tk-1" title="Fix &quot;setup&quot;">\nTicket body\n</ticket>',
  );
  assert.equal(text, 'See and @"Unrelated.md".');
  assert.deepEqual(references, [
    { kind: "file", label: "README.md", detail: "docs/README.md" },
    { kind: "ticket", label: 'Fix "setup"', detail: "tk-1" },
  ]);
  const literal = 'Example: <file name="README.md"> without a closing tag';
  assert.deepEqual(parseUserReferences(literal), { text: literal, references: [] });
  assert.deepEqual(parseUserReferences('<ticket title="Fix docs" id="tk-2">Body</ticket>'), {
    text: "",
    references: [{ kind: "ticket", label: "Fix docs", detail: "tk-2" }],
  });
});

test("keeps the worker report card and suppresses its adjacent plaintext echo only", () => {
  const report = "Worker worker-1 finished:\n\nUpdated the test suite.";
  const card = {
    ...entry(1, [{ role: "user", content: report }], "eevee.notice"),
    data: { type: "worker_report", workerId: "worker-1" },
  };
  const items = reduceTranscript([
    card,
    entry(2, [{ role: "assistant", content: "Updated the test suite." }]),
    entry(3, [{ role: "assistant", content: "Updated the test suite. I will check the build." }]),
    entry(4, [user]),
    entry(5, [{ role: "assistant", content: "Updated the test suite." }]),
  ]);
  assert.deepEqual(
    items.map((item) => item.kind),
    ["notice", "assistant", "user", "assistant"],
  );
});

test("suppresses individual echoes of reports displayed together in a Worker notice", () => {
  const notice = {
    ...entry(
      1,
      [
        {
          role: "user",
          content: "Worker a finished:\n\nFirst.\n\n---\n\nWorker b finished:\n\nSecond.",
        },
      ],
      "eevee.notice",
    ),
    data: { type: "worker_reports" },
  };
  const items = reduceTranscript([
    notice,
    entry(2, [{ role: "assistant", content: "First." }]),
    entry(3, [{ role: "assistant", content: "Second." }]),
    entry(4, [{ role: "assistant", content: "New analysis." }]),
  ]);
  assert.deepEqual(
    items.map((item) => item.kind),
    ["notice", "assistant"],
  );
});

test("accepts only complete transcript blob URLs and leaves valid inline data usable", () => {
  const blobUrl = `/api/projects/example/blobs/${"a".repeat(64)}`;
  const [message] = reduceTranscript([
    entry(1, [
      {
        role: "user",
        content: [
          { type: "image", mimeType: "image/png", blobUrl: "/api/projects/example/blobs/abc..." },
          { type: "image", mimeType: "image/png", blobUrl },
          { type: "image", mimeType: "image/png", data: "aGVsbG8=" },
        ],
      },
    ]),
  ]);
  assert.ok(message?.kind === "user");
  assert.deepEqual(message.images, [
    { mimeType: "image/png", blobUrl, index: 1 },
    { mimeType: "image/png", data: "aGVsbG8=", index: 2 },
  ]);
});

test("uses concise semantic tool summaries without dumping argument bodies", () => {
  const cases = [
    ["write", { path: "a.md", content: "private body" }, "Created a.md", "a.md"],
    [
      "grep",
      { pattern: "needle", path: "src", glob: "*.ts" },
      "Searched needle",
      "needle · src · *.ts",
    ],
    ["find", { pattern: "*.ts", path: "src" }, "Found files", "*.ts · src"],
    ["ls", {}, "Listed directory", "."],
    ["note", { action: "read", date: "2026-12-11" }, "Read notes", "2026-12-11"],
    ["note", { action: "search", query: "deploy" }, "Searched notes", "deploy"],
    [
      "note",
      { action: "edit", nodeId: "n-aaaaaaaa", text: "Ship it" },
      "Edited notes",
      "n-aaaaaaaa · Ship it",
    ],
    ["ticket", { action: "update", ticketId: "t1" }, "Updated ticket", "t1"],
    ["ticket", { action: "list" }, "Listed tickets", ""],
    [
      "ticket",
      { action: "send", ticketId: "tk-12345678", message: "Check lint too" },
      "Sent to ticket",
      "tk-12345678 · Check lint too",
    ],
    ["memory", { action: "search", query: "baseline" }, "Searched memory", "baseline"],
    ["memory", { action: "zoom", id: 0, n: 2 }, "Opened memory", "0+2"],
    ["search", { query: "baseline" }, "Searched memory", "baseline"],
    ["zoom", { id: 0 }, "Opened memory", "0+1"],
    ["tasks", { action: "kill", taskId: "job" }, "Killed task", "job"],
    ["tool_search", { query: "wiki" }, "Searched tools", "wiki"],
    [
      "mcp__docs__read_page",
      { path: "guide" },
      "Called read_page on docs",
      "docs / read page · guide",
    ],
  ] as const;
  for (const [name, args, action, summary] of cases) {
    assert.equal(toolAction(name, { args }), action);
    assert.equal(toolSummary({ key: name, name, args, output: "", status: "done" }), summary);
  }
});

test("labels in-flight tool calls in the progressive tense", () => {
  const cases = [
    ["read", "Reading file", "Read file"],
    ["edit", "Editing file", "Edited file"],
    ["bash", "Running shell command", "Ran shell command"],
    ["write", "Creating file", "Created file"],
    ["grep", "Searching file contents", "Searched file contents"],
    ["find", "Finding files", "Found files"],
    ["ls", "Listing directory", "Listed directory"],
    ["tool_search", "Searching tools", "Searched tools"],
    ["codemode", "Inspecting tools", "Inspected tools"],
    ["mcp__docs__read_page", "Calling read_page on docs", "Called read_page on docs"],
  ] as const;
  for (const status of ["preparing", "pending", "running", "sleeping", "waiting"] as const) {
    for (const [name, doing] of cases) {
      assert.equal(toolAction(name, { status }), doing);
    }
    assert.equal(toolAction("note", { args: { action: "edit" }, status }), "Editing notes");
    assert.equal(toolAction("tasks", { args: { action: "kill" }, status }), "Killing task");
    assert.equal(toolAction("ticket", { args: { action: "send" }, status }), "Sending to ticket");
    assert.equal(toolAction("memory", { args: { action: "search" }, status }), "Searching memory");
  }
  for (const status of ["done", "failed", "unpaired", undefined] as const) {
    for (const [name, , done] of cases) {
      assert.equal(toolAction(name, { status }), done);
    }
    assert.equal(toolAction("note", { args: { action: "edit" }, status }), "Edited notes");
    assert.equal(toolAction("tasks", { args: { action: "kill" }, status }), "Killed task");
    assert.equal(toolAction("ticket", { args: { action: "send" }, status }), "Sent to ticket");
    assert.equal(toolAction("memory", { args: { action: "search" }, status }), "Searched memory");
  }
  assert.equal(toolAction("note", { status: "running" }), "Manage notes");
});

test("groups live and persisted nested calls under their codemode parent", () => {
  const child = { callId: "code/call-1", name: "grep", arguments: { pattern: "needle" } };
  const assistant = entry(1, [
    { role: "assistant", content: [call("code", "codemode", { code: "…" })] },
  ]);
  const running = reduceTranscript([assistant], {
    busy: true,
    partialText: "",
    partialToolCalls: [],
    activeTools: [{ callId: "code", name: "codemode", status: "running" }],
    nestedTools: [
      {
        ...child,
        parentCallId: "code",
        parentTaskId: 1,
        taskId: 2,
        status: "running",
        output: "partial",
      },
      {
        ...child,
        callId: "other/call-1",
        parentCallId: "other",
        parentTaskId: 3,
        taskId: 4,
        status: "running",
      },
    ],
  });
  const [group] = running;
  assert.equal(group?.kind, "worked");
  assert.equal(toolSteps(group).length, 1);
  assert.equal(toolSteps(group)[0]?.children?.length, 1);
  assert.equal(toolSteps(group)[0]?.children?.[0]?.output, "partial");
  const settled = reduceTranscript([
    assistant,
    entry(2, [
      {
        role: "toolResult",
        toolCallId: "code",
        toolName: "codemode",
        content: "",
        details: {
          calls: [
            {
              id: 1,
              name: "grep",
              args: JSON.stringify({ pattern: "needle" }),
              status: "error",
              error: "failed to search",
            },
          ],
        },
      },
    ]),
  ]);
  const [completed] = settled;
  assert.equal(completed?.kind, "worked");
  assert.equal(toolSteps(completed)[0]?.children?.[0]?.status, "failed");
  assert.deepEqual(findMatches(settled, "needle"), [
    { key: "code/c1", groupKey: completed.key, occurrence: 0 },
  ]);
  const legacy = reduceTranscript([
    assistant,
    entry(2, [
      {
        role: "toolResult",
        toolCallId: "code",
        toolName: "codemode",
        content: "",
        details: { nestedTools: [{ ...child, isError: true, error: "failed to search" }] },
      },
    ]),
  ]);
  assert.equal(toolSteps(legacy[0])[0]?.children?.[0]?.status, "failed");
  assert.deepEqual(findMatches(legacy, "needle"), [
    { key: child.callId, groupKey: legacy[0]?.key, occurrence: 0 },
  ]);
});

test("shows rolling thoughts while thinking, then keeps completed thoughts as a disclosure", () => {
  const live = {
    busy: true,
    partialText: "",
    partialThinking: "Consider both options",
    partialToolCalls: [],
    activeTools: [],
  };
  assert.deepEqual(reduceTranscript([], live), [
    {
      kind: "assistant",
      key: "streaming",
      text: "",
      streaming: true,
      thinking: "Consider both options",
      thinkingActive: true,
    },
  ]);
  assert.equal(reduceTranscript([], { ...live, partialText: "Answer" })[0]?.kind, "assistant");
  const [settled] = reduceTranscript([
    entry(1, [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: live.partialThinking },
          { type: "text", text: "Answer" },
        ],
        durationMs: 1000,
        usage: { output: 30 },
      },
    ]),
  ]);
  assert.ok(settled?.kind === "assistant");
  assert.equal(settled.thinking, live.partialThinking);
  assert.equal(settled.speed, 30);
});

test("keeps mid-turn narration in the flow and folds only thinking and calls", () => {
  const items = reduceTranscript([
    entry(1, [
      user,
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "Check the files" }, call("a", "read")],
        timestamp: 1100,
      },
    ]),
    entry(2, [
      { role: "toolResult", toolCallId: "a", content: "a", timestamp: 1500 },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Now edit" },
          { type: "text", text: "I will edit it." },
          call("b", "edit"),
        ],
        timestamp: 1600,
      },
    ]),
    entry(3, [
      { role: "toolResult", toolCallId: "b", content: "ok", timestamp: 2000 },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Summarize" },
          { type: "text", text: "Done." },
        ],
        timestamp: 2100,
      },
    ]),
  ]);
  assert.deepEqual(
    items.map((item) => item.kind),
    ["user", "worked", "assistant", "worked", "assistant"],
  );
  const [, first, narration, second, final] = items;
  assert.ok(first?.kind === "worked");
  assert.deepEqual(
    first.steps.map((step) => step.kind ?? "tool"),
    ["thought", "tool"],
  );
  assert.ok(first.steps[0]?.kind === "thought" && first.steps[0].thinking === "Check the files");
  assert.equal(first.durationMs, 500);
  assert.equal(first.autoOpen, false);
  assert.deepEqual(narration, {
    kind: "assistant",
    key: "2:1",
    text: "I will edit it.",
    thinking: "Now edit",
    interim: true,
    at: 1600,
  });
  assert.ok(second?.kind === "worked");
  assert.deepEqual(
    second.steps.map((step) => step.kind ?? "tool"),
    ["tool"],
  );
  assert.equal(second.startedAt, 1600);
  assert.equal(second.durationMs, 400);
  assert.ok(final?.kind === "assistant" && final.thinking === "Summarize" && !final.interim);
});

test("streams narration between the settled work group and the calls it announces", () => {
  const items = reduceTranscript(
    [
      entry(1, [user, { role: "assistant", content: [call("a", "read")], timestamp: 1100 }]),
      entry(2, [{ role: "toolResult", toolCallId: "a", content: "a", timestamp: 1500 }]),
    ],
    {
      busy: true,
      partialText: "Now I will edit it.",
      partialThinking: "Edit next",
      partialToolCalls: [{ id: "b", name: "edit", arguments: {} }],
      activeTools: [],
    },
  );
  assert.deepEqual(
    items.map((item) => item.key),
    ["1:0", "worked:a", "streaming", "worked:b"],
  );
  const [, settled, streaming, live] = items;
  assert.ok(settled?.kind === "worked" && !settled.live);
  assert.deepEqual(streaming, {
    kind: "assistant",
    key: "streaming",
    text: "Now I will edit it.",
    thinking: "Edit next",
    streaming: true,
  });
  assert.ok(live?.kind === "worked" && live.live);
  assert.equal(live.liveThinking, undefined);
});

test("keeps thinking as a top-level item when its calls were already consumed", () => {
  const items = reduceTranscript([
    entry(1, [user, { role: "assistant", content: [call("a", "read")] }]),
    entry(2, [
      { role: "toolResult", toolCallId: "a", content: "ok" },
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "Repeat" }, call("a", "read")],
      },
    ]),
    entry(3, [reply]),
  ]);
  const notes = items.filter((item) => item.kind === "assistant" && item.thinking === "Repeat");
  assert.equal(notes.length, 1);
  const group = items.find((item) => item.kind === "worked");
  assert.ok(group);
  assert.equal(
    group.steps.every((step) => step.kind !== "thought"),
    true,
  );
});

test("shows streaming thoughts inside the live work group instead of a standalone row", () => {
  const items = reduceTranscript(
    [entry(1, [user, { role: "assistant", content: [call("a", "read")] }])],
    {
      busy: true,
      partialText: "",
      partialThinking: "Deciding next step",
      partialToolCalls: [],
      activeTools: [{ callId: "a", name: "read", status: "running", output: "" }],
    },
  );
  const group = items.find((item) => item.kind === "worked");
  assert.equal(group?.liveThinking, "Deciding next step");
  assert.equal(
    items.some((item) => item.key === "streaming"),
    false,
  );
});

test("diffStats counts added and removed lines without diff headers", () => {
  assert.deepEqual(
    diffStats("@@\n-old\n+new\n+another\n\\ No newline at end of file\n--- a/x\n+++ b/x"),
    { added: 2, removed: 1 },
  );
  assert.deepEqual(diffStats(""), { added: 0, removed: 0 });
});

test("renders compaction as a row with the raw summary wrapper removed", () => {
  const compacted = entry(
    1,
    [{ role: "user", content: "Summary wrapper\n\n<summary>\nKept the decisions.\n</summary>" }],
    "pi.compaction",
  );
  assert.deepEqual(
    reduceTranscript([{ ...compacted, data: { tokensBefore: 6000, tokensAfter: 1000 } }]),
    [{ kind: "compaction", key: "1:0", text: "Kept the decisions.", delta: 5000 }],
  );
});

test("carries the ticket ID only from structured ticket report notices", () => {
  const notice = entry(1, [{ role: "user", content: "Ticket finished" }], "eevee.notice");
  assert.deepEqual(
    reduceTranscript([
      { ...notice, data: { type: "ticket_report", ticketId: "tk-00000001" } },
      { ...notice, id: 2, data: { type: "inbox_answered", ticketId: "tk-00000001" } },
      { ...notice, id: 3, data: { type: "ticket_report", ticketId: 1 } },
    ]),
    [
      {
        kind: "notice",
        key: "1:0",
        text: "Ticket finished",
        ticketId: "tk-00000001",
        reports: [{ ticketId: "tk-00000001" }],
      },
      { kind: "notice", key: "2:0", text: "Ticket finished" },
      { kind: "notice", key: "3:0", text: "Ticket finished" },
    ],
  );
});

test("keeps every Ticket from a batched report notice", () => {
  const notice = entry(1, [{ role: "user", content: "Two tickets finished" }], "eevee.notice");
  const [item] = reduceTranscript([
    {
      ...notice,
      data: {
        type: "ticket_reports",
        reports: [
          { type: "ticket_report", ticketId: "tk-00000001", status: "review", title: "Docs" },
          { type: "ticket_report", ticketId: "tk-00000002", status: "failed" },
          { type: "ticket_report", ticketId: 3, status: "review" },
        ],
      },
    },
  ]);
  assert.deepEqual(item, {
    kind: "notice",
    key: "1:0",
    text: "Two tickets finished",
    reports: [
      { ticketId: "tk-00000001", status: "review", title: "Docs" },
      { ticketId: "tk-00000002", status: "failed" },
    ],
  });
});

test("preserves image-only user turns and images alongside user text", () => {
  const image = { type: "image", mimeType: "image/png", data: "AQID" };
  const imagePart = { mimeType: "image/png", data: "AQID", index: 0 };
  assert.deepEqual(
    reduceTranscript([
      entry(1, [{ role: "user", content: [image] }]),
      entry(2, [{ role: "user", content: [image, { type: "text", text: "A screenshot" }] }]),
    ]),
    [
      { kind: "user", key: "1:0", text: "", images: [imagePart] },
      { kind: "user", key: "2:0", text: "A screenshot", images: [imagePart] },
    ],
  );
});

test("user images accept legacy inline data and project-scoped blob references", () => {
  const blobUrl = `/api/projects/demo/blobs/${"a".repeat(64)}`;
  const blob = { type: "image", mimeType: "image/png", blobId: "a".repeat(64), blobUrl };
  const foreign = { type: "image", mimeType: "image/png", blobUrl: "https://example.com/x.png" };
  assert.deepEqual(reduceTranscript([entry(1, [{ role: "user", content: [blob, foreign] }])]), [
    { kind: "user", key: "1:0", text: "", images: [{ mimeType: "image/png", blobUrl, index: 0 }] },
  ]);
});

test("pairs out-of-order results by ID, keeps missing calls, and shows orphan results", () => {
  const items = reduceTranscript([
    entry(1, [
      user,
      { role: "assistant", content: [call("a", "read"), call("b", "bash"), call("c", "list")] },
    ]),
    entry(2, [
      {
        role: "toolResult",
        toolCallId: "b",
        content: "\u001b[32mready\u001b[0m\r\n",
        details: { exitCode: 0 },
        timestamp: 4500,
      },
      { role: "toolResult", toolCallId: "a", content: "read result", timestamp: 3000 },
      { role: "tool", toolCallId: "orphan", toolName: "write", content: "orphan result" },
    ]),
    entry(3, [reply]),
  ]);
  assert.deepEqual(
    items.map((item) => item.kind),
    ["user", "worked", "assistant"],
  );
  const group = items.find((item) => item.kind === "worked");
  assert.ok(group);
  assert.equal(group.durationMs, 3500);
  assert.deepEqual(
    toolSteps(group).map(({ key, output, status }) => [key, output, status]),
    [
      ["a", "read result", "done"],
      ["b", "ready", "done"],
      ["c", "", "unpaired"],
      ["orphan", "orphan result", "done"],
    ],
  );
  assert.deepEqual(toolSteps(group)[1]?.details, { exitCode: 0 });
  assert.equal(workedOpen(group), false);
});

test("groups multiple rounds until a final reply and leaves notices outside", () => {
  const items = reduceTranscript([
    entry(1, [user, { role: "assistant", content: [call("read", "read")] }]),
    entry(2, [{ role: "user", content: "Worker finished" }], "eevee.notice"),
    entry(3, [{ role: "assistant", content: [call("edit", "edit")] }]),
    entry(4, [
      { role: "toolResult", toolCallId: "edit", content: "Patch rejected", isError: true },
    ]),
    entry(5, [reply, user, { role: "assistant", content: [call("bash", "bash")] }]),
  ]);
  assert.deepEqual(
    items.map((item) => item.kind),
    ["user", "worked", "notice", "assistant", "user", "worked"],
  );
  const groups = items.filter((item) => item.kind === "worked");
  assert.deepEqual(
    groups.map(({ live, autoOpen, steps }) => [live, autoOpen, steps.length]),
    [
      [false, true, 2],
      [false, true, 1],
    ],
  );
});

test("live calls merge with durable calls and keep the same disclosure key after settling", () => {
  const draft = reduceTranscript([entry(1, [user])], {
    busy: true,
    partialText: "Working on it",
    partialToolCalls: [{ id: "a", name: "read", arguments: { path: "README.md" } }],
    activeTools: [{ callId: "a", name: "read", status: "running", output: "partial" }],
  });
  const live = draft.find((item) => item.kind === "worked");
  assert.ok(live);
  assert.equal(toolSteps(live).length, 1);
  assert.equal(toolSteps(live)[0]?.status, "running");
  assert.deepEqual(toolSteps(live)[0]?.args, { path: "README.md" });
  assert.equal(live.live, true);
  assert.equal(workedOpen(live), true);
  assert.equal(workedOpen(live, false), false);

  const durable = entry(2, [{ role: "assistant", content: [call("a", "read")] }]);
  const continuing = reduceTranscript([entry(1, [user]), durable], {
    busy: true,
    partialText: "",
    partialToolCalls: [],
    activeTools: [{ callId: "a", name: "read", status: "waiting" }],
  }).find((item) => item.kind === "worked");
  assert.equal(toolSteps(continuing)[0]?.status, "waiting");
  const settled = reduceTranscript([entry(1, [user]), durable, entry(3, [reply])]).find(
    (item) => item.kind === "worked",
  );
  assert.ok(settled);
  assert.equal(settled.key, live.key);
  assert.equal(workedOpen(settled), false);
  assert.equal(workedOpen(settled, true), true);
  assert.equal(workedOpen(settled, false, true), true);
});

test("find matches prose occurrences, tool names, arguments, diffs, and clean output", () => {
  const items = reduceTranscript([
    entry(1, [
      user,
      {
        role: "assistant",
        content: [
          call("a", "read", { path: "release.md" }),
          call("b", "edit", { path: "notes.md" }),
        ],
      },
    ]),
    entry(2, [
      { role: "toolResult", toolCallId: "a", content: "release checklist" },
      { role: "toolResult", toolCallId: "b", content: "updated", details: { diff: "+ship it" } },
      reply,
    ]),
  ]);
  assert.deepEqual(
    findMatches(items, " RELEASE ").map(({ key, occurrence }) => [key, occurrence]),
    [
      ["1:0", 0],
      ["a", 0],
      ["a", 1],
      ["2:2", 0],
      ["2:2", 1],
    ],
  );
  assert.deepEqual(findMatches(items, "ship it"), [
    { key: "b", groupKey: "worked:a", occurrence: 0 },
  ]);
  assert.equal(findMatches(items, "read")[0]?.key, "a");
  assert.deepEqual(findMatches(items, "  "), []);
  assert.deepEqual(findMatches(items, "absent"), []);
});

test("edit diff falls back to old and new arguments when result details are missing", () => {
  assert.equal(
    toolDiff({
      key: "a",
      name: "edit",
      args: { edits: [{ oldText: "before", newText: "after\nnext" }] },
      output: "",
      status: "done",
    }),
    "@@\n-before\n+after\n+next",
  );
});

test("reduceTranscript turns date anchors into dividers and labels router/task custom entries", () => {
  const items = reduceTranscript([
    {
      id: 1,
      conversationId: 1,
      kind: "eevee.date-anchor",
      data: { date: "2026-12-07", weekday: "Mon", timeZone: "Asia/Shanghai" },
      model: [{ role: "user", content: "[Date: 2026-12-07 Mon, Asia/Shanghai]" }],
    },
    {
      id: 2,
      conversationId: 1,
      kind: "eevee.router-message",
      data: { from: "router" },
      model: [{ role: "user", content: "Inspect README.md" }],
    },
    {
      id: 3,
      conversationId: 1,
      kind: "eevee.task-notification",
      data: { taskId: "task-1" },
      model: [{ role: "user", content: "Background task exited with code 0." }],
    },
  ]);
  assert.deepEqual(items, [
    { kind: "date", key: "1:0", date: "2026-12-07", weekday: "Mon" },
    { kind: "notice", key: "2:0", text: "Inspect README.md", from: "router" },
    { kind: "notice", key: "3:0", text: "Background task exited with code 0.", taskId: "task-1" },
  ]);
});

test("formats message timestamps, groups consecutive same-sender turns, and locates quoted targets", () => {
  const t0 = new Date(2026, 11, 7, 9, 5).getTime();
  const t1 = t0 + 60_000;
  const t2 = t0 + 10 * 60_000;
  assert.equal(formatMessageTime(t0), "09:05");
  assert.equal(formatMessageTime(undefined), "");

  const items = reduceTranscript([
    entry(1, [{ role: "user", content: "First message", timestamp: t0 }]),
    entry(2, [{ role: "user", content: "Follow-up right after", timestamp: t1 }]),
    entry(3, [{ role: "user", content: "Much later message", timestamp: t2 }]),
    entry(4, [
      {
        role: "assistant",
        content: "Here is the rollout plan for the weekend deploy.",
        timestamp: t2 + 5000,
      },
    ]),
    entry(5, [
      {
        role: "user",
        content: "> rollout plan for the weekend deploy\n\nLooks good, ship it.",
        timestamp: t2 + 20_000,
      },
    ]),
  ]);

  const [first, second, third, fourth, fifth] = items;
  assert.ok(fourth && fifth);
  assert.equal(isGroupedMessage(first, second), true);
  assert.equal(isGroupedMessage(second, third), false);
  assert.equal(isGroupedMessage(third, fourth), false);
  assert.equal(
    findQuotedTarget(items, "rollout plan for the weekend deploy", fifth.key),
    fourth.key,
  );
  assert.equal(findQuotedTarget(items, "nonexistent quote", fifth.key), undefined);
  const targets = buildQuotedTargets(items, (text) => {
    const match = /^> (.+)\n\n/.exec(text);
    return match?.[1];
  });
  assert.equal(targets.get(fifth.key), fourth.key);
});

test("applyLiveTranscript preserves settled prefix identities across streaming tokens", () => {
  const entries = [
    entry(1, [user]),
    entry(2, [reply]),
    entry(3, [{ role: "user", content: "Next question", timestamp: 6000 }]),
  ];
  const settled = reduceSettledTranscript(entries);
  const frame1 = applyLiveTranscript(settled, {
    busy: true,
    partialText: "Drafting",
    partialToolCalls: [],
    activeTools: [],
  });
  const frame2 = applyLiveTranscript(settled, {
    busy: true,
    partialText: "Drafting reply…",
    partialToolCalls: [],
    activeTools: [],
  });
  assert.equal(frame1[0], settled.finalItems[0]);
  assert.equal(frame1[1], settled.finalItems[1]);
  assert.equal(frame1[2], settled.finalItems[2]);
  assert.equal(frame2[0], frame1[0]);
  assert.equal(frame2[1], frame1[1]);
  assert.equal(frame2[2], frame1[2]);
  assert.deepEqual(
    frame2,
    reduceTranscript(entries, {
      busy: true,
      partialText: "Drafting reply…",
      partialToolCalls: [],
      activeTools: [],
    }),
  );
});

test("live frames share the entire settled prefix array without rebuilding it", () => {
  const settled = reduceSettledTranscript([entry(1, [user]), entry(2, [reply])]);
  const live = { busy: true, partialText: "One", partialToolCalls: [], activeTools: [] };
  const first = splitLiveTranscript(settled, live);
  const second = splitLiveTranscript(settled, { ...live, partialText: "One more" });
  assert.equal(first.prefix, settled.prefixItems);
  assert.equal(second.prefix, first.prefix);
  assert.notDeepEqual(first.tail, second.tail);
});

test("assistant items carry total token usage for the message meta row", () => {
  assert.equal(usageTokens(undefined), undefined);
  assert.equal(usageTokens({ totalTokens: 42 }), 42);
  assert.equal(usageTokens({ input: 10, output: 5, cacheRead: 3 }), 18);
  assert.equal(usageTokens({ totalTokens: 0, input: 0 }), undefined);
  const settled = reduceSettledTranscript([
    entry(1, [user]),
    entry(2, [
      {
        ...reply,
        usage: { input: 100, output: 25, cacheRead: 0, cacheWrite: 0, totalTokens: 125 },
      },
    ]),
  ]);
  const item = settled.finalItems.find((candidate) => candidate.kind === "assistant");
  assert.equal(item?.kind === "assistant" ? item.tokens : undefined, 125);
});
