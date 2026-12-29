import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  CompactConversationRequest,
  CompactConversationResponse,
  ProjectId,
} from "@eevee/protocol";
import { EeveeApiError, EeveeConnectionError } from "@eevee/protocol/client";
import {
  canSubmitCompact,
  compactBlockedTitleKey,
  compactRetryAllowed,
  createCompactAttempts,
} from "./compact-attempts.ts";
import { leaveDraft, routerDraftKey } from "./drafts.ts";
import { projectA, projectB } from "./test-projects.ts";
import { getDraftStore } from "./use-draft.ts";

type Send = (
  projectId: ProjectId,
  request: CompactConversationRequest,
) => Promise<CompactConversationResponse>;

function harness(send: Send) {
  const notes: string[] = [];
  const attempts = createCompactAttempts(send, (key) => notes.push(key));
  return { attempts, notes };
}

const ok = { ok: true, compacted: true } as const;

test("/compact failed HTTP result keeps a persistent failure with original request and never touches draft", async () => {
  const { attempts, notes } = harness(async () => ({
    ok: true,
    compacted: false,
    reason: "failed",
  }));
  const store = getDraftStore(routerDraftKey(projectA));
  store.discard();
  store.change((d) => ({ ...d, text: "/compact focus on database migrations" }));
  const submitted = store.snapshot().draft;
  store.swap(leaveDraft);
  await attempts.run(projectA, { instructions: "focus on database migrations" }, submitted.text);

  const state = attempts.get(projectA);
  assert.equal(state.pending, false);
  assert.equal(state.failure?.kind, "failed");
  assert.deepEqual(state.failure?.request, { instructions: "focus on database migrations" });
  assert.equal(state.failure?.text, "/compact focus on database migrations");
  assert.equal(store.snapshot().draft.text, "");
  assert.equal(store.snapshot().busy, false);
  assert.deepEqual(notes, []);

  attempts.dismiss(projectA);
  assert.equal(attempts.get(projectA).failure, undefined);
  store.discard();
});

test("typing and sending new drafts never swallow compact failure; close dismisses it explicitly", async () => {
  const gate = Promise.withResolvers<CompactConversationResponse>();
  const { attempts } = harness(() => gate.promise);
  const store = getDraftStore(routerDraftKey(projectA));
  store.discard();
  store.change((d) => ({ ...d, text: "/compact keep token budget" }));
  const text = store.snapshot().draft.text;
  store.swap(leaveDraft);
  const running = attempts.run(projectA, { instructions: "keep token budget" }, text);
  assert.equal(attempts.get(projectA).pending, true);

  store.change((d) => ({ ...d, text: "Next unrelated question" }));
  gate.resolve({ ok: true, compacted: false, reason: "failed" });
  await running;
  const failedState = attempts.get(projectA);
  assert.equal(failedState.failure?.kind, "failed");
  assert.equal(store.snapshot().draft.text, "Next unrelated question");

  store.change((d) => ({ ...d, text: "Next unrelated question?" }));
  assert.equal(attempts.get(projectA).failure, failedState.failure);

  store.change((d) => ({ ...d, text: "/compact partial edit" }));
  attempts.dismiss(projectA);
  assert.equal(attempts.get(projectA).failure, undefined);
  assert.equal(store.snapshot().draft.text, "/compact partial edit");
  store.discard();
});

test("stopped and too_short outcomes toast without failure or command restoration; success clears prior failure", async () => {
  const results: CompactConversationResponse[] = [
    { ok: true, compacted: false, reason: "too_short" },
    { ok: true, compacted: false, reason: "stopped" },
    { ok: true, compacted: false, reason: "failed" },
    ok,
  ];
  const { attempts, notes } = harness(async () => results.shift() ?? ok);
  await attempts.run(projectB, {}, "/compact");
  await attempts.run(projectB, {}, "/compact");
  assert.equal(attempts.get(projectB).failure, undefined);
  assert.deepEqual(notes, [
    "There is too little conversation to compact.",
    "Compaction was stopped.",
  ]);

  await attempts.run(projectB, {}, "/compact");
  assert.equal(attempts.get(projectB).failure?.kind, "failed");
  assert.equal(await attempts.run(projectB, {}, "/compact new"), undefined);
  assert.equal(attempts.get(projectB).failure?.text, "/compact");
  attempts.dismiss(projectB);
  await attempts.run(projectB, {}, "/compact");
  assert.equal(attempts.get(projectB).failure, undefined);
  assert.equal(notes.at(-1), "Context compacted");
});

test("unconfirmed disconnect keeps original request, blocks retry while summary active, and never auto-resends", async () => {
  let calls = 0;
  const { attempts } = harness(async () => {
    calls++;
    throw new EeveeConnectionError();
  });
  await attempts.run(
    projectB,
    { instructions: "retain incident timeline" },
    "/compact retain incident timeline",
  );
  const state = attempts.get(projectB);
  assert.equal(state.failure?.kind, "unconfirmed");
  assert.ok(state.failure?.problem);
  assert.equal(compactRetryAllowed(state, true), false);
  assert.equal(compactRetryAllowed(state, false), true);
  assert.equal(calls, 1);

  attempts.dismiss(projectB);
  assert.equal(compactRetryAllowed(attempts.get(projectB), false), false);
});

test("explicit HTTP API errors are failed, only lost connection responses are unconfirmed", async () => {
  const errors: unknown[] = [
    new EeveeApiError(500, { code: "internal_error", message: "boom" }),
    new EeveeConnectionError(),
  ];
  const { attempts } = harness(async () => {
    throw errors.shift();
  });
  await attempts.run(projectA, {}, "/compact");
  assert.equal(attempts.get(projectA).failure?.kind, "failed");
  attempts.dismiss(projectA);
  await attempts.run(projectA, {}, "/compact");
  assert.equal(attempts.get(projectA).failure?.kind, "unconfirmed");
});

test("palette/new run cannot overwrite an unhandled failure or bypass Retry; Retry sends only store original request", async () => {
  const outcomes: Array<CompactConversationResponse | Error> = [
    { ok: true, compacted: false, reason: "failed" },
    new EeveeConnectionError(),
    { ok: true, compacted: true },
  ];
  const calls: Array<{ projectId: ProjectId; request: CompactConversationRequest }> = [];
  const { attempts } = harness(async (projectId, request) => {
    calls.push({ projectId, request });
    const next = outcomes.shift();
    if (next instanceof Error) throw next;
    return next ?? { ok: true, compacted: true };
  });
  const original = { instructions: "focus migrations" };
  await attempts.run(projectA, original, "/compact focus migrations");
  const failed = attempts.get(projectA).failure;

  assert.equal(attempts.run(projectA, {}, "/compact"), undefined);
  assert.equal(attempts.run(projectA, { instructions: "other" }, "/compact other"), undefined);
  assert.equal(calls.length, 1);
  assert.equal(attempts.get(projectA).failure, failed);

  // Simulate retry network drop -> unconfirmed failure replaces only via retry
  assert.ok(attempts.retry(projectA, false));
  assert.equal(attempts.retry(projectA, false), undefined); // pending dedupe inside retry too
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1]?.request, original);
  assert.equal(attempts.get(projectA).failure?.kind, "unconfirmed");

  // Unconfirmed failure blocks palette/new run; active compaction blocks retry
  assert.equal(attempts.run(projectA, {}, "/compact"), undefined);
  assert.equal(attempts.retry(projectA, true), undefined);
  assert.equal(calls.length, 2);
  assert.equal(attempts.get(projectA).failure?.text, "/compact focus migrations");

  // Only retry after compaction inactive (or explicit close + new run)
  const retried = attempts.retry(projectA, false);
  assert.ok(retried);
  await retried;
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2]?.request, original);
  assert.equal(attempts.get(projectA).failure, undefined);

  // Explicit close clears failure and allows next fresh command
  await attempts.run(projectA, {}, "/compact");
  attempts.dismiss(projectA);
  assert.equal(attempts.run(projectA, {}, "/compact fresh") !== undefined, true);
});

test("in-flight /compact is deduplicated per project across composer and palette callers", async () => {
  const gate = Promise.withResolvers<CompactConversationResponse>();
  let calls = 0;
  const { attempts } = harness(() => {
    calls++;
    return gate.promise;
  });
  const first = attempts.run(projectA, {}, "/compact");
  assert.equal(attempts.get(projectA).pending, true);
  const duplicate = attempts.run(projectA, {}, "/compact");
  assert.equal(duplicate, undefined);
  assert.equal(calls, 1);
  const otherRunning = attempts.run(projectB, {}, "/compact");
  assert.equal(calls, 2);
  gate.resolve(ok);
  await otherRunning;
  await first;
  assert.equal(attempts.get(projectA).pending, false);
  assert.equal(attempts.get(projectA).failure, undefined);
});

test("canSubmitCompact blocks pending or unhandled failure and never lies about Compacting title when idle", () => {
  assert.equal(canSubmitCompact({ pending: false }), true);
  assert.equal(canSubmitCompact({ pending: true }), false);
  const failedState = {
    pending: false,
    failure: { kind: "failed" as const, request: {}, text: "/compact" },
  };
  const unconfirmedState = {
    pending: false,
    failure: { kind: "unconfirmed" as const, request: {}, text: "/compact" },
  };
  assert.equal(canSubmitCompact(failedState), false);
  assert.equal(canSubmitCompact(unconfirmedState), false);
  assert.equal(
    compactBlockedTitleKey(failedState, false),
    "Couldn’t compact the context. Try again.",
  );
  assert.equal(compactBlockedTitleKey(unconfirmedState, false), "Compaction not confirmed.");
  assert.equal(compactBlockedTitleKey(unconfirmedState, true), "Compacting");
  assert.equal(compactBlockedTitleKey({ pending: true }, false), "Compacting");
});

test("draft store leaves queue editing intact when a compact command is released", () => {
  const store = getDraftStore(routerDraftKey(projectB));
  store.discard();
  store.change((d) => ({ ...d, text: "editing queued" }));
  const original = store.snapshot().draft;
  store.swap((d) => ({ ...d, paused: original, text: "/compact" }));
  store.swap(leaveDraft);
  assert.deepEqual(store.snapshot().draft, original);
  store.discard();
});
