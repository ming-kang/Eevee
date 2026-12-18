import assert from "node:assert/strict";
import test from "node:test";
import { type EditTodayRequest, NodeId, type TodayNode, type TodayPage } from "@eevee/protocol";
import { createTodayEditor, createTodayNotebook } from "./today-editor.ts";
import { todayRows } from "./today-tree.ts";

const first = { id: NodeId.from(1), text: "Plan" };
const second = { id: NodeId.from(2), text: "Write" };
function page(revision: number, ...nodes: TodayNode[]): TodayPage {
  return { date: "2026-12-14", revision, nodes, updatedAt: 0 };
}

test("blank rows stay local; rapid Enter then Tab can nest a note before its parent finishes saving", async () => {
  const writes: EditTodayRequest[] = [];
  const pending = Promise.withResolvers<TodayPage>();
  const editor = createTodayEditor(page(0), {
    read: async () => page(0),
    write: async (change) => {
      writes.push(change);
      return writes.length === 1
        ? pending.promise
        : page(2, first, { ...second, parentId: first.id });
    },
  });
  const parent = editor.getSnapshot().nextId;
  editor.change(parent, { text: "Plan" });
  const saving = editor.flush();
  await Promise.resolve();
  const child = editor.getSnapshot().nextId;
  editor.change(child, { text: "", after: parent });
  editor.change(child, { parentId: parent, after: null });
  editor.change(child, { text: "Write" });
  void editor.flush();
  editor.receive(page(1, first));
  assert.deepEqual(
    todayRows(editor.getSnapshot().nodes).map(({ node, depth }) => [node.text, depth]),
    [
      ["Plan", 0],
      ["Write", 1],
    ],
  );
  pending.resolve(page(1, first));
  await saving;
  assert.deepEqual(writes, [
    { text: "Plan", singleNode: true, expectedRevision: 0 },
    { text: "Write", parentId: first.id, after: null, singleNode: true, expectedRevision: 1 },
  ]);
  assert.equal(editor.idOf(child), second.id);
  assert.equal(editor.getSnapshot().nodes[1]?.parentId, parent);
  const blank = editor.getSnapshot().nextId;
  editor.change(blank, { text: "", after: child, parentId: parent });
  await editor.finish(blank);
  assert.equal(writes.length, 2);
  assert.equal(editor.getSnapshot().nodes.length, 2);
});

test("edits made during initial save retain their caret key and update the assigned node", async () => {
  const writes: EditTodayRequest[] = [];
  const pending = Promise.withResolvers<TodayPage>();
  const editor = createTodayEditor(page(0), {
    read: async () => page(0),
    write: async (patch) => {
      writes.push(patch);
      return writes.length === 1 ? pending.promise : page(2, { ...first, text: "Plan\nrelease" });
    },
  });
  const key = editor.getSnapshot().nextId;
  editor.change(key, { text: first.text });
  const saving = editor.flush();
  await Promise.resolve();
  editor.change(key, { text: "Plan\nrelease" });
  pending.resolve(page(1, first));
  await saving;
  assert.equal(editor.getSnapshot().nodes[0]?.text, "Plan\nrelease");
  assert.equal(editor.hasConflict(key), false);
  await editor.finish(key);
  assert.deepEqual(writes[1], { nodeId: first.id, text: "Plan\nrelease", expectedRevision: 1 });
  assert.equal(editor.getSnapshot().nodes[0]?.id, key);
});

test("a conflicting Router edit is never overwritten on blur, and keeping mine uses the new revision", async () => {
  const remote = page(2, { ...first, text: "Router" });
  const writes: EditTodayRequest[] = [];
  const editor = createTodayEditor(page(1, first), {
    read: async () => remote,
    write: async (change) => {
      writes.push(change);
      if (writes.length === 1) throw Object.assign(new Error("Conflict"), { status: 409 });
      return page(3, { ...first, text: "Mine" });
    },
  });
  editor.change(first.id, { text: "Mine" });
  await editor.flush();
  assert.equal(editor.hasConflict(first.id), true);
  assert.equal(editor.getSnapshot().nodes[0]?.text, "Mine");
  await editor.finish(first.id);
  assert.equal(writes.length, 1);
  await editor.keep(first.id);
  assert.equal(writes[1]?.expectedRevision, 2);
  assert.equal(editor.hasConflict(first.id), false);
  editor.change(first.id, { text: "Another edit" });
  editor.receive(page(4, first));
  editor.discard(first.id);
  assert.equal(editor.getSnapshot().nodes[0]?.text, first.text);
});

test("leaving an emptied line does not cancel an explicit backspace deletion", async () => {
  const writes: EditTodayRequest[] = [];
  const editor = createTodayEditor(page(1, first), {
    read: async () => page(1, first),
    write: async (patch) => {
      writes.push(patch);
      return page(2);
    },
  });
  editor.change(first.id, { text: "" });
  editor.change(first.id, { remove: true });
  await editor.finish(first.id);
  assert.equal(writes[0]?.remove, true);
  assert.deepEqual(editor.getSnapshot().nodes, []);
});

test("changing dates retains only unsaved pages, including unresolved conflicts", async () => {
  let offline = true;
  const notebook = createTodayNotebook(() => ({
    read: async () => page(0),
    write: async () => {
      if (offline) throw new Error("Offline");
      return page(1, first);
    },
  }));
  const date = page(0).date;
  const editor = notebook.open(date);
  editor.receive(page(0));
  editor.change(editor.getSnapshot().nextId, { text: first.text });
  await editor.flush();
  assert.equal(notebook.unsaved(), true);
  assert.notEqual(notebook.open("2026-12-10"), editor);
  assert.equal(notebook.open(date), editor);
  offline = false;
  await editor.flush();
  assert.equal(notebook.unsaved(), false);
  assert.notEqual(notebook.open(date), editor);
  const [saved] = editor.getSnapshot().nodes;
  assert.ok(saved);
  editor.change(saved.id, { text: "Mine" });
  editor.receive(page(2, { ...first, text: "Theirs" }));
  assert.equal(notebook.open(date).getSnapshot().nodes[0]?.text, "Mine");
});

test("losing a parent remotely does not hide the child being written or send a stale parent ID", async () => {
  const writes: EditTodayRequest[] = [];
  const editor = createTodayEditor(page(1, first), {
    read: async () => page(2),
    write: async (request) => {
      writes.push(request);
      return page(3, second);
    },
  });
  const key = editor.getSnapshot().nextId;
  editor.change(key, { text: second.text, parentId: first.id, after: null });
  editor.receive(page(2));
  assert.equal(todayRows(editor.getSnapshot().nodes)[0]?.node.text, second.text);
  await editor.flush();
  assert.equal(writes.length, 0);
  await editor.keep(key);
  assert.deepEqual(writes, [{ text: second.text, singleNode: true, expectedRevision: 2 }]);
});

test("failed saves keep drafts available for a retry", async () => {
  let failed = true;
  const editor = createTodayEditor(page(0), {
    read: async () => page(0),
    write: async () => {
      if (failed) throw new Error("Offline");
      return page(1, first);
    },
  });
  const key = editor.getSnapshot().nextId;
  editor.change(key, { text: first.text });
  await editor.finish(key);
  assert.ok(editor.getSnapshot().error);
  assert.equal(editor.getSnapshot().nodes[0]?.text, first.text);
  failed = false;
  await editor.flush();
  assert.equal(editor.getSnapshot().error, undefined);
  assert.equal(editor.idOf(key), first.id);
});
