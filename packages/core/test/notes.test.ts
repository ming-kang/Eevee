import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { annotationBlock, type EditNoteRequest, NoteId } from "@eevee/protocol";
import { ProjectIndexDoc } from "../src/docs.ts";
import { openTestProject } from "./project-fixture.ts";

const date = "2026-12-15";
const later = "2026-12-16";

async function setup(t: TestContext) {
  const fixture = await openTestProject();
  t.after(() => fixture.close());
  return fixture;
}

test("moving a subtree across roots preserves descendant IDs, parents and order through restart", async (t) => {
  const f = await setup(t);
  const { notes } = f.project;
  const { id } = await notes.edit({ text: "Branch", in: date });
  const a = await notes.edit({ text: "A", in: id });
  const leaf = await notes.edit({ text: "Leaf", in: a.id, todo: "done" });
  const b = await notes.edit({ text: "B", in: id });
  const parent = await notes.edit({ text: "Destination", in: later });
  const first = await notes.edit({ text: "First", in: parent.id });
  const last = await notes.edit({ text: "Last", in: parent.id });
  assert.deepEqual((await notes.dates()).dates, [later, date]);
  const moved = await notes.edit({
    id,
    in: parent.id,
    after: first.id,
    text: "Moved",
    todo: "todo",
    expectedRevision: last.revision,
  });
  assert.equal(moved.revision, last.revision + 1);
  assert.deepEqual((await notes.outline(date)).notes, []);
  assert.deepEqual((await notes.dates()).dates, [later]);
  const descendants = [
    { id: a.id, in: id, text: "A" },
    { id: leaf.id, in: a.id, text: "Leaf", todo: "done" },
    { id: b.id, in: id, text: "B" },
  ];
  assert.deepEqual((await notes.outline(later)).notes, [
    { id: parent.id, in: later, text: "Destination" },
    { id: first.id, in: parent.id, text: "First" },
    { id, in: parent.id, text: "Moved", todo: "todo" },
    ...descendants,
    { id: last.id, in: parent.id, text: "Last" },
  ]);
  assert.equal((await notes.get(leaf.id)).root, later);
  await notes.edit({ id: last.id, after: null });
  await notes.edit({ id, in: null, todo: null });
  const restored = (await f.restart()).notes;
  assert.deepEqual(
    (await restored.outline(later)).notes.map((n) => n.id),
    [parent.id, last.id, first.id],
  );
  assert.deepEqual((await restored.outline(null)).notes, [
    { id, in: null, text: "Moved" },
    ...descendants,
  ]);
  assert.equal((await restored.get(leaf.id)).root, null);
});

test("invalid edits and stale revisions leave the tree, text, dates and serials unchanged", async (t) => {
  const { notes } = (await setup(t)).project;
  const { id } = await notes.edit({ text: "Original" });
  const child = await notes.edit({ text: "Child", in: id });
  const leaf = await notes.edit({ text: "Leaf", in: child.id });
  const other = await notes.edit({ text: "Other", in: date });
  const before = await notes.outline(null);
  const dated = await notes.outline(date);
  const invalid: EditNoteRequest[] = [
    {},
    { id },
    { todo: "done" },
    { text: " \n" },
    { remove: true },
    { id, remove: true, text: "Changed" },
    { id, recursive: true, text: "Changed" },
    { id, in: id },
    { id, in: leaf.id },
    { id, after: id },
    { id, after: other.id },
    { id, text: "Lost", in: date, after: child.id },
    { text: "Lost", in: later, after: other.id },
    { id, in: "2026-02-29" },
    { text: "Lost", in: "root" },
  ];
  for (const edit of invalid) await assert.rejects(notes.edit(edit), { code: "invalid_message" });
  await assert.rejects(notes.edit({ id, text: "Lost", in: NoteId.from(99) }), {
    code: "note_not_found",
  });
  await assert.rejects(
    notes.edit({ id, remove: true, recursive: true, expectedRevision: leaf.revision }),
    {
      code: "revision_conflict",
      currentRevision: other.revision,
      current: { revision: other.revision },
    },
  );
  assert.deepEqual(await notes.outline(null), before);
  assert.deepEqual(await notes.outline(date), dated);
  assert.deepEqual(await notes.dates(), { dates: [date], revision: other.revision });
  assert.equal((await notes.edit({ text: "Next" })).id, NoteId.from(5));
});

test("plain removal promotes children in place; recursive removal retires every descendant", async (t) => {
  const f = await setup(t);
  const { notes } = f.project;
  const first = await notes.edit({ text: "First" });
  const parent = await notes.edit({ text: "Parent" });
  const last = await notes.edit({ text: "Last" });
  const a = await notes.edit({ text: "A", in: parent.id });
  const b = await notes.edit({ text: "B", in: parent.id });
  const child = await notes.edit({ text: "Child", in: a.id });
  const leaf = await notes.edit({ text: "Leaf", in: child.id });
  await notes.edit({ id: parent.id, remove: true });
  assert.deepEqual(
    (await notes.outline(null)).notes.map((n) => [n.id, n.in]),
    [
      [first.id, null],
      [a.id, null],
      [child.id, a.id],
      [leaf.id, child.id],
      [b.id, null],
      [last.id, null],
    ],
  );
  await notes.edit({ id: a.id, remove: true, recursive: true });
  const restored = (await f.restart()).notes;
  for (const { id } of [parent, a, child, leaf])
    await assert.rejects(restored.get(id), { code: "note_not_found" });
  assert.deepEqual(
    (await restored.outline(null)).notes.map((n) => n.id),
    [first.id, b.id, last.id],
  );
  assert.equal((await restored.edit({ text: "Next" })).id, NoteId.from(8));
});

test("a rolled-back counter cannot reallocate a deleted note on another date", async (t) => {
  const { notes, harness } = (await setup(t)).project;
  const { id } = await notes.edit({ in: date, text: "Removed" });
  await notes.edit({ id, remove: true });
  await harness.commit(async (tx) => {
    (await tx.doc(ProjectIndexDoc)).lastNote = 0;
  }, context);
  await assert.rejects(notes.edit({ in: later, text: "Rejected" }), { code: "invalid_action" });
  assert.deepEqual((await notes.dates()).dates, []);
});

test("multiline Markdown is one note with independent to-do state", async (t) => {
  const f = await setup(t);
  const text = "  # Tasks\r\n- [x] first\r\n  - nested\r\n- [ ] second\r\n";
  const { id, revision } = await f.project.notes.edit({ text, todo: "todo" });
  const { notes } = await f.restart();
  assert.deepEqual(await notes.outline(null), {
    root: null,
    revision,
    notes: [{ id, in: null, text, todo: "todo" }],
  });
  await notes.edit({ id, todo: "done" });
  assert.deepEqual((await notes.get(id)).note, { id, in: null, text, todo: "done" });
});

test("search paginates filtered results across containers without splitting Unicode previews", async (t) => {
  const { notes } = (await setup(t)).project;
  await assert.rejects(notes.search({ query: "   " }), { code: "invalid_message" });
  const prefix = "x".repeat(149);
  const parent = await notes.edit({ text: `${prefix}😀 ÉTÉ`, todo: "todo" });
  const ids = [parent.id];
  for (let i = 0; i < 31; i++) ids.push((await notes.edit({ text: `Été ${i}`, todo: "todo" })).id);
  await notes.edit({ text: "Été", todo: "done" });
  await notes.edit({ text: "Other", todo: "todo" });
  ids.push((await notes.edit({ text: "été", in: parent.id, todo: "todo" })).id);
  ids.push((await notes.edit({ text: "été", in: date, todo: "todo" })).id);
  const filter = { query: " été ", todo: "todo" } as const;
  const first = await notes.search(filter);
  assert.equal(first.matches.length, 32);
  assert.equal(first.matches[0]?.preview, `${prefix}…`);
  assert.equal(first.matches[0]?.childCount, 1);
  assert.ok(first.next);
  const second = await notes.search({ ...filter, cursor: first.next });
  assert.equal(second.next, undefined);
  assert.deepEqual(
    [...first.matches, ...second.matches].map((n) => n.id),
    ids,
  );
  assert.equal((await notes.search({ todo: "done" })).matches.length, 1);
  assert.equal((await notes.search({ query: "😀" })).matches[0]?.id, parent.id);
});

test("unindexed backlinks follow quoted IDs after moves, renames, Router retry and restart", async (t) => {
  const link = "[Original](eevee:n-1)";
  const ignored = `[Prefix](eevee:n-10)\n\n\`\`\`\n${link}\n\`\`\``;
  const f = await openTestProject({
    responses: [reply(ignored), reply(`Old ${link}`), reply(`New ${link}`)],
  });
  t.after(() => f.close());
  const { notes, router, root } = f.project;
  const { id } = await notes.edit({ text: "Original" });
  const second = await notes.edit({ text: "Other" });
  const ref = await notes.edit({ text: link });
  await notes.edit({ text: ignored });
  await router.send(ignored);
  await root.waitForIdle(context);
  const prompt = annotationBlock([
    { source: { kind: "note", id: second.id }, excerpt: "Other" },
    { source: { kind: "note", id }, excerpt: "Original" },
  ]);
  await router.send(prompt);
  await root.waitForIdle(context);
  await notes.edit({ id, in: date, text: "Renamed" });
  const before = await notes.backlinks(id);
  assert.deepEqual(
    before.notes.map((n) => n.id),
    [ref.id],
  );
  assert.deepEqual(
    before.messages.map((m) => [m.source, m.preview]),
    [
      ["assistant", `Old ${link}`],
      ["user", "Original"],
    ],
  );
  await router.retry();
  await root.waitForIdle(context);
  const restored = (await f.restart()).notes;
  const after = await restored.backlinks(id);
  assert.deepEqual(after.notes, before.notes);
  assert.deepEqual(
    after.messages.map((m) => [m.source, m.preview]),
    [
      ["assistant", `New ${link}`],
      ["user", "Original"],
    ],
  );
  assert.deepEqual(after.messages[1], before.messages[1]);
  assert.deepEqual((await restored.backlinks(second.id)).messages, [
    { ...before.messages[1], preview: "Other" },
  ]);
});
