import assert from "node:assert/strict";
import { test } from "node:test";
import { ticketReportHeading } from "@eevee/protocol";
import { contextMeterState } from "./context-meter.ts";
import { translate } from "./i18n-core.ts";
import { inboxNoticeOf, parseInboxNotice } from "./inbox-notice.ts";
import { classifyFailure, formatRunError, retryCountdown } from "./run-feedback.ts";
import { ticketReports } from "./ticket-report.ts";
import { estimateTokens, settledTps, TpsTracker } from "./tps.ts";
import type { ToolStep, TranscriptItem, WorkedStep } from "./transcript.ts";
import { turnPreviews } from "./turn-rail-core.ts";
import { failedSteps, stepHeading, summarizeWork } from "./work-summary.ts";

const step = (
  key: string,
  name: string,
  args: Record<string, unknown> = {},
  status: ToolStep["status"] = "done",
): ToolStep => ({
  key,
  name,
  args,
  status,
  output: "",
});

test("summarizeWork groups by activity counting distinct files, and distinguishes ticket actions", () => {
  const steps: WorkedStep[] = [
    step("a", "bash", { command: "ls" }),
    { kind: "thought", key: "t", text: "Sources next." },
    step("b", "read", { path: "README.md" }),
    step("c", "read", { path: "src/config.js" }),
    step("d", "read", { path: "README.md", offset: 40 }),
  ];
  assert.equal(summarizeWork(steps), "Ran 1 command, read 2 files");
  assert.equal(
    summarizeWork([
      step("a", "ticket", { action: "update", title: "Merge env" }),
      step("b", "ticket", { action: "update", ticketId: "tk-1", status: "done" }),
      step("c", "ticket", { action: "send", ticketId: "tk-2", message: "Go" }),
    ]),
    "Created 1 ticket, updated 1 ticket, messaged 1 ticket",
  );
  assert.equal(
    summarizeWork([
      step("t1", "today", { action: "read" }),
      step("t2", "note", { action: "search", query: "plan" }),
      step("t3", "today", { action: "edit", text: "Plan" }),
    ]),
    "Checked Today, updated Today",
  );
  assert.equal(
    failedSteps([step("a", "bash", {}, "failed"), { kind: "thought", key: "t", text: "Retry" }]),
    1,
  );
});

test("stepHeading keeps the operand in the verb and adds only what it leaves out", () => {
  assert.deepEqual(stepHeading(step("a", "read", { path: "README.md" })), {
    label: "Read README.md",
    detail: "",
    mono: false,
  });
  assert.deepEqual(
    stepHeading(step("a", "read", { path: "src/deep/config.js", offset: 10, limit: 5 })),
    {
      label: "Read config.js",
      detail: "src/deep · lines 10–14",
      mono: false,
    },
  );
  assert.deepEqual(stepHeading(step("a", "bash", { command: "git log" })), {
    label: "Ran",
    detail: "git log",
    mono: true,
  });
});

test("ticket reports use structured identity, titles and paths rather than parsing model text", () => {
  const report = {
    type: "ticket_report",
    ticketId: "tk-12345678",
    status: "review",
    title: "Merge: env",
    conversationId: 4,
    run: 2,
    editedPaths: ["src/env, dev.js", "src/env.js"],
  };
  const content =
    "Ticket tk-12345678 [review] Merge: env (Worker 4, run 2):\n\nDone.\n\n---\n\nStill part.\n\nEdited (edit/write): src/env, dev.js (+1 more)";
  assert.deepEqual(ticketReports(report, content), [
    {
      ticketId: report.ticketId,
      run: 2,
      status: "review",
      title: "Merge: env",
      body: "Done.\n\n---\n\nStill part.",
      edited: report.editedPaths,
    },
  ]);
  assert.equal(
    ticketReports(
      { ...report, status: "failed" },
      "Ticket tk-12345678 [failed] Merge: env (Worker 4, run 2): model_error (rate limited)",
    )[0]?.body,
    "model_error (rate limited)",
  );
  const stopped = ticketReports(
    { ...report, status: "stopped" },
    "Ticket tk-12345678 [stopped] Merge: env (Worker 4, run 2): stopped by the user from the board.",
  )[0];
  assert.equal(stopped?.body, "");
  assert.deepEqual(stopped?.edited, report.editedPaths);
  const old = { ...report, status: "review" as const, specVersion: 1, currentSpecVersion: 2 };
  const delivered = ticketReports(old, `${ticketReportHeading(old)}\n\nDone.`)[0];
  assert.equal(delivered?.body, "Done.");
  assert.equal(delivered?.specVersion, 1);
  assert.equal(delivered?.currentSpecVersion, 2);
  assert.deepEqual(ticketReports(undefined, content), []);
});

test("parseInboxNotice reads answers/responses/dismissals; inboxNoticeOf builds from structured data", () => {
  assert.deepEqual(
    parseInboxNotice("User answered inbox item inb-1 (t3):\n1. Which layout?\n   Answer: Sections"),
    {
      status: "answered",
      kind: "question",
      pairs: [{ question: "Which layout?", answer: "Sections" }],
    },
  );
  assert.deepEqual(parseInboxNotice("User dismissed failure inbox item inb-3 (t1)."), {
    status: "dismissed",
    kind: "failure",
  });
  assert.equal(parseInboxNotice("Ticket t1 [done]: finished"), undefined);
  assert.deepEqual(
    inboxNoticeOf({ type: "inbox_answered", kind: "question", questions: ["Q?"], answers: ["A"] }),
    { status: "answered", kind: "question", pairs: [{ question: "Q?", answer: "A" }] },
  );
  assert.equal(inboxNoticeOf({ type: "ticket_report", kind: "question" }), undefined);
});

test("tps estimates density, deducts the opening burst, and reconciles settled tokens", () => {
  assert.equal(estimateTokens("日本中文한𠀀abcdefgh"), 8);
  const tracker = new TpsTracker();
  assert.equal(tracker.observe(["opening burst"], 0), undefined);
  assert.equal(tracker.observe(["opening burst中文文"], 300), 10);
  const stream = { tokens: 40, opening: 4, windowMs: 500 };
  assert.equal(settledTps(undefined, undefined, stream), 72);
});

test("run feedback classifies failures, formats countdowns, and extracts provider messages", () => {
  assert.equal(classifyFailure("model_error", "HTTP 429"), "rateLimit");
  assert.equal(classifyFailure("model_error", "Invalid API key"), "auth");
  assert.equal(classifyFailure("turn_limit"), "turnLimit");
  const key = "Retrying (attempt {attempt}) in {seconds}s…";
  const params = retryCountdown(5500, 1, 1700);
  assert.equal(translate("en", key, params), "Retrying (attempt 2) in 4s…");
  assert.equal(translate("zh-CN", key, params), "4 秒后重试（第 2 次）…");
  const json = '{"error":{"message":"Provider unavailable."}}';
  assert.deepEqual(formatRunError(`502 ${json}`), {
    message: "HTTP 502: Provider unavailable.",
    raw: `502 ${json}`,
  });
});

test("turn previews pair questions with first final replies; rail helpers pick/center the active turn", () => {
  const items: TranscriptItem[] = [
    { kind: "user", key: "u1", text: "Look at the **repo**" },
    { kind: "worked", key: "w1", steps: [], live: false, autoOpen: false },
    { kind: "assistant", key: "a0", text: "Checking next.", interim: true },
    { kind: "assistant", key: "a1", text: "## Plan\n\nMerge env first." },
    { kind: "assistant", key: "a2", text: "Anything else?" },
    { kind: "user", key: "u2", text: "   " },
    { kind: "user", key: "u3", text: "Make tickets" },
  ];
  assert.deepEqual(turnPreviews(items), [
    { key: "u1", question: "Look at the repo", answer: "Plan: Merge env first." },
    { key: "u3", question: "Make tickets", answer: "" },
  ]);
});

test("context meter uses effective budget, model override with clamping, and compaction warming", () => {
  const model = { provider: "deepseek", modelId: "deepseek-v4-pro", compacting: false };
  assert.deepEqual(
    contextMeterState({
      ...model,
      used: 144_000,
      contextWindow: 1_000_000,
      compactionPolicy: { reserveTokens: 600_000 },
    }),
    { limit: 400_000, percent: 36, warm: false },
  );
  assert.deepEqual(
    contextMeterState({
      ...model,
      used: 720_000,
      contextWindow: 1_000_000,
      compactionPolicy: {
        reserveTokens: 600_000,
        modelOverrides: { "deepseek/deepseek-v4-pro": { reserveTokens: 300_000 } },
      },
    }),
    { limit: 700_000, percent: 100, warm: true },
  );
  const disabled = {
    ...model,
    used: 370_000,
    contextWindow: 1_000_000,
    compactionPolicy: { enabled: false, reserveTokens: 600_000 },
  };
  assert.equal(contextMeterState(disabled).warm, false);
  assert.equal(contextMeterState({ ...disabled, compacting: true }).warm, true);
});
