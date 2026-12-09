import assert from "node:assert/strict";
import test from "node:test";
import { translate } from "./i18n-core.ts";
import { appendQuote, markdownQuote, splitLeadingQuote } from "./quote.ts";
import { classifyFailure, formatRunError, retryCountdown } from "./run-feedback.ts";
import { estimateTokens, settledTps, TpsTracker } from "./tps.ts";
import { rememberFold } from "./worked-folds.ts";

test("estimates CJK characters and ASCII at different token densities", () => {
  assert.equal(estimateTokens("日本中文한𠀀abcdefgh"), 8);
});

test("deducts the opening burst and waits for two new tokens over 250ms", () => {
  const tracker = new TpsTracker();
  assert.equal(tracker.observe(["opening burst"], 0), undefined);
  assert.equal(tracker.observe(["opening burst中文"], 249), undefined);
  assert.equal(tracker.observe(["opening burst中文文"], 300), 10);
  assert.equal(tracker.observe(["opening burst中文文"], 600), 10);
  const small = new TpsTracker();
  small.observe(["abcdef"], 100);
  assert.equal(small.observe(["abcdefgh"], 600), undefined);
});

test("reconciles committed tokens with request time and streamed share", () => {
  const stream = { tokens: 40, opening: 4, windowMs: 500 };
  assert.equal(settledTps(40, 1500, stream), 80);
  assert.equal(settledTps(80, 1500, stream), 80);
  assert.equal(settledTps(80, 1500, { ...stream, windowMs: 100 }), 53);
  assert.equal(settledTps(undefined, undefined, stream), 72);
  assert.equal(settledTps(80, 100), undefined);
});

test("classifies reason codes and provider error details", () => {
  assert.equal(classifyFailure("model_error", "HTTP 429"), "rateLimit");
  assert.equal(classifyFailure("model_error", "Invalid API key"), "auth");
  assert.equal(classifyFailure("model_error", "fetch failed: ETIMEDOUT"), "network");
  assert.equal(classifyFailure("model_error", "context_length_exceeded"), "context");
  assert.equal(classifyFailure("turn_limit"), "turnLimit");
  assert.equal(classifyFailure("interrupted"), "interrupted");
  assert.equal(classifyFailure("model_error"), "model");
});

test("formats retry countdown using the next attempt and rounded-up seconds", () => {
  const key = "Retrying (attempt {attempt}) in {seconds}s…";
  const params = retryCountdown(5500, 1, 1700);
  assert.equal(translate("en", key, params), "Retrying (attempt 2) in 4s…");
  assert.equal(translate("zh-CN", key, params), "4 秒后重试（第 2 次）…");
  assert.deepEqual(retryCountdown(1000, undefined, 1800), { attempt: 2, seconds: 0 });
});

test("extracts provider messages with and without an HTTP status", () => {
  const json = '{"error":{"message":"Provider unavailable.","type":"server_error"}}';
  assert.deepEqual(formatRunError(json), { message: "Provider unavailable.", raw: json });
  assert.deepEqual(formatRunError(`502 ${json}`), {
    message: "HTTP 502: Provider unavailable.",
    raw: `502 ${json}`,
  });
  assert.deepEqual(formatRunError("Connection lost."), { message: "Connection lost." });
});

test("formats multiline Markdown quotes and appends without touching the existing draft", () => {
  assert.equal(markdownQuote("first\r\n\r\nsecond"), "> first\n>\n> second");
  assert.equal(appendQuote("draft\n", "reply"), "draft\n\n> reply\n\n");
  assert.equal(appendQuote("", "reply"), "> reply\n\n");
  assert.equal(appendQuote("draft\n\n", " "), "draft\n\n");
  assert.deepEqual(splitLeadingQuote("> quoted line\n> second\n\nMy reply"), {
    quote: "quoted line\nsecond",
    body: "My reply",
  });
  assert.deepEqual(splitLeadingQuote("Plain message"), { body: "Plain message" });
  assert.deepEqual(splitLeadingQuote("> quote only"), { body: "> quote only" });
});

test("bounds remembered folds by recency, including closed choices", () => {
  const folds = new Map([
    ["a", true],
    ["b", true],
  ]);
  rememberFold(folds, "a", false, 2);
  rememberFold(folds, "c", true, 2);
  assert.deepEqual(
    [...folds],
    [
      ["a", false],
      ["c", true],
    ],
  );
});
