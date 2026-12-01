import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ConversationViewPayload,
  type EntryRecordPayload,
  parseConversationView,
} from "@eevee/protocol";
import { noticeMetaLabel } from "../src/components/transcript/noticeMeta.ts";
import {
  buildDisplayItems,
  closedWorkedItems,
  findMatches,
  foldTurns,
  formatToolLabel,
  lastContextUsage,
  outlineEntries,
} from "../src/lib/transcript.ts";

function makeView(docs: Record<string, Record<string, unknown>>): ConversationViewPayload {
  return {
    conversation: { id: 1 },
    entries: [],
    docs,
  };
}

test("parseConversationView + buildDisplayItems render live partial text, thinking, and tools", () => {
  const parsed = parseConversationView(
    makeView({
      "pi.live": {
        run: { turns: 3 },
        generation: {
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "checking files" },
              {
                type: "toolCall",
                id: "tc1",
                name: "read",
                arguments: { path: "src/app.ts", offset: 10 },
              },
              { type: "text", text: "Looking at it" },
            ],
          },
          retry: { error: "rate limit" },
        },
        tools: [
          {
            callId: "tc2",
            name: "bash",
            status: "running",
            output: "running tests...",
            diagnostics: [{ severity: "warning", message: "slow command" }],
          },
        ],
        compactions: [{}],
        runFailure: { reason: "model_error", detail: "503" },
      },
      "pi.inbox": {
        items: [
          { id: 1, mode: "steer", content: "focus on tests" },
          { id: 2, mode: "write", entry: { kind: "pi.reset" } },
          { id: 3, mode: "followUp", content: [{ type: "text", text: "then summarize" }] },
        ],
      },
      "pi.agent": {
        model: { provider: "anthropic", modelId: "claude-sonnet-4" },
        thinkingLevel: "high",
        cwd: "/repo",
      },
    }),
  );

  assert.equal(parsed.live.busy, true);
  assert.equal(parsed.live.turns, 3);
  assert.equal(parsed.live.compacting, true);
  assert.equal(parsed.live.retryError, "rate limit");
  assert.deepEqual(parsed.live.runFailure, { reason: "model_error", detail: "503" });
  assert.equal(parsed.queuedInputs.length, 2);
  assert.equal(parsed.agent.modelLabel, "anthropic/claude-sonnet-4");

  const items = buildDisplayItems([], parsed.live);
  assert.deepEqual(
    items.map((i) => i.kind),
    ["thinking", "tools", "bash", "assistant"],
  );
  assert.equal(items[0]?.kind === "thinking" && items[0].streaming, true);
  assert.equal(items[3]?.kind === "assistant" && items[3].text, "Looking at it");
});

test("lastContextUsage extracts the latest assistant usage totals", () => {
  const entries: EntryRecordPayload[] = [
    {
      id: 1,
      conversationId: 1,
      kind: "pi.assistant",
      model: [{ role: "assistant", content: "hi", usage: { input: 100, cacheRead: 20 } }],
    },
    {
      id: 2,
      conversationId: 1,
      kind: "pi.assistant",
      model: [{ role: "assistant", content: "next", usage: { input: 250, cacheRead: 150 } }],
    },
  ];
  assert.deepEqual(lastContextUsage(entries), { used: 400, cached: 150 });
});

test("buildDisplayItems and foldTurns render tools, ticket dispatches, edits, and fold completed turns", () => {
  const entries: EntryRecordPayload[] = [
    {
      id: 1,
      conversationId: 1,
      kind: "pi.system",
      model: [{ role: "system", content: "sys" }],
    },
    {
      id: 2,
      conversationId: 1,
      kind: "pi.user",
      model: [{ role: "user", content: "Please fix the bug", timestamp: 1000 }],
    },
    {
      id: 3,
      conversationId: 1,
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          timestamp: 2000,
          content: [
            { type: "thinking", thinking: "inspecting" },
            { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
            {
              type: "toolCall",
              id: "c2",
              name: "edit",
              arguments: { path: "a.ts", oldText: "old", newText: "new1\nnew2" },
            },
            {
              type: "toolCall",
              id: "c3",
              name: "ticket",
              arguments: { action: "start", ticketId: "ticket-abc123" },
            },
            { type: "toolCall", id: "c4", name: "bash", arguments: { command: "npm test" } },
          ],
        },
      ],
    },
    {
      id: 4,
      conversationId: 1,
      kind: "pi.tool-result",
      model: [
        { role: "toolResult", toolCallId: "c1", content: "file content", isError: false },
        { role: "toolResult", toolCallId: "c2", content: "ok", isError: false },
        { role: "toolResult", toolCallId: "c3", content: "Started ticket-abc123", isError: false },
        { role: "toolResult", toolCallId: "c4", content: "all green", isError: false },
      ],
    },
    {
      id: 5,
      conversationId: 1,
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          timestamp: 5000,
          content: [{ type: "text", text: "All done with @ticket-abc123!" }],
        },
      ],
    },
  ];

  const idleLive = parseConversationView(undefined).live;
  const raw = buildDisplayItems(entries, idleLive);
  assert.deepEqual(
    raw.map((item) => item.kind),
    ["user", "thinking", "tools", "edit", "dispatch", "bash", "assistant"],
  );

  const dispatch = raw[4];
  assert.ok(dispatch && dispatch.kind === "dispatch");
  assert.equal(dispatch.actions[0]?.ticketId, "ticket-abc123");

  const folded = foldTurns(raw, false);
  assert.deepEqual(
    folded.map((item) => item.kind),
    ["user", "worked"],
  );
  const worked = folded[1];
  assert.ok(worked && worked.kind === "worked");
  assert.equal(worked.ms, 4000);
  assert.deepEqual(
    closedWorkedItems(worked).map((i) => i.kind),
    ["dispatch", "assistant"],
  );

  const outline = outlineEntries(folded);
  assert.equal(outline.length, 1);
  assert.equal(outline[0]?.text, "Please fix the bug");

  const matches = findMatches(folded, "ticket-abc123");
  assert.equal(matches.length, 1);
});

test("noticeMetaLabel formats all protocol NoticeData and TaskNotificationData variants", () => {
  const handoff = noticeMetaLabel({
    kind: "notice",
    data: {
      type: "handoff",
      ticketId: "ticket-abc123",
      ticketTitle: "Fix timeout",
      epoch: 1,
      conversationId: 2,
      answerEntryId: 9,
    },
  });
  assert.equal(handoff.ticketId, "ticket-abc123");
  assert.equal(handoff.tone, "default");

  const failed = noticeMetaLabel({
    kind: "notice",
    data: {
      type: "execution_failed",
      ticketId: "ticket-abc123",
      ticketTitle: "DB migration",
      epoch: 1,
      reason: "model_error",
      detail: "503",
    },
  });
  assert.equal(failed.ticketId, "ticket-abc123");
  assert.equal(failed.tone, "danger");
  assert.equal(failed.stage, "blocked");

  const updated = noticeMetaLabel({
    kind: "notice",
    data: {
      type: "ticket_updated",
      ticketId: "ticket-abc123",
      title: "Refactor",
      revision: 3,
    },
  });
  assert.equal(updated.ticketId, "ticket-abc123");
  assert.equal(updated.badge?.text, "r3");

  const answered = noticeMetaLabel({
    kind: "notice",
    data: {
      type: "inbox_answered",
      inboxId: "inb-12",
      ticketId: "ticket-abc123",
      kind: "question",
      answers: ["Yes"],
    },
  });
  assert.equal(answered.ticketId, "ticket-abc123");
  assert.equal(answered.badge?.tone, "positive");

  const dismissed = noticeMetaLabel({
    kind: "notice",
    data: {
      type: "inbox_dismissed",
      inboxId: "inb-13",
      kind: "review",
    },
  });
  assert.equal(dismissed.ticketId, undefined);
  assert.equal(dismissed.badge?.tone, "warning");

  const taskCancelled = noticeMetaLabel({
    kind: "task_notification",
    data: {
      taskId: "t1",
      status: "cancelled",
      command: "npm test",
      cancelReason: "user",
    },
  });
  assert.equal(taskCancelled.badge?.text, "cancelled (user)");
  assert.equal(taskCancelled.stage, "blocked");
});

test("buildDisplayItems separates user images and <file> parts cleanly and formats ticket labels", () => {
  assert.equal(formatToolLabel("ticket", { action: "todos", todos: [{}, {}] }), "ticket todos (2)");
  assert.equal(
    formatToolLabel("ticket", { action: "edit", ticketId: "ticket-abc123" }),
    "ticket edit ticket-abc123",
  );

  const entries: EntryRecordPayload[] = [
    {
      id: 10,
      conversationId: 1,
      kind: "pi.user",
      model: [
        {
          role: "user",
          content: [
            { type: "image", data: "AAAA", mimeType: "image/png" },
            {
              type: "text",
              text: '<file name="a.ts" path="src/a.ts" type="text/typescript" size="12">\nconst x = 1;\n</file>',
            },
            { type: "text", text: "Check @src/a.ts" },
          ],
          timestamp: 1000,
        },
      ],
    },
  ];
  const items = buildDisplayItems(entries, parseConversationView(undefined).live);
  assert.equal(items.length, 1);
  const user = items[0];
  assert.ok(user && user.kind === "user");
  assert.equal(user.text, "Check @src/a.ts");
  assert.deepEqual(user.images, [{ data: "AAAA", mimeType: "image/png" }]);
  assert.deepEqual(user.files, [
    {
      name: "a.ts",
      path: "src/a.ts",
      mimeType: "text/typescript",
      size: 12,
      content: "const x = 1;",
    },
  ]);
});

test("buildDisplayItems surfaces pi.tool-result entry.data.diagnostics on completed generic, bash, and edit items", () => {
  const entries: EntryRecordPayload[] = [
    {
      id: 20,
      conversationId: 1,
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          timestamp: 1000,
          content: [
            { type: "toolCall", id: "g1", name: "grep", arguments: { pattern: "TODO" } },
            { type: "toolCall", id: "l1", name: "ls", arguments: { path: "." } },
            { type: "toolCall", id: "b1", name: "bash", arguments: { command: "npm test" } },
            {
              type: "toolCall",
              id: "e1",
              name: "edit",
              arguments: { path: "src/app.ts", oldText: "a", newText: "b" },
            },
          ],
        },
      ],
    },
    {
      id: 21,
      conversationId: 1,
      kind: "pi.tool-result",
      data: {
        diagnostics: [{ severity: "warning", code: "truncated", message: "Match limit reached" }],
      },
      model: [
        { role: "toolResult", toolCallId: "g1", content: "src/a.ts:1: TODO", isError: false },
      ],
    },
    {
      id: 22,
      conversationId: 1,
      kind: "pi.tool-result",
      data: {
        diagnostics: [{ severity: "info", message: "Hidden entries omitted" }],
      },
      model: [
        { role: "toolResult", toolCallId: "l1", content: "src/\npackage.json", isError: false },
      ],
    },
    {
      id: 23,
      conversationId: 1,
      kind: "pi.tool-result",
      data: {
        diagnostics: [{ severity: "warning", code: "backgrounded", message: "Promoted to task-1" }],
      },
      model: [{ role: "toolResult", toolCallId: "b1", content: "running", isError: false }],
    },
    {
      id: 24,
      conversationId: 1,
      kind: "pi.tool-result",
      data: {
        diagnostics: [{ severity: "error", code: "lint", message: "Trailing newline missing" }],
      },
      model: [{ role: "toolResult", toolCallId: "e1", content: "ok", isError: false }],
    },
  ];

  const idleLive = parseConversationView(undefined).live;
  assert.equal(idleLive.activeTools.length, 0);

  const items = buildDisplayItems(entries, idleLive);
  assert.deepEqual(
    items.map((item) => item.kind),
    ["tools", "bash", "edit"],
  );

  const toolsItem = items[0];
  assert.ok(toolsItem && toolsItem.kind === "tools");
  assert.deepEqual(toolsItem.steps[0]?.diagnostics, [
    { severity: "warning", code: "truncated", message: "Match limit reached" },
  ]);
  assert.deepEqual(toolsItem.steps[1]?.diagnostics, [
    { severity: "info", message: "Hidden entries omitted" },
  ]);

  const bashItem = items[1];
  assert.ok(bashItem && bashItem.kind === "bash");
  assert.deepEqual(bashItem.diagnostics, [
    { severity: "warning", code: "backgrounded", message: "Promoted to task-1" },
  ]);

  const editItem = items[2];
  assert.ok(editItem && editItem.kind === "edit");
  assert.deepEqual(editItem.diagnostics, [
    { severity: "error", code: "lint", message: "Trailing newline missing" },
  ]);
});

test("buildDisplayItems preserves diagnostic codes on live tool slots", () => {
  const parsed = parseConversationView(
    makeView({
      "pi.live": {
        run: { turns: 1 },
        tools: [
          {
            callId: "live-1",
            name: "bash",
            status: "running",
            output: "building…",
            diagnostics: [{ severity: "warning", code: "slow_cmd", message: "Running slowly" }],
          },
        ],
      },
    }),
  );

  const items = buildDisplayItems([], parsed.live);
  assert.equal(items.length, 1);
  const bashItem = items[0];
  assert.ok(bashItem && bashItem.kind === "bash");
  assert.deepEqual(bashItem.diagnostics, [
    { severity: "warning", code: "slow_cmd", message: "Running slowly" },
  ]);
});
