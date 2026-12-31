import assert from "node:assert/strict";
import test from "node:test";
import type { MessageAttachment } from "@eevee/protocol";
import { originalInput } from "../src/history/projection.ts";

test("original input retains stable workspace references without changing the user body", () => {
  const text = "请对照 @手写 和附件";
  const files: MessageAttachment[] = [
    { kind: "workspace", workspace: "ws-2", path: "docs/中文 #1.md" },
    { kind: "workspace", workspace: "ws-1", path: "docs/中文 #1.md" },
  ];
  for (const input of [
    { text, files },
    { text, attachments: files },
  ]) {
    const original = originalInput(input);
    assert.equal(original.text.slice(0, original.bodyEnd), text);
    assert.deepEqual(original.files, files);
    assert.deepEqual(original.text.split("\n").slice(1), [
      "[file: docs/中文 #1.md · eevee:file/docs/%E4%B8%AD%E6%96%87%20%231.md?workspace=ws-2]",
      "[file: docs/中文 #1.md · eevee:file/docs/%E4%B8%AD%E6%96%87%20%231.md?workspace=ws-1]",
    ]);
  }
});
