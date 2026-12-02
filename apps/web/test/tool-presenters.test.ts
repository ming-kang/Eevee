import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type AskUserToolDetails,
  type EntryRecordPayload,
  type GrepToolDetails,
  type MemorySearchToolDetails,
  type MemoryZoomToolDetails,
  parseConversationView,
  type ShellToolDetails,
  type TicketRecord,
  type TicketToolDetails,
  type TicketView,
} from "@eevee/protocol";
import { getLocale, setGlobalLocale } from "../src/lib/i18n.ts";
import {
  buildDisplayItems,
  classifyTool,
  describeToolStep,
  extractToolResultParts,
  formatToolLabel,
  groupGrepMatches,
  isStepLive,
  memoryViewFromDetails,
  parseCodemodeOutput,
  parseCompactionSummary,
  parseMcpToolName,
  parseUnifiedPatch,
  resolveToolPresenter,
  stripHarnessDiagnosticsBlock,
  ticketSnapshotFromDetails,
  todoEntriesFromStep,
  toolActivity,
} from "../src/lib/transcript.ts";

function makeTicketRecord(overrides: Partial<TicketRecord> = {}): TicketRecord {
  return {
    id: "ticket-hi0mqv",
    title: "Analyze Kimi quota changes",
    body: "## Goal\nReview raw probe logs.",
    todos: [
      { id: "todo-000001", content: "Ship Phase A", status: "completed" },
      { id: "todo-000002", content: "Build Phase B", status: "in_progress" },
    ],
    status: "open",
    revision: 2,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function makeTicketView(overrides: Partial<TicketRecord> = {}): TicketView {
  return {
    ticket: makeTicketRecord(overrides),
    displayStatus: "active",
    activity: "running",
    activeTaskCount: 0,
    tasks: [],
    pendingInboxCount: 0,
  };
}

test("stripHarnessDiagnosticsBlock and extractToolResultParts retain images and drop duplicate harness diagnostics", () => {
  const raw = "line 1\nline 2\n<harness>\n[info] 10 more lines\n</harness>";
  assert.equal(stripHarnessDiagnosticsBlock(raw), "line 1\nline 2");

  const parts = extractToolResultParts(
    [
      { type: "text", text: "ok" },
      { type: "image", data: "Zm9v", mimeType: "image/png" },
      { type: "text", text: "<harness>\n[info] Read image file [image/png].\n</harness>" },
    ],
    true,
  );
  assert.equal(parts.text, "ok");
  assert.deepEqual(parts.images, [{ data: "Zm9v", mimeType: "image/png" }]);
});

test("buildDisplayItems reads typed shell, edit, read, and codemode details directly", () => {
  const shellDetails: ShellToolDetails = {
    kind: "shell",
    shell: "bash",
    command: "npm test",
    exitCode: 2,
    backgrounded: true,
    taskId: "t-abc123",
    spillPath: "/tmp/out.log",
  };

  const entries: EntryRecordPayload[] = [
    {
      id: 1,
      conversationId: 1,
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          timestamp: 1000,
          content: [
            { type: "toolCall", id: "c-bash", name: "bash", arguments: { command: "npm test" } },
            {
              type: "toolCall",
              id: "c-edit",
              name: "edit",
              arguments: { path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] },
            },
            { type: "toolCall", id: "c-read", name: "read", arguments: { path: "img.png" } },
            { type: "toolCall", id: "c-code", name: "codemode", arguments: { code: "return 1;" } },
          ],
        },
      ],
    },
    {
      id: 2,
      conversationId: 1,
      kind: "pi.tool-result",
      data: {
        diagnostics: [
          { severity: "error", code: "exit_code", message: "Command exited with code 2" },
        ],
      },
      model: [
        {
          role: "toolResult",
          toolCallId: "c-bash",
          toolName: "bash",
          isError: true,
          durationMs: 3450,
          timestamp: 9000,
          details: shellDetails,
          content: [
            {
              type: "text",
              text: "output line\n<harness>\n[error] Command exited with code 2\n</harness>",
            },
          ],
        },
      ],
    },
    {
      id: 3,
      conversationId: 1,
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          toolCallId: "c-edit",
          toolName: "edit",
          durationMs: 120,
          details: {
            patch: "@@ -10,2 +10,2 @@\n-const a = 1;\n+const b = 2;\n",
            firstChangedLine: 10,
          },
          content: [{ type: "text", text: "ok" }],
        },
      ],
    },
    {
      id: 4,
      conversationId: 1,
      kind: "pi.tool-result",
      data: { diagnostics: [{ severity: "info", code: "image", message: "Read image" }] },
      model: [
        {
          role: "toolResult",
          toolCallId: "c-read",
          toolName: "read",
          content: [{ type: "image", data: "YWJj", mimeType: "image/webp" }],
        },
      ],
    },
    {
      id: 5,
      conversationId: 1,
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          toolCallId: "c-code",
          toolName: "codemode",
          durationMs: 880,
          details: {
            calls: [
              { id: 1, name: "read", args: '{"path":"a.ts"}', status: "ok", durationMs: 12 },
              { id: 2, name: "grep", args: '{"pattern":"foo"}', status: "error", error: "boom" },
            ],
          },
          content: [{ type: "text", text: "done" }],
        },
      ],
    },
  ];

  const live = parseConversationView(undefined).live;
  const items = buildDisplayItems(entries, live);
  const bash = items.find((i) => i.kind === "bash");
  assert.equal(bash?.kind, "bash");
  if (bash?.kind === "bash") {
    assert.equal(bash.shell, "bash");
    assert.equal(bash.durationMs, 3450);
    assert.equal(bash.exitCode, 2);
    assert.equal(bash.backgroundTaskId, "t-abc123");
    assert.equal(bash.fullOutputPath, "/tmp/out.log");
    assert.equal(bash.output, "output line");
  }

  const edit = items.find((i) => i.kind === "edit");
  assert.equal(edit?.kind, "edit");
  if (edit?.kind === "edit") {
    assert.equal(edit.firstChangedLine, 10);
    assert.ok(edit.patch?.includes("@@ -10,2 +10,2 @@"));
  }

  const toolsItem = items.find((i) => i.kind === "tools");
  assert.equal(toolsItem?.kind, "tools");
  if (toolsItem?.kind === "tools") {
    const readStep = toolsItem.steps.find((s) => s.id === "c-read");
    assert.deepEqual(readStep?.images, [{ data: "YWJj", mimeType: "image/webp" }]);

    const codeStep = toolsItem.steps.find((s) => s.id === "c-code");
    assert.equal(codeStep?.nestedCalls?.length, 2);
    assert.equal(codeStep?.nestedCalls?.[0]?.name, "read");
    assert.equal(codeStep?.nestedCalls?.[1]?.status, "error");
    assert.equal(codeStep?.nestedCalls?.[1]?.error, "boom");
  }
});

test("unified tool presenter registry routes activity, category, view, bucket, labels, and isStepLive", () => {
  assert.equal(toolActivity("read"), "read");
  assert.equal(toolActivity("edit"), "edit");
  assert.equal(toolActivity("powershell"), "commands");
  assert.equal(toolActivity("zoom"), "memory");
  assert.equal(toolActivity("tool_search"), "search");
  assert.equal(toolActivity("codemode"), "scripts");
  assert.equal(toolActivity("custom_tool"), "tools");

  assert.equal(resolveToolPresenter("bash").bucket({}), "shell");
  assert.equal(resolveToolPresenter("write").bucket({}), "edit");
  assert.equal(resolveToolPresenter("ask_user").bucket({}), "dispatch");
  assert.equal(resolveToolPresenter("ticket").bucket({ action: "create" }), "dispatch");
  assert.equal(resolveToolPresenter("ticket").bucket({ action: "todos" }), "step");
  assert.equal(resolveToolPresenter("ticket").bucket({ action: "read" }), "step");
  assert.equal(
    resolveToolPresenter("ticket").bucket({ action: "read", ticketId: "ticket-abc123" }),
    "dispatch",
  );

  assert.equal(resolveToolPresenter("read").view, "read");
  assert.equal(resolveToolPresenter("grep").view, "grep");
  assert.equal(resolveToolPresenter("find").view, "list");
  assert.equal(resolveToolPresenter("ls").view, "list");
  assert.equal(resolveToolPresenter("tool_search").view, "generic");
  assert.equal(resolveToolPresenter("codemode").view, "codemode");
  assert.equal(resolveToolPresenter("tasks").view, "tasks");
  assert.equal(resolveToolPresenter("ticket").view, "ticket");
  assert.equal(resolveToolPresenter("zoom").view, "memory");
  assert.equal(resolveToolPresenter("search").view, "memory");
  assert.equal(resolveToolPresenter("deepwiki__question").view, "generic");

  assert.equal(formatToolLabel("read", { path: "src/a.ts", offset: 12 }), "src/a.ts:12");
  assert.equal(formatToolLabel("bash", { command: "git status" }), "git status");
  assert.equal(formatToolLabel("ticket", { action: "todos", todos: [{}, {}] }), "ticket todos (2)");

  assert.equal(isStepLive("pending"), true);
  assert.equal(isStepLive("running"), true);
  assert.equal(isStepLive("sleeping"), true);
  assert.equal(isStepLive("waiting"), true);
  assert.equal(isStepLive("done"), false);
  assert.equal(isStepLive("error"), false);
});

test("describeToolStep generates headlines using typed grep, ticket, memory, codemode, and MCP details", () => {
  const prevLocale = getLocale();
  setGlobalLocale("en");
  try {
    const readHeadline = describeToolStep({
      id: "1",
      name: "read",
      label: "apps/web/src/App.tsx",
      arguments: { path: "apps/web/src/App.tsx", offset: 10, limit: 20 },
      status: "done",
      outputText: "a\nb\nc",
    });
    assert.equal(readHeadline.category, "read");
    assert.equal(readHeadline.verb, "Read");
    assert.equal(readHeadline.target, "…/src/App.tsx");
    assert.equal(readHeadline.secondary, ":10-29");
    assert.equal(readHeadline.meta?.text, "3 lines");

    const grepDetails: GrepToolDetails = {
      kind: "grep",
      matches: [
        { file: "src/a.ts", line: 12, text: "foldTurns()" },
        { file: "src/a.ts", line: 13, text: "bar()", context: true },
        { file: "src/b.ts", line: 4, text: "export function foldTurns" },
      ],
    };
    const grepHeadline = describeToolStep({
      id: "2",
      name: "grep",
      label: "foldTurns",
      arguments: { pattern: "foldTurns", path: "apps/web/src", glob: "*.ts" },
      status: "done",
      details: grepDetails,
    });
    assert.equal(grepHeadline.category, "search");
    assert.equal(grepHeadline.verb, "Searched");
    assert.equal(grepHeadline.target, "foldTurns");
    assert.equal(grepHeadline.secondary, "…/web/src · *.ts");
    assert.equal(grepHeadline.meta?.text, "2 matches");

    const grouped = groupGrepMatches(grepDetails);
    assert.equal(grouped.length, 2);
    assert.equal(grouped[0]?.matches.length, 2);
    assert.equal(grouped[0]?.matches[1]?.context, true);

    const todosDetails: TicketToolDetails = {
      kind: "ticket",
      action: "todos",
      ticket: makeTicketRecord(),
    };
    const todosHeadline = describeToolStep({
      id: "3",
      name: "ticket",
      label: "ticket todos",
      arguments: { action: "todos" },
      status: "done",
      details: todosDetails,
    });
    assert.equal(todosHeadline.meta?.text, "1/2");
    assert.equal(todosHeadline.meta?.tone, "info");

    const searchDetails: MemorySearchToolDetails = {
      kind: "memory_search",
      query: "Kimi quota",
      hits: [
        {
          start: 12,
          size: 1,
          span: "12+1",
          kind: "assistant",
          at: 1_700_000_000_000,
          text: "hit 1",
        },
        { start: 8, size: 1, span: "8+1", kind: "user", at: 1_700_000_000_000, text: "hit 2" },
      ],
      nextBefore: 8,
    };
    const memSearchHeadline = describeToolStep({
      id: "4",
      name: "search",
      label: "Kimi quota",
      arguments: { query: "Kimi quota" },
      status: "done",
      details: searchDetails,
    });
    assert.equal(memSearchHeadline.category, "memory");
    assert.equal(memSearchHeadline.target, "Kimi quota");
    assert.equal(memSearchHeadline.meta?.text, "2 matches");

    const codemodeHeadline = describeToolStep({
      id: "5",
      name: "codemode",
      label: "codemode",
      arguments: { code: "return 1;" },
      status: "done",
      nestedCalls: [
        { id: "1", name: "read", status: "ok" },
        { id: "2", name: "read", status: "ok" },
        { id: "3", name: "grep", status: "error", error: "invalid regex" },
      ],
    });
    assert.equal(codemodeHeadline.category, "codemode");
    assert.equal(codemodeHeadline.target, "read ×2 · grep");
    assert.equal(codemodeHeadline.meta?.tone, "danger");

    const mcpHeadline = describeToolStep({
      id: "6",
      name: "deepwiki__question",
      label: "How does routing work?",
      arguments: { question: "How does routing work?" },
      status: "done",
    });
    assert.equal(classifyTool("deepwiki__question", {}), "mcp");
    assert.deepEqual(parseMcpToolName("deepwiki__question"), {
      namespace: "deepwiki",
      toolName: "question",
    });
    assert.equal(mcpHeadline.namespace, "deepwiki");
    assert.equal(mcpHeadline.verb, "question");
  } finally {
    setGlobalLocale(prevLocale);
  }
});

test("typed ticket, ask_user, memory_zoom, and memory_search details drive snapshots, todos, and dispatch items", () => {
  const ticketView = makeTicketView({
    sourceTicketId: "ticket-zzz999",
    note: "ready for review",
  });
  const ticketDetails: TicketToolDetails = {
    kind: "ticket",
    action: "create",
    view: ticketView,
  };
  const snap = ticketSnapshotFromDetails(ticketDetails);
  assert.ok(snap);
  assert.equal(snap.ticketId, "ticket-hi0mqv");
  assert.equal(snap.title, "Analyze Kimi quota changes");
  assert.equal(snap.status, "active");
  assert.deepEqual(snap.metaLines, ["@ticket-zzz999", "ready for review"]);
  assert.equal(snap.bodyMarkdown, "## Goal\nReview raw probe logs.");

  assert.deepEqual(
    todoEntriesFromStep({ details: ticketDetails, arguments: { action: "todos" } }),
    [
      { id: "todo-000001", content: "Ship Phase A", status: "completed" },
      { id: "todo-000002", content: "Build Phase B", status: "in_progress" },
    ],
  );
  assert.deepEqual(
    todoEntriesFromStep({
      arguments: {
        action: "todos",
        ops: [
          { op: "add", content: "Write tests", status: "pending" },
          { op: "remove", id: "todo-000001" },
        ],
      },
    }),
    [
      { content: "Write tests", status: "pending" },
      { id: "todo-000001", content: "todo-000001", status: "removed" },
    ],
  );

  const askDetails: AskUserToolDetails = {
    kind: "ask_user",
    item: {
      id: "inb-1",
      ticketId: "ticket-abc123",
      kind: "question",
      status: "pending",
      payload: {
        kind: "question",
        items: [{ question: "A?", options: ["Yes", "No"] }, { question: "B?" }],
      },
      createdAt: 1000,
      updatedAt: 1000,
    },
  };

  const items = buildDisplayItems(
    [
      {
        id: 1,
        conversationId: 1,
        kind: "pi.assistant",
        model: [
          {
            role: "assistant",
            content: [
              { type: "toolCall", id: "c-create", name: "ticket", arguments: { action: "create" } },
              {
                type: "toolCall",
                id: "c-ask",
                name: "ask_user",
                arguments: { kind: "question" },
              },
              {
                type: "toolCall",
                id: "c-send",
                name: "ticket",
                arguments: { action: "send", ticketId: "ticket-hi0mqv", message: "Add a table" },
              },
            ],
          },
        ],
      },
      {
        id: 2,
        conversationId: 1,
        kind: "pi.tool-result",
        model: [
          {
            role: "toolResult",
            toolCallId: "c-create",
            details: ticketDetails,
            content: "Created ticket",
            isError: false,
          },
          {
            role: "toolResult",
            toolCallId: "c-ask",
            details: askDetails,
            content: "Waiting for answer",
            isError: false,
          },
          {
            role: "toolResult",
            toolCallId: "c-send",
            content: "Delivered",
            isError: false,
          },
        ],
      },
    ],
    parseConversationView(undefined).live,
  );

  const dispatch = items.find((i) => i.kind === "dispatch");
  assert.equal(dispatch?.kind, "dispatch");
  if (dispatch?.kind === "dispatch") {
    assert.equal(dispatch.actions.length, 3);
    assert.equal(dispatch.actions[0]?.ticketId, "ticket-hi0mqv");
    assert.equal(dispatch.actions[0]?.target, "Analyze Kimi quota changes");
    assert.equal(dispatch.actions[0]?.details, ticketDetails);

    assert.equal(dispatch.actions[1]?.ticketId, "ticket-abc123");
    assert.ok(dispatch.actions[1]?.target?.includes("2"));
    assert.ok(dispatch.actions[1]?.promptText?.includes("- A?"));
    assert.ok(dispatch.actions[1]?.promptText?.includes("`Yes` · `No`"));

    assert.equal(dispatch.actions[2]?.ticketId, "ticket-hi0mqv");
    assert.equal(dispatch.actions[2]?.target, undefined);
    assert.equal(dispatch.actions[2]?.promptText, "Add a table");
  }

  const leafZoom: MemoryZoomToolDetails = {
    kind: "memory_zoom",
    mode: "leaf",
    span: "12+1",
    start: 12,
    size: 1,
    leafKind: "assistant",
    at: 1_700_000_000_000,
    text: "Line A\nLine B",
  };
  const leafView = memoryViewFromDetails(leafZoom);
  assert.equal(leafView?.mode, "leaf");
  if (leafView?.mode === "leaf") {
    assert.equal(leafView.span, "12+1");
    assert.equal(leafView.kind, "assistant");
    assert.equal(leafView.body, "Line A\nLine B");
    assert.ok(leafView.timestamp);
  }

  const branchZoom: MemoryZoomToolDetails = {
    kind: "memory_zoom",
    mode: "branch",
    span: "8+4",
    start: 8,
    size: 4,
    rows: [
      { start: 8, size: 2, span: "8+2", text: "First half" },
      { start: 10, size: 2, span: "10+2", pending: true, text: "Pending half" },
    ],
  };
  const branchView = memoryViewFromDetails(branchZoom);
  assert.equal(branchView?.mode, "rows");
  if (branchView?.mode === "rows") {
    assert.equal(branchView.rows.length, 2);
    assert.equal(branchView.rows[0]?.span, "8+2");
    assert.equal(branchView.rows[1]?.pending, true);
  }

  const searchDetails: MemorySearchToolDetails = {
    kind: "memory_search",
    query: "Kimi",
    hits: [
      {
        start: 12,
        size: 1,
        span: "12+1",
        kind: "assistant",
        at: 1_700_000_000_000,
        text: "matched",
      },
    ],
    nextBefore: 8,
  };
  const searchView = memoryViewFromDetails(searchDetails);
  assert.equal(searchView?.mode, "rows");
  if (searchView?.mode === "rows") {
    assert.equal(searchView.rows.length, 1);
    assert.equal(searchView.rows[0]?.span, "12+1");
    assert.equal(searchView.rows[0]?.kind, "assistant");
    assert.equal(searchView.rows[0]?.summaryText, "matched");
    assert.equal(searchView.nextBefore, 8);
  }
});

test("parseUnifiedPatch and parseCodemodeOutput parse structured diff and codemode outputs", () => {
  const rows = parseUnifiedPatch(
    [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -4,3 +4,4 @@ export function f()",
      " const x = 1;",
      "-const y = 2;",
      "+const y = 3;",
      "+const z = 4;",
      " return x;",
    ].join("\n"),
  );
  assert.equal(rows[0]?.kind, "hunk");
  assert.deepEqual(rows[1], { kind: "ctx", oldLine: 4, newLine: 4, text: "const x = 1;" });
  assert.deepEqual(rows[2], { kind: "del", oldLine: 5, text: "const y = 2;" });
  assert.deepEqual(rows[3], { kind: "add", newLine: 5, text: "const y = 3;" });
  assert.deepEqual(rows[4], { kind: "add", newLine: 6, text: "const z = 4;" });
  assert.deepEqual(rows[5], { kind: "ctx", oldLine: 6, newLine: 7, text: "return x;" });

  const sections = parseCodemodeOutput(
    [
      "==> text 1/2 <==",
      "first body",
      "==> text 2/2 <==",
      "second body",
      "<console_output>",
      "debug log",
      "</console_output>",
    ].join("\n"),
  );
  assert.deepEqual(sections, [
    { kind: "text", title: "text 1/2", content: "first body" },
    { kind: "text", title: "text 2/2", content: "second body" },
    { kind: "console", content: "debug log" },
  ]);
});

test("parseCompactionSummary parses <memory> spans, roles, tool calls, and plain markdown fallback", () => {
  const compactionText = [
    "The conversation history before this point was compacted into the following summary:",
    "",
    "<summary>",
    "<memory>",
    "0+1|user: 你好呀",
    '3+1|assistant: 我先梳理记录 → ls {"path":"records"} → find {"path":"records","pattern":"**/*.jsonl"} → find {"path":"records","pattern":"**/report.md"} → read {"path":"rates.yaml"}',
    "4+1|tool: read: # Kimi Code 订阅基准数据",
    "5+1|tool: bash (error): exit code 1",
    '9+1|assistant: → ticket {"action":"create","title":"分析 Kimi 额度变化","body":"## 目标"}',
    "16+4|汇总了 4 条关于 Kimi 扣费系数的记录。",
    "20+1|(not summarized yet: zoom it) user: 补充一句",
    "</memory>",
    "</summary>",
  ].join("\n");

  const parsed = parseCompactionSummary(compactionText);
  assert.ok(parsed.forest);
  assert.equal(parsed.forest.rows.length, 7);
  assert.equal(parsed.forest.totalMessages, 10);
  assert.equal(parsed.forest.mergedCount, 1);
  assert.equal(parsed.forest.leafCount, 6);
  assert.equal(parsed.trailingText, undefined);

  const plainWrapped = parseCompactionSummary(
    "The conversation history before this point was compacted into the following summary:\n\n<summary>\n## Goal\nFix bug\n</summary>",
  );
  assert.equal(plainWrapped.forest, undefined);
  assert.equal(plainWrapped.raw, "## Goal\nFix bug");

  const [r0, r3, r4, r5, r9, r16, r20] = parsed.forest.rows;
  assert.equal(r0?.span, "0+1");
  assert.equal(r0?.kind, "user");
  assert.equal(r0?.summaryText, "你好呀");

  assert.equal(r3?.span, "3+1");
  assert.equal(r3?.kind, "assistant");
  assert.equal(r3?.summaryText, "我先梳理记录");
  assert.deepEqual(r3?.toolCalls, ["ls", "find ×2", "read"]);

  assert.equal(r4?.kind, "tool");
  assert.equal(r4?.toolName, "read");
  assert.equal(r4?.summaryText, "# Kimi Code 订阅基准数据");

  assert.equal(r5?.toolName, "bash");
  assert.equal(r5?.toolError, true);

  assert.equal(r9?.summaryText, "");
  assert.deepEqual(r9?.toolCalls, ["ticket(create) 分析 Kimi 额度变化"]);

  assert.equal(r16?.span, "16+4");
  assert.equal(r16?.size, 4);
  assert.equal(r16?.kind, undefined);

  assert.equal(r20?.pending, true);
  assert.equal(r20?.kind, "user");
  assert.equal(r20?.summaryText, "补充一句");
});
