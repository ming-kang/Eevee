import assert from "node:assert/strict";
import test from "node:test";
import { copyButtonLabels, copyStateStyle } from "./copy.ts";

const labels = { label: "复制", copiedLabel: "已复制", errorLabel: "未能复制" };

test("icon-only copy button exposes feedback label and status text in place", () => {
  assert.deepEqual(copyButtonLabels("idle", { ...labels, iconOnly: true }), {
    ariaLabel: "复制",
    title: undefined,
    statusText: "",
  });
  assert.deepEqual(copyButtonLabels("copied", { ...labels, iconOnly: true }), {
    ariaLabel: "已复制",
    title: undefined,
    statusText: "已复制",
  });
  assert.deepEqual(copyButtonLabels("error", { ...labels, iconOnly: true }), {
    ariaLabel: "未能复制",
    title: undefined,
    statusText: "未能复制",
  });
});

test("text copy button keeps visible label in accessible name and announces feedback", () => {
  const idle = copyButtonLabels("idle", { ...labels, iconOnly: false });
  assert.equal(idle.ariaLabel, undefined);
  assert.equal(idle.statusText, "");

  const copied = copyButtonLabels("copied", { ...labels, iconOnly: false });
  assert.equal(copied.ariaLabel, "复制 · 已复制");
  assert.ok(copied.ariaLabel.includes(labels.label));
  assert.equal(copied.title, "已复制");
  assert.equal(copied.statusText, "已复制");

  const failed = copyButtonLabels("error", { ...labels, iconOnly: false });
  assert.equal(failed.ariaLabel, "复制 · 未能复制");
  assert.equal(failed.title, "未能复制");
  assert.equal(failed.statusText, "未能复制");
});

test("state color styles never override solid button foreground or idle buttons", () => {
  assert.deepEqual(copyStateStyle("copied"), { color: "var(--success)" });
  assert.deepEqual(copyStateStyle("error"), { color: "var(--danger)" });
  assert.equal(copyStateStyle("idle"), undefined);
  assert.equal(copyStateStyle("copied", true), undefined);
  assert.equal(copyStateStyle("error", true), undefined);
});
