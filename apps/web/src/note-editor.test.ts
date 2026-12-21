import assert from "node:assert/strict";
import test from "node:test";
import {
  type EditNoteRequest,
  type EditNoteResponse,
  type Note,
  NoteId,
  type NoteOutline,
} from "@eevee/protocol";
import { createNotebook, createNoteEditor } from "./note-editor.ts";
import { nextLine, noteRows } from "./note-tree.ts";

const root = "2026-12-14";
const first = { in: root, id: NoteId.from(1), text: "Plan" };
const second = { in: root, id: NoteId.from(2), text: "Write" };
function page(revision: number, ...nodes: Note[]): NoteOutline {
  return { root, revision, notes: nodes };
}

test("blank rows stay local; rapid Enter then Tab can nest a note before its parent finishes saving", async () => {
  const writes: EditNoteRequest[] = [];
  const pending = Promise.withResolvers<EditNoteResponse>();
  let reads = 0;
  const editor = createNoteEditor(page(0), {
    read: async () => {
      reads++;
      return writes.length === 1 ? page(1, first) : page(2, first, { ...second, in: first.id });
    },
    write: async (change) => {
      writes.push(change);
      return writes.length === 1 ? pending.promise : { id: second.id, revision: 2 };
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
    noteRows(editor.getSnapshot().nodes).map(({ node, depth }) => [node.text, depth]),
    [
      ["Plan", 0],
      ["Write", 1],
    ],
  );
  pending.resolve({ id: first.id, revision: 1 });
  await saving;
  assert.deepEqual(writes, [
    { text: "Plan", in: root, expectedRevision: 0 },
    { text: "Write", in: first.id, after: null, expectedRevision: 1 },
  ]);
  assert.equal(reads, 1, "use the incoming outline for the first write instead of reloading it");
  assert.equal(editor.idOf(child), second.id);
  assert.equal(editor.getSnapshot().nodes[1]?.parentId, parent);
  const blank = editor.getSnapshot().nextId;
  editor.change(blank, { text: "", after: child, parentId: parent });
  await editor.finish(blank);
  assert.equal(writes.length, 2);
  assert.equal(editor.getSnapshot().nodes.length, 2);
});

test("edits made during initial save retain their caret key and update the assigned node", async () => {
  const writes: EditNoteRequest[] = [];
  const pending = Promise.withResolvers<EditNoteResponse>();
  const editor = createNoteEditor(page(0), {
    read: async () =>
      writes.length === 1 ? page(1, first) : page(2, { ...first, text: "Plan\nrelease" }),
    write: async (patch) => {
      writes.push(patch);
      return writes.length === 1 ? pending.promise : { id: first.id, revision: 2 };
    },
  });
  const key = editor.getSnapshot().nextId;
  editor.change(key, { text: first.text });
  const saving = editor.flush();
  await Promise.resolve();
  editor.change(key, { text: "Plan\nrelease" });
  pending.resolve({ id: first.id, revision: 1 });
  await saving;
  assert.equal(editor.getSnapshot().nodes[0]?.text, "Plan\nrelease");
  assert.equal(editor.hasConflict(key), false);
  await editor.finish(key);
  assert.deepEqual(writes[1], { id: first.id, text: "Plan\nrelease", expectedRevision: 1 });
  assert.equal(editor.getSnapshot().nodes[0]?.id, key);
});

test("a conflicting Router edit is never overwritten on blur, and keeping mine uses the new revision", async () => {
  const remote = page(2, { ...first, text: "Router" });
  const writes: EditNoteRequest[] = [];
  const editor = createNoteEditor(page(1, first), {
    read: async () => (writes.length === 1 ? remote : page(3, { ...first, text: "Mine" })),
    write: async (change) => {
      writes.push(change);
      if (writes.length === 1) throw Object.assign(new Error("Conflict"), { status: 409 });
      return { id: first.id, revision: 3 };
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
  const writes: EditNoteRequest[] = [];
  const editor = createNoteEditor(page(1, first), {
    read: async () => page(2),
    write: async (patch) => {
      writes.push(patch);
      return { id: first.id, revision: 2 };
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
  const notebook = createNotebook(() => ({
    read: async () => page(1, first),
    write: async () => {
      if (offline) throw new Error("Offline");
      return { id: first.id, revision: 1 };
    },
  }));
  const date = page(0).root;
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
  const writes: EditNoteRequest[] = [];
  const editor = createNoteEditor(page(1, first), {
    read: async () => page(3, second),
    write: async (request) => {
      writes.push(request);
      return { id: second.id, revision: 3 };
    },
  });
  const key = editor.getSnapshot().nextId;
  editor.change(key, { text: second.text, parentId: first.id, after: null });
  editor.receive(page(2));
  assert.equal(noteRows(editor.getSnapshot().nodes)[0]?.node.text, second.text);
  await editor.flush();
  assert.equal(writes.length, 0);
  await editor.keep(key);
  assert.deepEqual(writes, [{ text: second.text, in: root, expectedRevision: 2 }]);
});

test("failed saves keep drafts available for a retry", async () => {
  let failed = true;
  const editor = createNoteEditor(page(0), {
    read: async () => page(1, first),
    write: async () => {
      if (failed) throw new Error("Offline");
      return { id: first.id, revision: 1 };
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

test("folding stays local across revisions and moving a child to the project root does not send stale placement", async () => {
  const writes: EditNoteRequest[] = [];
  const child = { ...second, in: first.id };
  const editor = createNoteEditor(page(1, first, child), {
    read: async () => page(3, first),
    write: async (input) => {
      writes.push(input);
      return { id: second.id, revision: 3 };
    },
  });
  editor.change(first.id, { folded: true });
  await editor.flush();
  assert.equal(editor.getSnapshot().dirty, false);
  editor.receive(page(2, first, child));
  assert.equal(noteRows(editor.getSnapshot().nodes).length, 1);
  editor.change(second.id, { parentId: null, after: first.id });
  editor.change(second.id, { in: null });
  await editor.flush();
  assert.deepEqual(writes, [{ id: second.id, in: null, expectedRevision: 2 }]);
  assert.equal(editor.getSnapshot().nodes.length, 1);
});

test("remote reparenting follows the original id, but moving out of the outline protects a pending edit", async () => {
  const writes: EditNoteRequest[] = [];
  const editor = createNoteEditor(page(1, first, second), {
    read: async () => page(3, first),
    write: async (input) => {
      writes.push(input);
      return { id: second.id, revision: 4 };
    },
  });
  editor.change(second.id, { text: "My draft" });
  editor.receive(page(2, first, { ...second, in: first.id }));
  assert.equal(editor.getSnapshot().nodes[1]?.parentId, first.id);
  editor.receive(page(3, first));
  await editor.finish(second.id);
  assert.equal(editor.hasConflict(second.id), true);
  assert.equal(editor.getSnapshot().nodes[1]?.text, "My draft");
  assert.deepEqual(writes, []);
  editor.discard(second.id);
  assert.equal(editor.getSnapshot().nodes.length, 1);
});

test("a successful add followed by a failed refresh retries only the read and saves newer Markdown with the assigned id", async () => {
  const text = "# Plan\n- detail\n  - child\n";
  let reads = 0;
  const writes: EditNoteRequest[] = [];
  const editor = createNoteEditor(
    { root: null, revision: 0, notes: [] },
    {
      read: async () => {
        if (++reads === 1) throw new Error("offline");
        return {
          root: null,
          revision: writes.length,
          notes: [{ ...first, in: null, text: writes.length === 1 ? text : "updated" }],
        };
      },
      write: async (input) => {
        writes.push(input);
        return { id: first.id, revision: writes.length };
      },
    },
  );
  const key = editor.getSnapshot().nextId;
  editor.change(key, { text });
  await editor.flush();
  assert.ok(editor.getSnapshot().error);
  editor.change(key, { text: "updated" });
  await editor.flush();
  assert.deepEqual(writes, [
    { in: null, text, expectedRevision: 0 },
    { id: first.id, text: "updated", expectedRevision: 1 },
  ]);
  assert.equal(editor.getSnapshot().revision, 2);
  assert.equal(editor.getSnapshot().nodes[0]?.id, key);
});

test("a stale revision retries once for unrelated updates, but stops after a second rejection", async () => {
  for (const succeeds of [true, false]) {
    const writes: EditNoteRequest[] = [];
    const editor = createNoteEditor(page(1, first), {
      read: async () =>
        page(
          1 + writes.length,
          succeeds && writes.length === 2 ? { ...first, text: "Mine" } : first,
          second,
        ),
      write: async (input) => {
        writes.push(input);
        if (!succeeds || writes.length === 1)
          throw Object.assign(new Error("stale"), { status: 409 });
        return { id: first.id, revision: 3 };
      },
    });
    editor.change(first.id, { text: "Mine" });
    await editor.flush();
    assert.deepEqual(
      writes.map((input) => input.expectedRevision),
      [1, 2],
    );
    assert.equal(editor.getSnapshot().revision, 3);
    assert.equal(editor.getSnapshot().dirty, !succeeds);
    assert.equal(Boolean(editor.getSnapshot().error), !succeeds);
  }
});

test("a newer received conflict beats the stale retry read", async () => {
  const writes: EditNoteRequest[] = [];
  const editor = createNoteEditor(page(1, first), {
    read: async () => page(2, first, second),
    write: async (input) => {
      writes.push(input);
      editor.receive(page(3, { ...first, text: "Remote" }));
      throw Object.assign(new Error("stale"), { status: 409 });
    },
  });
  editor.change(first.id, { text: "Mine" });
  await editor.flush();
  assert.equal(writes.length, 1);
  assert.equal(editor.getSnapshot().revision, 3);
  assert.equal(editor.hasConflict(first.id), true);
});

test("a stale recursive deletion cannot delete a newly added descendant without confirmation", async () => {
  const writes: EditNoteRequest[] = [];
  const editor = createNoteEditor(page(1, first), {
    read: async () => page(2, first, { ...second, in: first.id }),
    write: async (input) => {
      writes.push(input);
      throw Object.assign(new Error("stale"), { status: 409 });
    },
  });
  editor.change(first.id, { remove: true, recursive: true });
  await editor.flush();
  assert.equal(writes.length, 1);
  assert.equal(editor.hasConflict(first.id), true);
  editor.discard(first.id);
  assert.equal(editor.getSnapshot().nodes.length, 2);
});

test("a stale move requires confirmation when another branch joins its subtree, even after text converges", async () => {
  const writes: EditNoteRequest[] = [];
  const child = { ...second, in: first.id };
  const editor = createNoteEditor(page(1, first, second), {
    read: async () => (writes.length === 1 ? page(2, first, child) : page(4)),
    write: async (input) => {
      writes.push(input);
      if (writes.length === 1) throw Object.assign(new Error("stale"), { status: 409 });
      return { id: first.id, revision: 4 };
    },
  });
  editor.change(first.id, { in: null, text: "Updated" });
  await editor.flush();
  assert.equal(writes.length, 1);
  editor.receive(page(3, { ...first, text: "Updated" }, child));
  await editor.finish(first.id);
  assert.equal(editor.hasConflict(first.id), true);
  assert.equal(writes.length, 1);
  await editor.keep(first.id);
  assert.deepEqual(writes[1], { id: first.id, in: null, expectedRevision: 3 });
});

for (const resolution of ["remote", "edited remainder", "mine", "no conflict"]) {
  test(`Enter split publishes its remainder only after accepting the source: ${resolution}`, async () => {
    const writes: EditNoteRequest[] = [];
    const source = { ...first, text: "Plan release" };
    let current = page(1, source);
    const editor = createNoteEditor(current, {
      read: async () => current,
      write: async (input) => {
        writes.push(input);
        if (writes.length === 1 && resolution !== "no conflict") {
          current = page(2, { ...first, text: "Plan release tomorrow" });
          throw Object.assign(new Error("stale"), { status: 409 });
        }
        current = input.id
          ? page(current.revision + 1, first)
          : page(current.revision + 1, ...current.notes, { ...second, text: input.text ?? "" });
        return { id: input.id ?? second.id, revision: current.revision };
      },
    });
    const { nodes, nextId } = editor.getSnapshot();
    const [node] = nodes;
    assert.ok(node);
    const line = nextLine(nodes, node, 4, 4);
    assert.ok(line);
    editor.split(node, line);
    await editor.flush();
    if (resolution !== "no conflict") {
      assert.equal(writes.length, 1);
      assert.equal(editor.hasConflict(first.id), true);
      if (resolution === "mine") await editor.keep(first.id);
      else {
        if (resolution === "edited remainder") editor.change(nextId, { text: "release notes" });
        editor.discard(first.id);
        await editor.flush();
        assert.equal(writes.length, 1);
        if (resolution === "remote") {
          assert.deepEqual(
            editor.getSnapshot().nodes.map((node) => node.text),
            ["Plan release tomorrow"],
          );
          return;
        }
        assert.equal(editor.hasConflict(nextId), true);
        await editor.keep(nextId);
      }
    }
    await editor.flush();
    assert.deepEqual(
      writes.map((input) => input.text),
      resolution === "edited remainder"
        ? ["Plan", "release notes"]
        : resolution === "mine"
          ? ["Plan", "Plan", "release"]
          : ["Plan", "release"],
    );
    assert.equal(editor.getSnapshot().dirty, false);
  });
}
