import assert from "node:assert/strict";
import test from "node:test";
import type { ToastInput } from "../../ui/toast.tsx";
import {
  createSaveFeedback,
  type EditorEdit,
  runSaveAttempt,
  saveFeedbackKey,
} from "./save-feedback.ts";

const labels = { saveFailed: "未能保存设置", retry: "重试" };

function toastIo() {
  const toasts: ToastInput[] = [];
  const dismissed: string[] = [];
  return {
    toasts,
    dismissed,
    push(input: ToastInput) {
      const idx = input.key === undefined ? -1 : toasts.findIndex((t) => t.key === input.key);
      if (idx >= 0) toasts[idx] = input;
      else toasts.push(input);
    },
    dismiss(key: string) {
      dismissed.push(key);
      const idx = toasts.findIndex((t) => t.key === key);
      if (idx >= 0) toasts.splice(idx, 1);
    },
  };
}

function storeHarness<T>(initial?: EditorEdit<T>) {
  const map = new Map<string, EditorEdit<T>>();
  if (initial) map.set("field", initial);
  return {
    map,
    get: () => map.get("field"),
    publish: (edit?: EditorEdit<T>) => {
      if (edit) map.set("field", edit);
      else map.delete("field");
    },
  };
}

function depsFor(
  store: ReturnType<typeof storeHarness<string>>,
  feedback: ReturnType<typeof createSaveFeedback>,
  key = "settings-save:1:field",
  refresh = () => {},
) {
  return {
    get: store.get,
    publish: store.publish,
    feedback,
    feedbackKey: key,
    labels,
    savedTitle: "已保存",
    refresh,
  };
}

test("inline panel owns failure feedback and fallback toast is replaced and dismissed without callback registry", () => {
  const io = toastIo();
  const feedback = createSaveFeedback(io);
  const key = saveFeedbackKey(1, "proxy");
  let firstRuns = 0;
  feedback.failed(key, new Error("HTTP 503"), labels, () => firstRuns++);
  assert.equal(io.toasts.length, 1);
  assert.equal(io.toasts[0]?.durationMs, 0);
  io.toasts[0]?.action?.run();
  assert.equal(firstRuns, 1);

  const unmount = feedback.mountInline(key);
  assert.equal(io.toasts.length, 0, "mounting inline panel dismisses fallback toast");
  feedback.failed(key, new Error("still down"), labels, () => firstRuns++);
  assert.equal(io.toasts.length, 0, "inline panel suppresses duplicate global toast");
  unmount();
  unmount();
});

test("runSaveAttempt binds retry to exact failed pending identity; cross-project switch and edit never commit or clear another draft", async () => {
  const io = toastIo();
  const feedback = createSaveFeedback(io);
  const failedDraft: EditorEdit<string> = { base: "old", value: "draftA", busy: false };
  const storeA = storeHarness(failedDraft);
  let commitsA = 0;
  await runSaveAttempt(
    depsFor(storeA, feedback, "settings-save:1:field"),
    async () => {
      commitsA++;
      throw new Error("A save failed");
    },
    failedDraft,
  );
  assert.equal(commitsA, 1);
  const failedA = storeA.get();
  assert(failedA && failedA.error instanceof Error);
  assert.equal(io.toasts.length, 1);
  const oldToastAction = io.toasts[0]?.action?.run;
  assert(oldToastAction);

  const draftB: EditorEdit<string> = { base: "oldB", value: "draftB", busy: false };
  storeA.publish(draftB);
  await new Promise((r) => setTimeout(r, 10));
  oldToastAction();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(commitsA, 1, "stale A retry must not run A commit after draft changed");
  assert.equal(storeA.get(), draftB, "B draft untouched by old A retry");
  assert.equal(storeA.get()?.value, "draftB");

  storeA.publish(failedA);
  const storeB = storeHarness<unknown>({ base: 1, value: 2, busy: false });
  const bPending = storeB.get();
  await runSaveAttempt(
    depsFor(storeA, feedback, "settings-save:1:field"),
    async () => {
      throw new Error("A failed again");
    },
    failedA,
  );
  const failedA2 = storeA.get();
  assert(failedA2 && failedA2 !== failedA);
  assert.equal(storeB.get(), bPending, "separate B store never touched");
});

test("old retry action becomes invalid after discard, newer retry start, and retry success; stale saves rejected", async () => {
  const io = toastIo();
  const feedback = createSaveFeedback(io);
  const draft: EditorEdit<string> = { base: "a", value: "b", busy: false };
  const store = storeHarness(draft);

  const staleExpected = { ...draft };
  let calls = 0;
  await runSaveAttempt(
    depsFor(store, feedback),
    async () => {
      calls++;
    },
    staleExpected,
  );
  assert.equal(calls, 0, "non-identical stale edit is rejected like original pending guard");
  assert.equal(store.get(), draft, "stale save does not publish over current draft");
  assert.equal(store.get(), draft);

  await runSaveAttempt(
    depsFor(store, feedback),
    async () => {
      calls++;
      throw new Error("fail 1");
    },
    draft,
  );
  const firstToastRun = io.toasts[0]?.action?.run;
  assert(firstToastRun);
  firstToastRun();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls, 2, "first retry executes");
  const secondFailed = store.get();
  assert(secondFailed?.error);

  firstToastRun();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls, 2, "superseded first failure retry cannot run again");

  store.publish(undefined);
  const afterDiscardCalls = calls;
  io.toasts[0]?.action?.run();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(
    calls,
    afterDiscardCalls,
    "action retained from dismissed toast still no-ops after discard",
  );
  assert.equal(store.get(), undefined);

  store.publish(draft);
  let failNext = true;
  await runSaveAttempt(
    depsFor(store, feedback),
    async () => {
      if (failNext) {
        failNext = false;
        throw new Error("last failure");
      }
    },
    draft,
  );
  const lastFailed = store.get();
  assert(lastFailed);
  const lastRun = io.toasts[0]?.action?.run;
  assert(lastRun);
  lastRun();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(store.get(), undefined, "successful retry clears pending draft");
  assert(
    io.toasts.some((t) => t.tone === "success"),
    "success replaces keyed failure toast",
  );
  assert(!io.toasts.some((t) => t.tone === "error" && t.key === "settings-save:1:field"));

  store.publish(draft);
  const beforeRetainedRun = store.get();
  lastRun();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(
    store.get(),
    beforeRetainedRun,
    "succeeded retry action stays inert even if draft re-created",
  );
});

test("stale completion cannot clear or overwrite newer edit while busy guard preserved", async () => {
  const io = toastIo();
  const feedback = createSaveFeedback(io);
  const draft: EditorEdit<string> = { base: "a", value: "b", busy: false };
  const store = storeHarness(draft);
  let resolveCommit: (() => void) | undefined;
  const commit = () =>
    new Promise<void>((resolve) => {
      resolveCommit = resolve;
    });
  const first = runSaveAttempt(depsFor(store, feedback), commit, draft);
  assert.equal(store.get()?.busy, true, "save marks entry busy immediately");
  const concurrent = await runSaveAttempt(depsFor(store, feedback), async () => {}, store.get());
  assert.equal(concurrent, false, "busy entry cannot start concurrent save");

  const replacement: EditorEdit<string> = { base: "a", value: "changed", busy: false };
  store.publish(replacement);
  resolveCommit?.();
  assert.equal(await first, false);
  assert.equal(store.get(), replacement, "external replacement is never cleared by late success");
});
