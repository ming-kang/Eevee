import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryModelMessagePayload } from "@eevee/protocol";
import {
  diffStats,
  formatMessageTime,
  isGroupedMessage,
  parseUserReferences as parseRefs,
  reduceTranscript as reduce,
  latestRouterRetryKey as retryKey,
  reduceSettledTranscript as settledOf,
  splitLiveTranscript,
  type ToolStep,
  type TranscriptItem,
  toolAction,
  toolSummary,
  workedOpen,
} from "./transcript.ts";
import { findMatches, buildQuotedTargets as quotedTargets } from "./transcript-targets.ts";
import { stepHeading, summarizeWork } from "./work-summary.ts";

type Live = NonNullable<Parameters<typeof reduce>[1]>;
type Msg = EntryModelMessagePayload;
type P = Partial<Msg>;
const e = (id: number, model: Msg[], kind = "message") => ({
  id,
  conversationId: 1,
  kind,
  model,
});
const c = (id: string, name: string, args = {}) => ({
  type: "toolCall",
  id,
  name,
  arguments: args,
});
const u = (c: unknown, x: P = {}): Msg => ({ role: "user", content: c, ...x });
const a = (c: unknown, x: P = {}): Msg => ({ role: "assistant", content: c, ...x });
const r = (id: string, c: unknown, x: P = {}): Msg => ({
  role: "toolResult",
  toolCallId: id,
  content: c,
  ...x,
});
const live = (p: Partial<Live> = {}): Live => ({
  busy: true,
  partialText: "",
  partialToolCalls: [],
  activeTools: [],
  ...p,
});
const stepsOf = (item?: TranscriptItem): ToolStep[] =>
  item?.kind === "worked" ? item.steps.filter((s): s is ToolStep => s.kind !== "thought") : [];
const u0 = u("Check the release", { timestamp: 1000 });
const reply = a("Release is ready. Release notes follow.", { timestamp: 5500 });

test("report cards use the structured body even when it contains a model heading or an edited-path marker", () => {
  const body =
    "Same answer.\n\n---\n\nTicket tk-12345678 [review] (run 7):\n\nExample.\n\nEdited (edit/write): not metadata";
  const card = {
    ticketId: "tk-12345678",
    title: "Sample",
    status: "review",
    conversationId: 3,
    editedPaths: ["src/env, dev.js"],
    body,
  };
  const content = "A completely different model-facing format.";
  const [notice] = reduce([
    {
      ...e(1, [u(content)], "eevee.notice"),
      data: {
        type: "ticket_reports",
        reports: [
          { ...card, run: 2 },
          { ...card, run: 1 },
        ],
      },
    },
  ]);
  assert.ok(notice?.kind === "notice");
  assert.deepEqual(
    notice.reports?.map((item) => [item.run, item.body]),
    [
      [2, body],
      [1, body],
    ],
  );
});

test("retry only on latest completed/truncated/stopped reply or a stopped user-only tail", () => {
  for (const stopReason of ["stop", "length", "aborted"]) {
    const settled = settledOf([
      e(1, [u0, reply]),
      e(2, [u("Again")]),
      e(3, [a(stopReason === "aborted" ? "" : reply.content, { stopReason })]),
      e(4, [u("Worker update")], "eevee.notice"),
    ]);
    assert.equal(retryKey(settled, { busy: false }), "3:0");
    assert.equal(retryKey(settled, { busy: true }), undefined);
  }
  const tail = settledOf([e(1, [u0, reply]), e(2, [u0])]);
  assert.equal(retryKey(tail, { busy: false }), undefined);
  assert.equal(retryKey(tail, { busy: false, runFailure: { reason: "aborted" } }), "2:0");
  assert.equal(retryKey(tail, { busy: true, runFailure: { reason: "aborted" } }), undefined);
});

test("semantic tool summaries and progressive labels, representative per verb", () => {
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
    ["today", { action: "search", query: "deploy" }, "Searched Today", "deploy"],
    ["memory", { action: "search", query: "sidebar" }, "Searched memory", "sidebar"],
    ["memory", { action: "read", range: "12..17" }, "Read memory", "12..17"],
    ["today", { action: "search", query: "deploy" }, "Searched Today", "deploy"],
    ["tasks", { action: "kill", taskId: "job" }, "Killed task", "job"],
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
  const tenses = [
    ["read", "Reading file", "Read file"],
    ["edit", "Editing file", "Edited file"],
    ["bash", "Running shell command", "Ran shell command"],
    ["write", "Creating file", "Created file"],
    ["grep", "Searching file contents", "Searched file contents"],
    ["mcp__docs__read_page", "Calling read_page on docs", "Called read_page on docs"],
  ] as const;
  for (const [name, doing, done] of tenses) {
    assert.equal(toolAction(name, { status: "running" }), doing);
    assert.equal(toolAction(name, { status: "done" }), done);
  }
  assert.equal(
    toolAction("today", { args: { action: "edit" }, status: "running" }),
    "Editing Today",
  );
  assert.equal(toolAction("today", { args: { action: "read" }, status: "done" }), "Read Today");
  assert.equal(toolAction("today", { status: "running" }), "Manage Today");
  assert.equal(
    toolAction("read", { args: { path: "src/deep/file.ts" }, status: "running" }),
    "Reading file.ts",
  );
  assert.equal(
    toolAction("edit", { args: { path: "src\\deep\\file.ts" }, status: "done" }),
    "Edited file.ts",
  );
});

test("model operation labels and summaries identify the acted-on Ticket, Worker, report, or request", () => {
  const cases = [
    ["ticket", { action: "list" }, "Listed tickets", ""],
    ["ticket", { action: "create", title: "Verify input" }, "Created ticket", "Verify input"],
    ["ticket", { action: "read", ticketId: "tk-1" }, "Read ticket", "tk-1"],
    [
      "ticket",
      { action: "edit", ticketId: "tk-1", title: "Verify IME" },
      "Edited ticket",
      "tk-1 · Verify IME",
    ],
    ["ticket", { action: "reopen", ticketId: "tk-1" }, "Reopened ticket", "tk-1"],
    [
      "ticket",
      { action: "accept", ticketId: "tk-1", reports: ["R-00001", "R-00002"], expectedRevision: 5 },
      "Accepted ticket",
      "tk-1 · R-00001, R-00002",
    ],
    [
      "history",
      { action: "search", reportId: "R-00001", query: "test" },
      "Searched Worker history",
      "R-00001 · test",
    ],
    ["ticket", { action: "stop", ticketId: "tk-1" }, "Stopped ticket", "tk-1"],
    ["ticket", { action: "progress", text: "Checking Edge" }, "Reported progress", "Checking Edge"],
    ["ticket", { action: "outcome", value: "blocked" }, "Set outcome", "blocked"],
    [
      "worker",
      { action: "start", ticketId: "tk-1", title: "Edge check" },
      "Started Worker",
      "tk-1 · Edge check",
    ],
    [
      "worker",
      { action: "send", id: 7, message: "Use release" },
      "Sent to Worker",
      "7 · Use release",
    ],
    ["worker", { action: "stop", id: 7 }, "Stopped Worker", "7"],
    ["worker", { action: "read", id: 7 }, "Read Worker", "7"],
    ["report", { action: "list", ticketId: "tk-1" }, "Listed reports", "tk-1"],
    [
      "report",
      { action: "read", ticketId: "tk-1", reportId: "R-00001" },
      "Read report",
      "tk-1 · R-00001",
    ],
    [
      "report",
      { action: "approve", ticketId: "tk-1", reportId: "R-00001", description: "Verified" },
      "Approved report",
      "tk-1 · R-00001 · Verified",
    ],
    [
      "report",
      { action: "reject", ticketId: "tk-1", reportId: "R-00001", description: "Recheck" },
      "Rejected report",
      "tk-1 · R-00001 · Recheck",
    ],
    [
      "report",
      { action: "describe", ticketId: "tk-1", reportId: "R-00001", description: "Edge result" },
      "Updated report description",
      "tk-1 · R-00001 · Edge result",
    ],
    ["ask_router", { question: "Which build?" }, "Asked Router", "Which build?"],
    [
      "today",
      { action: "add", date: "2026-03-01", text: "Plan release" },
      "Added to Today",
      "2026-03-01 · Plan release",
    ],
    [
      "today",
      { action: "edit", date: "2026-03-01", nodeId: "n-1", text: "Ship release" },
      "Edited Today",
      "2026-03-01 · n-1 · Ship release",
    ],
    [
      "today",
      { action: "remove", date: "2026-03-01", nodeId: "n-1" },
      "Removed from Today",
      "2026-03-01 · n-1",
    ],
    [
      "ask_user",
      {
        kind: "question",
        ticketId: "tk-1",
        questions: [{ question: "Which build?" }, { question: "Which channel?" }],
      },
      "Asked you",
      "tk-1 · Which build?",
    ],
    [
      "ask_user",
      { kind: "review", ticketId: "tk-1", reportId: "R-00001", summary: "Edge verified" },
      "Requested your review",
      "tk-1 · R-00001 · Edge verified",
    ],
    [
      "ask_user",
      { kind: "failure", ticketId: "tk-1", message: "Edge unavailable" },
      "Reported failure",
      "tk-1 · Edge unavailable",
    ],
  ] as const;
  for (const [name, args, action, summary] of cases) {
    assert.equal(toolAction(name, { args }), action, `${name} ${JSON.stringify(args)}`);
    assert.equal(
      toolSummary({ key: name, name, args, output: "", status: "done" }),
      summary,
      `${name} ${JSON.stringify(args)}`,
    );
  }
  const progressive = [
    ["ticket", { action: "create" }, "Creating ticket"],
    ["ticket", { action: "edit" }, "Editing ticket"],
    ["ticket", { action: "reopen" }, "Reopening ticket"],
    ["ticket", { action: "accept" }, "Accepting ticket"],
    ["ticket", { action: "stop" }, "Stopping ticket"],
    ["ticket", { action: "progress" }, "Reporting progress"],
    ["ticket", { action: "outcome" }, "Setting outcome"],
    ["worker", { action: "start" }, "Starting Worker"],
    ["worker", { action: "send" }, "Sending to Worker"],
    ["worker", { action: "stop" }, "Stopping Worker"],
    ["worker", { action: "read" }, "Reading Worker"],
    ["report", { action: "list" }, "Listing reports"],
    ["report", { action: "read" }, "Reading report"],
    ["report", { action: "approve" }, "Approving report"],
    ["report", { action: "reject" }, "Rejecting report"],
    ["report", { action: "describe" }, "Updating report description"],
    ["ask_router", {}, "Asking Router"],
    ["today", { action: "add" }, "Adding to Today"],
    ["today", { action: "remove" }, "Removing from Today"],
    ["ask_user", { kind: "question" }, "Asking you"],
    ["ask_user", { kind: "review" }, "Requesting your review"],
    ["ask_user", { kind: "failure" }, "Reporting failure"],
  ] as const;
  for (const [name, args, label] of progressive) {
    assert.equal(toolAction(name, { args, status: "running" }), label);
  }
});

test("the transcript renders live actions, finished steps and grouped work in Chinese", () => {
  const review = {
    key: "1",
    name: "report",
    args: { action: "approve", reportId: "R-00001", ticketId: "tk-1" },
    output: "",
    status: "done",
  } as const;
  assert.equal(
    toolAction("report", { args: { action: "read" }, status: "running" }, "zh-CN"),
    "正在读取报告",
  );
  assert.equal(stepHeading(review, "zh-CN").label, "报告已通过审阅");
  assert.equal(
    summarizeWork(
      [
        review,
        { ...review, key: "2", args: { ...review.args, reportId: "R-00002" } },
        { ...review, key: "3", name: "ticket", args: { action: "accept", ticketId: "tk-1" } },
        { ...review, key: "4", name: "ask_router", args: { question: "Are we done?" } },
      ],
      3,
      "zh-CN",
    ),
    "已批准 2 份报告，已验收 1 项任务，已向 Router 提问",
  );
});

test("work summaries distinguish model operations and count distinct subjects", () => {
  const step = (key: string, name: string, args: Record<string, unknown>): ToolStep => ({
    key,
    name,
    args,
    output: "",
    status: "done",
  });
  assert.equal(
    summarizeWork([
      step("a", "ticket", { action: "create", title: "One" }),
      step("b", "ticket", { action: "edit", ticketId: "tk-1" }),
      step("c", "ticket", { action: "reopen", ticketId: "tk-1" }),
    ]),
    "Created 1 ticket, updated 1 ticket, reopened 1 ticket",
  );
  assert.equal(
    summarizeWork(
      [
        step("a", "ticket", { action: "accept", ticketId: "tk-1" }),
        step("b", "ticket", { action: "stop", ticketId: "tk-2" }),
        step("c", "ticket", { action: "progress", text: "Halfway" }),
        step("d", "ticket", { action: "outcome", value: "done" }),
      ],
      4,
    ),
    "Accepted 1 ticket, stopped 1 ticket, reported progress, set Worker outcome",
  );
  assert.equal(
    summarizeWork(
      [
        step("a", "worker", { action: "start", ticketId: "tk-1", title: "One" }),
        step("b", "worker", { action: "start", ticketId: "tk-1", title: "Two" }),
        step("c", "worker", { action: "send", id: 7, message: "Go" }),
        step("d", "worker", { action: "send", id: 7, message: "Again" }),
      ],
      4,
    ),
    "Started 2 Workers, messaged 1 Worker",
  );
  assert.equal(
    summarizeWork(
      [
        step("a", "report", { action: "approve", ticketId: "tk-1", reportId: "R-00001" }),
        step("b", "report", { action: "approve", ticketId: "tk-2", reportId: "R-00001" }),
        step("c", "report", { action: "reject", ticketId: "tk-1", reportId: "R-00002" }),
        step("d", "report", { action: "describe", ticketId: "tk-1", reportId: "R-00002" }),
      ],
      4,
    ),
    "Approved 2 reports, rejected 1 report, described 1 report",
  );
  assert.equal(
    summarizeWork(
      [
        step("a", "today", { action: "add", text: "One" }),
        step("b", "today", { action: "remove", nodeId: "n-1" }),
        step("c", "ask_router", { question: "Proceed?" }),
        step("d", "ask_user", { kind: "review", summary: "Review this" }),
      ],
      4,
    ),
    "Added to Today, removed from Today, asked Router, requested review",
  );
});

test("settled truncation/stopped/empty completions and tool duration", () => {
  const items = reduce([
    e(1, [a(reply.content, { stopReason: "length" })]),
    e(2, [a("Partial", { stopReason: "aborted" })]),
    e(3, [a("", { stopReason: "aborted" })]),
    e(4, [a("  ", { stopReason: "stop" })]),
    e(5, [a("", { stopReason: "stop", errorMessage: "failure" })]),
    e(6, [a([c("x", "read")], { stopReason: "toolUse" })]),
  ]);
  assert.deepEqual(
    items.flatMap((i) => (i.kind === "assistant" ? [i.completion] : [])),
    ["length", "aborted", "aborted", "empty"],
  );
});

test("file/ticket chips extracted, only the matching legacy file mention removed", () => {
  const src =
    'See @"README.md" and @"Unrelated.md".\n<file name="README.md" path="docs/README.md" ' +
    'type="text/markdown" size="6">\n# Docs\n</file>\n\n<ticket id="tk-1" title="Fix &quot;setup&quot;">\nBody\n</ticket>';
  const { text, references } = parseRefs(src);
  assert.equal(text, 'See and @"Unrelated.md".');
  assert.deepEqual(references, [
    { kind: "file", label: "README.md", detail: "docs/README.md" },
    { kind: "ticket", label: 'Fix "setup"', detail: "tk-1" },
  ]);
});

test("collaboration messages retain their sender and link, not model-only headers", () => {
  const items = reduce([
    e(1, [u("[Router]\nKeep it.")], "eevee.router-message"),
    {
      ...e(2, [u("Worker 7 on Ticket tk-12345678 (run 2):\n\nWhich version?")], "eevee.notice"),
      data: {
        type: "ticket_message",
        body: "Which version?",
        ticketId: "tk-12345678",
        conversationId: 7,
        run: 2,
      },
    },
    e(3, [u("[Router]\nUser text")], "pi.user"),
  ]);
  assert.deepEqual(
    items.flatMap((i) =>
      i.kind === "notice" || i.kind === "user" ? [[i.kind, i.from, i.text, i.ticketId]] : [],
    ),
    [
      ["notice", "router", "Keep it.", undefined],
      ["notice", "worker", "Which version?", "tk-12345678"],
      ["user", undefined, "[Router]\nUser text", undefined],
    ],
  );
});

test("recovery prompts never appear as messages from the user", () => {
  const items = reduce([
    e(1, [u("Question")], "pi.user"),
    e(2, [a("short", { stopReason: "length" })]),
    e(3, [u("internal request")], "eevee.reply-recovery"),
    e(4, [a("Answer")]),
  ]);
  assert.deepEqual(
    items.flatMap((item) => (item.kind === "user" ? [item.text] : [])),
    ["Question"],
  );
  assert.ok(items.some((item) => item.kind === "assistant" && item.text === "Answer"));
});

test("a Worker brief without a Ticket id becomes a chip and keeps only the guidance", () => {
  const brief = parseRefs(
    '<ticket title="Fix &quot;setup&quot;">\nBody\n\nTo-dos:\n- [ ] t1 Run\n</ticket>\n\nGo ahead',
  );
  assert.equal(brief.text, "Go ahead");
  assert.deepEqual(brief.references, [{ kind: "ticket", label: 'Fix "setup"' }]);
  const malformed = "<ticket>\nBody\n</ticket>\n\nGo";
  assert.deepEqual(parseRefs(malformed), { text: malformed, references: [] });
});

test("user images: only complete blob URLs or inline data survive", () => {
  const blobUrl = `/api/projects/demo/blobs/${"a".repeat(64)}`;
  const img = (x: Record<string, unknown>) => ({ type: "image", mimeType: "image/png", ...x });
  const [message] = reduce([
    e(1, [
      u([
        img({ blobUrl: "/api/projects/example/blobs/abc..." }),
        img({ blobUrl }),
        img({ data: "aGVsbG8=" }),
        img({ blobUrl: "https://example.com/x.png" }),
      ]),
    ]),
  ]);
  assert.ok(message?.kind === "user");
  assert.deepEqual(message.images, [
    { mimeType: "image/png", blobUrl, index: 1 },
    { mimeType: "image/png", data: "aGVsbG8=", index: 2 },
  ]);
});

test("codemode children group under their parent (live and settled)", () => {
  const child = { callId: "code/call-1", name: "grep", arguments: { pattern: "needle" } };
  const parent = e(1, [a([c("code", "codemode", { code: "…" })])]);
  const running = reduce(
    [parent],
    live({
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
    }),
  );
  assert.equal(running[0]?.kind, "worked");
  assert.equal(stepsOf(running[0]).length, 1);
  assert.equal(stepsOf(running[0])[0]?.children?.length, 1);
  assert.equal(stepsOf(running[0])[0]?.children?.[0]?.output, "partial");
  const settledWith = (details: unknown) =>
    reduce([parent, e(2, [r("code", "", { toolName: "codemode", details })])]);
  const calls = {
    calls: [
      { id: 1, name: "grep", args: '{"pattern":"needle"}', status: "error", error: "failed" },
    ],
  };
  const settled = settledWith(calls);
  assert.equal(stepsOf(settled[0])[0]?.children?.[0]?.status, "failed");
  assert.deepEqual(findMatches(settled, "needle"), [
    { key: "code/c1", groupKey: settled[0]?.key, occurrence: 0 },
  ]);
});

test("thinking streams standalone, settles as disclosure, and nests live", () => {
  assert.deepEqual(reduce([], live({ partialThinking: "Consider both options" })), [
    {
      kind: "assistant",
      key: "streaming",
      text: "",
      streaming: true,
      thinking: "Consider both options",
      thinkingActive: true,
    },
  ]);
  assert.equal(
    reduce([], live({ partialThinking: "Consider both options", partialText: "Answer" }))[0]?.kind,
    "assistant",
  );
  const [settled] = reduce([
    e(1, [
      a(
        [
          { type: "thinking", thinking: "Consider both options" },
          { type: "text", text: "Answer" },
        ],
        {
          durationMs: 1000,
          usage: { output: 30 },
        },
      ),
    ]),
  ]);
  assert.ok(
    settled?.kind === "assistant" &&
      settled.thinking === "Consider both options" &&
      settled.speed === 30,
  );
  const streaming = reduce(
    [e(1, [u0, a([c("a", "read")])])],
    live({
      partialThinking: "Deciding next step",
      activeTools: [{ callId: "a", name: "read", status: "running", output: "" }],
    }),
  );
  assert.equal(streaming.find((i) => i.kind === "worked")?.liveThinking, "Deciding next step");
  assert.equal(
    streaming.some((i) => i.key === "streaming"),
    false,
  );
});

test("mid-turn and streaming narration stay in flow between work groups", () => {
  const think = (thinking: string) => ({ type: "thinking", thinking });
  const items = reduce([
    e(1, [u0, a([think("Check the files"), c("a", "read")], { timestamp: 1100 })]),
    e(2, [
      r("a", "a", { timestamp: 1500 }),
      a([think("Now edit"), { type: "text", text: "I will edit it." }, c("b", "edit")], {
        timestamp: 1600,
      }),
    ]),
    e(3, [
      r("b", "ok", { timestamp: 2000 }),
      a([think("Summarize"), { type: "text", text: "Done." }], { timestamp: 2100 }),
    ]),
  ]);
  assert.deepEqual(
    items.map((i) => i.kind),
    ["user", "worked", "assistant", "worked", "assistant"],
  );
  const [, first, narration, second, final] = items;
  assert.ok(first?.kind === "worked" && second?.kind === "worked");
  assert.deepEqual(
    first.steps.map((s) => s.kind ?? "tool"),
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
  assert.equal(second.startedAt, 1600);
  assert.equal(second.durationMs, 400);
  assert.ok(final?.kind === "assistant" && final.thinking === "Summarize" && !final.interim);
});

test("out-of-order results pair by ID; missing calls kept; orphan results shown", () => {
  const items = reduce([
    e(1, [u0, a([c("a", "read"), c("b", "bash"), c("c", "list")])]),
    e(2, [
      r("b", "\u001b[32mready\u001b[0m\r\n", { details: { exitCode: 0 }, timestamp: 4500 }),
      r("a", "read result", { timestamp: 3000 }),
      { role: "tool", toolCallId: "orphan", toolName: "write", content: "orphan result" },
    ]),
    e(3, [reply]),
  ]);
  assert.deepEqual(
    items.map((i) => i.kind),
    ["user", "worked", "assistant"],
  );
  const group = items.find((i) => i.kind === "worked");
  assert.ok(group?.kind === "worked");
  assert.equal(group.durationMs, 3500);
  assert.deepEqual(
    stepsOf(group).map(({ key, output, status }) => [key, output, status]),
    [
      ["a", "read result", "done"],
      ["b", "ready", "done"],
      ["c", "", "unpaired"],
      ["orphan", "orphan result", "done"],
    ],
  );
  assert.deepEqual(stepsOf(group)[1]?.details, { exitCode: 0 });
  assert.equal(workedOpen(group), false);
});

test("live calls merge with durable calls and keep the disclosure key after settling", () => {
  const draft = reduce(
    [e(1, [u0])],
    live({
      partialText: "Working on it",
      partialToolCalls: [{ id: "a", name: "read", arguments: { path: "README.md" } }],
      activeTools: [{ callId: "a", name: "read", status: "running", output: "partial" }],
    }),
  );
  const liveGroup = draft.find((i) => i.kind === "worked");
  assert.ok(liveGroup?.kind === "worked");
  assert.equal(stepsOf(liveGroup)[0]?.status, "running");
  assert.deepEqual(stepsOf(liveGroup)[0]?.args, { path: "README.md" });
  assert.equal(liveGroup.live, true);
  assert.equal(workedOpen(liveGroup), true);
  assert.equal(workedOpen(liveGroup, false), false);
  const durable = e(2, [a([c("a", "read")])]);
  const settled = reduce([e(1, [u0]), durable, e(3, [reply])]).find((i) => i.kind === "worked");
  assert.ok(settled?.kind === "worked");
  assert.equal(settled.key, liveGroup.key);
  assert.equal(workedOpen(settled), false);
  assert.equal(workedOpen(settled, true), true);
  assert.equal(workedOpen(settled, false, true), true);
});

test("findMatches covers prose, names/arguments, diffs, and clean output", () => {
  const items = reduce([
    e(1, [u0, a([c("a", "read", { path: "release.md" }), c("b", "edit", { path: "notes.md" })])]),
    e(2, [
      r("a", "release checklist"),
      r("b", "updated", { details: { diff: "+ship it" } }),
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
  assert.deepEqual(findMatches(items, "  "), []);
  assert.deepEqual(diffStats("@@\n-old\n+new"), { added: 1, removed: 1 });
  assert.deepEqual(findMatches(items, "absent"), []);
});

test("timestamps format, same-sender turns group, quoted replies locate their target", () => {
  const t0 = new Date(2026, 11, 7, 9, 5).getTime();
  const items = reduce([
    e(1, [u("First message", { timestamp: t0 })]),
    e(2, [u("Follow-up right after", { timestamp: t0 + 60_000 })]),
    e(3, [u("Much later message", { timestamp: t0 + 600_000 })]),
    e(4, [a("Here is the rollout plan for the weekend deploy.", { timestamp: t0 + 605_000 })]),
    e(5, [
      u("> rollout plan for the weekend deploy\n\nLooks good, ship it.", {
        timestamp: t0 + 620_000,
      }),
    ]),
  ]);
  assert.equal(formatMessageTime(t0), "09:05");
  assert.equal(formatMessageTime(undefined), "");
  const [first, second, third, fourth, fifth] = items;
  assert.ok(fourth && fifth);
  assert.equal(isGroupedMessage(first, second), true);
  assert.equal(isGroupedMessage(second, third), false);
  assert.equal(isGroupedMessage(third, fourth), false);
  const targets = quotedTargets(items, (text) => /^> (.+)\n\n/.exec(text)?.[1]);
  assert.deepEqual(targets.get(fifth.key), { key: fourth.key });
});

test("live frames preserve settled prefix identities and share the prefix array", () => {
  const entries = [e(1, [u0]), e(2, [reply]), e(3, [u("Next question", { timestamp: 6000 })])];
  const settled = settledOf(entries);
  const f1 = splitLiveTranscript(settled, live({ partialText: "Drafting" }));
  const f2 = splitLiveTranscript(settled, live({ partialText: "Drafting reply…" }));
  assert.equal(f1.prefix, f2.prefix);
  assert.equal(f1.prefix.length, 3);
  for (const [i, item] of f1.prefix.entries()) assert.equal(item, settled.finalItems[i]);
  const latest = f2.tail.at(-1);
  assert.ok(latest?.kind === "assistant");
  assert.equal(latest.text, "Drafting reply…");
});

test("the Router opening displays the Ticket reference and only its actual instruction", () => {
  const [item] = reduce([
    e(
      1,
      [u('[Router]\n<ticket title="Design">\nInternal brief\n</ticket>\n\nCheck buttons.')],
      "eevee.router-message",
    ),
  ]);
  assert.ok(item?.kind === "notice");
  assert.equal(item.from, "router");
  assert.equal(item.text, "Check buttons.");
  assert.deepEqual(item.references, [{ kind: "ticket", label: "Design" }]);
});
