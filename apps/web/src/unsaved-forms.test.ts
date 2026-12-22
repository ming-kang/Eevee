import assert from "node:assert/strict";
import { test } from "node:test";
import { createUnsavedForms } from "./unsaved-forms-core.ts";

test("leaving asks only while a form has unsaved changes, and happens once they are discarded", () => {
  const forms = createUnsavedForms();
  const left: string[] = [];
  forms.leave(() => left.push("clean"));
  assert.deepEqual(left, ["clean"]);

  forms.mark("proxy", true);
  forms.leave(() => left.push("models"));
  forms.leave(() => left.push("close"));
  assert.deepEqual(left, ["clean"]);
  forms.settle(false);
  assert.equal(forms.dirty(), true);
  assert.deepEqual(left, ["clean"]);

  forms.leave(() => left.push("usage"));
  forms.settle(true);
  assert.deepEqual(left, ["clean", "usage"]);
});

test("saving the last changed form withdraws the question", () => {
  const forms = createUnsavedForms();
  forms.mark("proxy", true);
  forms.mark("budget", true);
  forms.leave(() => assert.fail("must not leave"));
  forms.mark("proxy", false);
  assert.ok(forms.pending());
  forms.mark("budget", false);
  assert.equal(forms.pending(), undefined);
  assert.equal(forms.dirty(), false);
});
