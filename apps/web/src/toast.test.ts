import assert from "node:assert/strict";
import { test } from "node:test";
import { currentToasts, holdToasts, runToastAction, showToast, toastDuration } from "./toast.ts";

test("toasts last three seconds or five with an action; holding pauses dismissal", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const action = { label: "Undo", run: () => assert.fail("timeout must not run actions") } as const;
  assert.equal(toastDuration(), 3000);
  assert.equal(toastDuration(action), 5000);
  showToast("Copied");
  showToast("Removed", undefined, { action });
  holdToasts(true);
  t.mock.timers.tick(8000);
  assert.equal(currentToasts().length, 2);
  holdToasts(false);
  t.mock.timers.tick(2999);
  assert.equal(currentToasts().length, 2);
  t.mock.timers.tick(1);
  assert.deepEqual(
    currentToasts().map((item) => item.key),
    ["Removed"],
  );
  t.mock.timers.tick(2000);
  assert.equal(currentToasts().length, 0);
});

test("a toast action dismisses the toast before running and cannot run twice", () => {
  let runs = 0;
  showToast("Removed", undefined, {
    action: {
      label: "Undo",
      run() {
        assert.equal(currentToasts().length, 0);
        runs++;
      },
    },
  });
  const [toast] = currentToasts();
  assert.ok(toast);
  runToastAction(toast.id);
  runToastAction(toast.id);
  assert.equal(runs, 1);
});
