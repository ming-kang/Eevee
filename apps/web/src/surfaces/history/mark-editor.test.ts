import assert from "node:assert/strict";
import test from "node:test";
import type { TreeRow } from "@eevee/protocol";
import { editorShortcut, linkCandidates, linkPreview, referenceId } from "./mark-editor.ts";

test("link search treats only complete message references as exact lookups", () => {
  assert.equal(referenceId("m-45"), 45);
  assert.equal(referenceId(" eevee:m-45 "), 45);
  for (const query of ["", "45", "see m-45", "m-0", "m-45.1", "eevee:m-9007199254740992"]) {
    assert.equal(referenceId(query), undefined);
  }
});

test("link choices exclude the current message and non-message rows even for ID lookup", () => {
  const row = (entryId: number, source: TreeRow["source"]): TreeRow => ({
    entryId,
    source,
    at: 1,
    preview: "",
    marks: [],
  });
  const user = row(2, "user");
  const router = row(3, "assistant");
  const rows = [row(1, "user"), router, row(4, "tool"), user, row(5, "task")];
  assert.deepEqual(linkCandidates(rows, 1), [router, user]);
  assert.deepEqual(linkCandidates(rows, 1, 2), [user]);
  assert.deepEqual(linkCandidates(rows, 1, 1), []);
  assert.deepEqual(linkCandidates(rows, 1, 4), []);
});

test("link preview shows matching note text or the file name for an image-only message", () => {
  const row: TreeRow = {
    entryId: 3,
    source: "user",
    at: 1,
    preview: "",
    marks: [],
    files: [{ kind: "local", name: "表格.png", path: "docs/表格.png", modifiedAt: 1, size: 1 }],
  };
  assert.equal(linkPreview(row, []), "表格.png");
  row.preview = "请看附件";
  row.marks.push({ author: "user", text: "验收排版", references: [] });
  assert.equal(linkPreview(row, []), "请看附件");
  assert.equal(linkPreview(row, ["排版"]), "验收排版");
});

test("Escape closes the chooser before parking, and only modified Enter saves", () => {
  const key = { key: "Enter", keyCode: 13, ctrlKey: false, metaKey: false, isComposing: false };
  const esc = { ...key, key: "Escape", keyCode: 27 };
  assert.equal(editorShortcut(esc, false, true), "close");
  assert.equal(editorShortcut(esc, false, false), "park");
  assert.equal(editorShortcut(key, false, false), undefined);
  assert.equal(editorShortcut({ ...key, ctrlKey: true }, false, false), "save");
  assert.equal(editorShortcut({ ...key, metaKey: true }, false, true), "save");
  for (const event of [esc, { ...key, ctrlKey: true }]) {
    assert.equal(editorShortcut(event, true, false), undefined);
    assert.equal(editorShortcut({ ...event, isComposing: true }, false, false), undefined);
    assert.equal(editorShortcut({ ...event, keyCode: 229 }, false, true), undefined);
  }
});
