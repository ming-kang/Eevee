import assert from "node:assert/strict";
import { test } from "node:test";
import { type EntryRecordPayload, parseConversationView } from "@eevee/protocol";
import { getLocale, setGlobalLocale } from "../src/lib/i18n.ts";
import {
  buildDisplayItems,
  classifyTool,
  describeToolStep,
  extractToolResultParts,
  parseCodemodeOutput,
  parseCompactionSummary,
  parseGrepOutput,
  parseMcpToolName,
  parseMemoryToolOutput,
  parseTicketSnapshot,
  parseTodoChecklist,
  parseUnifiedPatch,
  stripHarnessDiagnosticsBlock,
} from "../src/lib/transcript.ts";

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

test("buildDisplayItems preserves exact toolResult durationMs, details patch, shell exitCode/bgTask, images, and codemode nestedTools", () => {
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
          { severity: "info", code: "full_output", message: "Full output: /tmp/out.log" },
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
          content: [
            {
              type: "text",
              text: "Started background task t-abc123.\n<harness>\n[error] Command exited with code 2\n</harness>",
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
    assert.equal(bash.output, "Started background task t-abc123.");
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

test("describeToolStep generates natural-language headlines across tool categories", () => {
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

    const grepHeadline = describeToolStep({
      id: "2",
      name: "grep",
      label: "foldTurns",
      arguments: { pattern: "foldTurns", path: "apps/web/src", glob: "*.ts" },
      status: "done",
      outputText: "a.ts:1:foldTurns()\na.ts:5:export function foldTurns",
    });
    assert.equal(grepHeadline.category, "search");
    assert.equal(grepHeadline.verb, "Searched");
    assert.equal(grepHeadline.target, "foldTurns");
    assert.equal(grepHeadline.secondary, "…/web/src · *.ts");
    assert.equal(grepHeadline.meta?.text, "2 matches");

    const codemodeHeadline = describeToolStep({
      id: "3",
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
      id: "4",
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

test("parseUnifiedPatch, parseGrepOutput, parseCodemodeOutput, and parseTodoChecklist parse structured tool outputs", () => {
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

  const grepGroups = parseGrepOutput(
    ["src/a.ts:12:foo()", "src/a.ts-13-bar()", "--", "src/b.ts:4:foo(1)"].join("\n"),
  );
  assert.equal(grepGroups.length, 2);
  assert.equal(grepGroups[0]?.matches.length, 2);
  assert.equal(grepGroups[0]?.matches[1]?.context, true);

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

  const todos = parseTodoChecklist(
    [
      "Updated TODOs on ticket-abc123 (1/2 completed, rev 3).",
      "- [x] `td-1` Ship Phase A (completed)",
      "- [~] `td-2` Build Phase B (in_progress)",
    ].join("\n"),
    {},
  );
  assert.deepEqual(todos, [
    { id: "td-1", content: "Ship Phase A", status: "completed" },
    { id: "td-2", content: "Build Phase B", status: "in_progress" },
  ]);

  const askItems = buildDisplayItems(
    [
      {
        id: 1,
        conversationId: 1,
        kind: "pi.assistant",
        model: [
          {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "c-ask",
                name: "ask_user",
                arguments: {
                  kind: "question",
                  ticketId: "ticket-abc123",
                  questions: [{ question: "A?" }, { question: "B?" }],
                },
              },
              {
                type: "toolCall",
                id: "c-fail",
                name: "ask_user",
                arguments: { kind: "failure", message: "Build broke" },
              },
            ],
          },
        ],
      },
    ],
    parseConversationView(undefined).live,
  );
  const dispatch = askItems.find((i) => i.kind === "dispatch");
  assert.equal(dispatch?.kind, "dispatch");
  if (dispatch?.kind === "dispatch") {
    assert.equal(dispatch.actions.length, 2);
    assert.equal(dispatch.actions[0]?.ticketId, "ticket-abc123");
    assert.ok(dispatch.actions[0]?.target?.includes("2"));
    assert.equal(dispatch.actions[1]?.target, "Build broke");
  }
});

test("parseTicketSnapshot strips redundant headers and dispatch keeps full untruncated detail without duplicating ticketId", () => {
  const legacyText = [
    'Created draft ticket ticket-hi0mqv ("分析历史探测记录中的 Kimi 额度变化").',
    "",
    "# Ticket ticket-hi0mqv: 分析历史探测记录中的 Kimi 额度变化",
    "",
    "Status: draft",
    "",
    "## 目标",
    "全面梳理原始探测日志与报告。",
    "",
    "## 已知信息",
    `- ${"A".repeat(320)}`,
  ].join("\n");

  const snap = parseTicketSnapshot(legacyText);
  assert.ok(snap);
  assert.equal(snap.ticketId, "ticket-hi0mqv");
  assert.equal(snap.title, "分析历史探测记录中的 Kimi 额度变化");
  assert.equal(snap.status, "draft");
  assert.ok(snap.bodyMarkdown.startsWith("## 目标"));
  assert.ok(snap.bodyMarkdown.includes("A".repeat(320)));

  const currentText = [
    'Updated ticket ticket-abc123 ("Ship UI", rev 2).',
    "",
    "# Ticket ticket-abc123: Ship UI",
    "Status: open (revision 2)",
    "Forked from: ticket-zzz999",
    "",
    "Body details here.",
  ].join("\n");
  const snap2 = parseTicketSnapshot(currentText);
  assert.ok(snap2);
  assert.equal(snap2.status, "open (revision 2)");
  assert.deepEqual(snap2.metaLines, ["Forked from: ticket-zzz999"]);
  assert.equal(snap2.bodyMarkdown, "Body details here.");

  assert.equal(
    parseTicketSnapshot("Closed ticket ticket-hi0mqv as done and closed worker worker-ontw6u."),
    undefined,
  );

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
              {
                type: "toolCall",
                id: "c-create",
                name: "ticket",
                arguments: { action: "create", title: "分析历史探测记录中的 Kimi 额度变化" },
              },
              {
                type: "toolCall",
                id: "c-close",
                name: "ticket",
                arguments: { action: "close", ticketId: "ticket-hi0mqv" },
              },
              {
                type: "toolCall",
                id: "c-send",
                name: "ticket",
                arguments: { action: "send", ticketId: "ticket-hi0mqv", message: "请补充表格" },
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
          { role: "toolResult", toolCallId: "c-create", content: legacyText, isError: false },
          {
            role: "toolResult",
            toolCallId: "c-close",
            content: "Closed ticket ticket-hi0mqv as done and closed worker worker-ontw6u.",
            isError: false,
          },
          {
            role: "toolResult",
            toolCallId: "c-send",
            content: "Delivered message to ticket ticket-hi0mqv (activity: running).",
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
    assert.equal(dispatch.actions[0]?.target, "分析历史探测记录中的 Kimi 额度变化");
    assert.equal(dispatch.actions[0]?.detail, legacyText);

    assert.equal(dispatch.actions[1]?.ticketId, "ticket-hi0mqv");
    assert.equal(dispatch.actions[1]?.target, undefined);

    assert.equal(dispatch.actions[2]?.ticketId, "ticket-hi0mqv");
    assert.equal(dispatch.actions[2]?.target, undefined);
    assert.equal(dispatch.actions[2]?.promptText, "请补充表格");
  }
});

test("parseCompactionSummary and parseMemoryToolOutput parse pipe-delimited memory spans, roles, tool calls, and zoom/search outputs", () => {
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

  const leafZoom = parseMemoryToolOutput("12+1|assistant · 2026-11-28 20:07\nLine A\nLine B");
  assert.deepEqual(leafZoom, {
    mode: "leaf",
    span: "12+1",
    kind: "assistant",
    timestamp: "2026-11-28 20:07",
    body: "Line A\nLine B",
  });

  const searchOut = parseMemoryToolOutput(
    [
      "12+1|assistant · 2026-11-28 20:07|matched Kimi rates.yaml",
      "8+1|user · 2026-11-28 19:55|ask about Kimi quota",
      "Older hits may remain: search again with before=8.",
    ].join("\n"),
  );
  assert.equal(searchOut?.mode, "rows");
  if (searchOut?.mode === "rows") {
    assert.equal(searchOut.rows.length, 2);
    assert.equal(searchOut.rows[0]?.span, "12+1");
    assert.equal(searchOut.rows[0]?.kind, "assistant");
    assert.equal(searchOut.rows[0]?.timestamp, "2026-11-28 20:07");
    assert.equal(searchOut.rows[0]?.summaryText, "matched Kimi rates.yaml");
    assert.equal(searchOut.footer, "Older hits may remain: search again with before=8.");
  }
});
