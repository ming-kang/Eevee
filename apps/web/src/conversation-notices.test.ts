import assert from "node:assert/strict";
import { test } from "node:test";
import { parseNoticeData } from "@eevee/protocol";
import { contextMeterState } from "./context-meter.ts";
import { translate } from "./i18n-core.ts";
import { classifyFailure, formatRunError, retryCountdown } from "./run-feedback.ts";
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
      step("a", "ticket", { action: "create", title: "Merge env" }),
      step("b", "ticket", {
        action: "accept",
        ticketId: "t-1",
        reportWorkers: ["w-1"],
        expectedRevision: 4,
      }),
      step("c", "worker", { action: "send", workerId: "w-2", message: "Go" }),
    ]),
    "Created 1 ticket, accepted 1 ticket, messaged 1 Worker",
  );
  assert.equal(
    summarizeWork([
      step("t1", "notes", { action: "list" }),
      step("t2", "notes", { action: "search", query: "plan" }),
      step("t3", "notes", { action: "edit", id: "n-1", text: "Plan" }),
    ]),
    "Checked notes, updated notes",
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

test("structured notices keep the report, version and file list separate from presentation", () => {
  const report = {
    ticketId: "t-12345678",
    status: "review",
    title: "Merge: env",
    workerId: "w-4",
    dispatchNo: 2,
    editedPaths: ["src/env, dev.js", "src/env.js"],
    body: "Done.\n\n---\n\nStill part.",
    specVersion: 1,
    currentSpecVersion: 2,
  };
  const data = {
    type: "ticket_reports",
    reports: [
      report,
      { ...report, dispatchNo: 3, status: "failed", body: "rate limited" },
      { ...report, dispatchNo: 4, status: "stopped", body: "" },
    ],
  };
  const parsed = parseNoticeData(data);
  assert.deepEqual(parsed, data);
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
    { kind: "user", key: "u4", text: "", annotations: [{ excerpt: "图 6", feedback: "复核" }] },
  ];
  assert.deepEqual(turnPreviews(items), [
    { key: "u1", question: "Look at the repo", answer: "Plan: Merge env first." },
    { key: "u3", question: "Make tickets", answer: "" },
    { key: "u4", question: "复核", answer: "" },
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
  assert.equal(
    contextMeterState({
      ...disabled,
      compactionPolicy: {
        reserveTokens: 600_000,
        modelOverrides: { "deepseek/deepseek-v4-pro": { enabled: false } },
      },
    }).warm,
    false,
  );
  assert.equal(contextMeterState({ ...disabled, compacting: true }).warm, true);
});
