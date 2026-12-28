import assert from "node:assert/strict";
import { test } from "node:test";
import { contextMeterState } from "./context-meter.ts";
import { type Translate, translate } from "./i18n-core.ts";
import {
  classifyFailure,
  failureDetail,
  failureLabels,
  failureSummary,
  formatRunError,
  retryCountdown,
} from "./run-feedback.ts";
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
    { key: "t", thinking: "Sources next." },
    step("b", "read", { path: "README.md" }),
    step("c", "read", { path: "src/config.js" }),
    step("d", "read", { path: "README.md", offset: 40 }),
  ];
  assert.equal(summarizeWork(steps), "Ran 1 command, read 2 files");
  assert.equal(
    summarizeWork([
      step("a", "ticket", { action: "open", content: "# Merge env" }),
      step("b", "ticket", { action: "close", ticketId: "t-1" }),
      step("c", "worker", { action: "send", workerId: "w-2", message: "Go" }),
    ]),
    "Created 1 ticket, closed 1 ticket, messaged 1 Worker",
  );
  assert.equal(failedSteps([step("a", "bash", {}, "failed"), { key: "t", thinking: "Retry" }]), 1);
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
      detail: "src/deep · from line 10",
      mono: false,
    },
  );
  assert.deepEqual(stepHeading(step("a", "bash", { command: "git log" })), {
    label: "Ran",
    detail: "git log",
    mono: true,
  });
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
  assert.equal(classifyFailure("model_error", "429 quota exceeded per minute"), "rateLimit");
  assert.equal(classifyFailure("model_error", "HTTP 429: insufficient_quota"), "quota");
  assert.equal(classifyFailure("model_error", "HTTP 402: Insufficient balance"), "quota");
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

test("ChatGPT subscription limits are quota failures, even when the remedy mentions an API key", () => {
  const detail =
    "You've reached your ChatGPT Subscription Sharing usage limit. Please wait for your limit to reset or use an API key.";
  assert.equal(classifyFailure("model_error", detail), "quota");
  const [label, hint] = failureLabels(undefined, detail);
  assert.equal(translate("zh-CN", label), "ChatGPT 订阅共享额度已用尽");
  assert.equal(hint && translate("zh-CN", hint), "等额度恢复后重试，或改用 API 密钥。");
  assert.equal(failureDetail({ detail }), detail);
  for (const code of [
    "subscription_sharing_usage_limit_exceeded",
    "subscription_sharing_workplace_individual_usage_limit_exceeded",
    "usage_limit_reached",
  ]) {
    assert.equal(classifyFailure("provider_response", `429 {"error":{"code":"${code}"}}`), "quota");
  }
  assert.equal(classifyFailure("model_error", "You have hit your ChatGPT usage limit."), "quota");
  assert.equal(classifyFailure("model_error", "429 rate_limit_exceeded"), "rateLimit");
  assert.equal(classifyFailure("model_error", "401 invalid_api_key"), "auth");
  assert.equal(classifyFailure("model_error", "API key auth failed for provider openai"), "auth");
  assert.equal(classifyFailure("model_error", "No API key for provider: openai"), "auth");
  assert.equal(classifyFailure("model_error", "Unsupported model. Try using an API key."), "model");
});

test("failures read as plain language, keep provider detail, and leave written reasons alone", () => {
  const zh: Translate = (key, params) => translate("zh-CN", key, params);
  assert.equal(
    failureSummary({ reason: "provider_response", detail: "401 invalid api key" }, zh),
    "身份验证失败 · 401 invalid api key",
  );
  assert.equal(failureSummary({ reason: "restart_limit" }, zh), "运行已中断");
  for (const [reason, detail, text] of [
    ["empty_reply", "The Worker returned no report text.", "模型返回了空回复。"],
    [
      "truncated_reply",
      "The Worker response reached its output limit.",
      zh("Response truncated (reached output length limit)"),
    ],
  ] as const) {
    assert.equal(failureSummary({ reason, detail }, zh), text);
    assert.equal(failureDetail({ reason, detail }), undefined);
  }
  assert.equal(
    failureDetail({ reason: "provider_response", detail: "502 upstream" }),
    "502 upstream",
  );
  assert.equal(failureSummary({ reason: "Browser crashed" }, zh), "Browser crashed");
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

test("context meter warns only near the effective limit, independently of compaction", () => {
  const model = { provider: "deepseek", modelId: "deepseek-v4-pro" };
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
  assert.equal(contextMeterState({ ...model, used: 89, contextWindow: 100 }).warm, false);
  assert.equal(contextMeterState({ ...model, used: 90, contextWindow: 100 }).warm, true);
});
