import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { applyProjectChange, type EditTodayRequest, type ProjectChange } from "@eevee/protocol";
import { TodayDoc } from "../src/docs.ts";
import { openTestProject, routerCreateTicket, waitFor } from "./project-fixture.ts";

const source = "2026-12-15";
const destination = "2026-12-16";

async function setup(t: TestContext) {
  const { project, close } = await openTestProject();
  t.after(close);
  return project;
}

test("cross-date moves resolve the parent and sibling in the destination and preserve the subtree", async (t) => {
  const { today } = await setup(t);
  const target = await today.edit(destination, { text: "- Parent\n  - First\n  - Second" });
  const original = await today.edit(source, { text: "- Root\n  - Child A\n  - [x] Child B" });
  const [parent, first, second] = target.nodes;
  const [root, a, b] = original.nodes;
  assert.ok(parent && first && second && root && a && b);
  const moved = await today.edit(source, {
    nodeId: root.id,
    moveToDate: destination,
    parentId: parent.id,
    after: first.id,
    text: "Moved",
    todo: "todo",
    folded: true,
  });
  assert.equal(moved.date, destination);
  assert.equal(moved.revision, target.revision + 1);
  assert.deepEqual(moved.nodes, [
    parent,
    first,
    { id: root.id, parentId: parent.id, text: "Moved", todo: "todo", folded: true },
    a,
    b,
    second,
  ]);
  const empty = await today.get(source);
  assert.equal(empty.revision, original.revision + 1);
  assert.deepEqual(empty.nodes, []);
  const back = await today.edit(destination, {
    nodeId: root.id,
    moveToDate: source,
    todo: null,
    folded: false,
  });
  assert.deepEqual(back.nodes, [{ id: root.id, text: "Moved" }, a, b]);
});

test("a missing parent or wrong sibling rolls back both dates, including edits within one page", async (t) => {
  const { today } = await setup(t);
  const original = await today.edit(source, { text: "- Parent\n- Moving" });
  const target = await today.edit(destination, { text: "Destination" });
  const [parent, moving] = original.nodes;
  const [other] = target.nodes;
  assert.ok(moving && parent && other);
  const move = (input: EditTodayRequest) =>
    today.edit(source, { nodeId: moving.id, text: "Lost", ...input });
  await assert.rejects(move({ parentId: "n-unknown0" }), { code: "today_node_not_found" });
  await assert.rejects(move({ parentId: parent.id, moveToDate: destination }), {
    code: "today_node_not_found",
  });
  await assert.rejects(
    move({ parentId: other.id, moveToDate: destination, after: parent.id }),
    /not a sibling/,
  );
  assert.deepEqual(await today.get(source), original);
  assert.deepEqual(await today.get(destination), target);
});

test("remapping colliding IDs keeps destination parents distinct from moved descendants", async (t) => {
  const { today, harness } = await setup(t);
  const {
    nodes: [root, child],
  } = await today.edit(source, { text: "- Root\n  - Child" });
  assert.ok(root && child);
  await harness.commit(async (tx) => {
    const page = await tx.doc(TodayDoc, destination, null);
    page.nodes.push({ id: root.id, text: "Parent" });
  }, BACKGROUND_CONTEXT);
  const {
    nodes: [parent, moved, descendant],
  } = await today.edit(source, { nodeId: root.id, moveToDate: destination, parentId: root.id });
  assert.ok(parent && moved && descendant);
  assert.notEqual(moved.id, parent.id);
  assert.equal(moved.parentId, parent.id);
  assert.equal(descendant.parentId, moved.id);
});

test("a move changes both days and announces only mentions newly present on the destination", async (t) => {
  const project = await setup(t);
  const { id } = await routerCreateTicket(project, { title: "Release" });
  const original = await project.today.edit(source, { text: `Child @${id} @${id}` });
  const [child] = original.nodes;
  assert.ok(child);
  const parent = await project.today.edit(destination, { text: `Parent @${id}` });
  await project.settled();
  const seen: ProjectChange[] = [];
  t.after(project.subscribeEvents({ change: (change) => seen.push(change) }));
  const before = await project.snapshot(BACKGROUND_CONTEXT);
  const beforeEventCount = (await project.tickets.events(id)).events.length;
  await project.today.edit(source, { nodeId: child.id, moveToDate: destination, todo: "todo" });
  await project.settled();
  const after = await project.snapshot(BACKGROUND_CONTEXT);
  await waitFor(() => (seen.at(-1)?.seq ?? before.seq) >= after.seq, "Today changes");
  const changes = seen.filter((change) => change.seq > before.seq && change.seq <= after.seq);
  let expectedSeq = before.seq;
  for (const change of changes) {
    assert.equal(change.previousSeq, expectedSeq);
    expectedSeq = change.seq;
  }
  assert.equal(expectedSeq, after.seq);
  assert.deepEqual(
    changes
      .flatMap((change) => change.today)
      .map(({ updatedAt: _, ...summary }) => summary)
      .sort((a, b) => a.date.localeCompare(b.date)),
    [
      {
        date: source,
        revision: original.revision + 1,
        nodeCount: 0,
        openTodos: 0,
      },
      {
        date: destination,
        revision: parent.revision + 1,
        nodeCount: 2,
        openTodos: 1,
      },
    ],
  );
  assert.ok(changes.some((change) => change.timelines.includes(id)));
  const projected = changes.reduce(applyProjectChange, before);
  assert.deepEqual(projected.today, after.today);
  assert.deepEqual(projected.tickets, after.tickets);
  assert.equal(projected.seq, after.seq);
  const newEvents = (await project.tickets.events(id)).events.slice(beforeEventCount);
  assert.deepEqual(
    newEvents.flatMap((event) => (event.type === "ticket.mentioned" ? [event.data] : [])),
    [{ date: destination, nodeId: child.id }],
  );
});

test("same-date changes can reorder, reparent and clear fields", async (t) => {
  const { today } = await setup(t);
  const page = await today.edit(source, { text: "- First\n  - Child\n- Second\n- Third" });
  const [first, child, second, third] = page.nodes;
  assert.ok(first && child && second && third);
  const moved = await today.edit(source, {
    nodeId: child.id,
    moveToDate: source,
    parentId: second.id,
    text: "Moved",
    todo: "done",
    folded: true,
  });
  assert.equal(moved.revision, page.revision + 1);
  assert.deepEqual(moved.nodes, [
    first,
    second,
    third,
    { id: child.id, parentId: second.id, text: "Moved", todo: "done", folded: true },
  ]);
  await today.edit(source, { nodeId: child.id, todo: null, folded: false });
  const reordered = await today.edit(source, { nodeId: third.id, after: first.id });
  assert.deepEqual(reordered.nodes, [
    first,
    third,
    second,
    { id: child.id, parentId: second.id, text: "Moved" },
  ]);
});

test("removing a note lifts its children unless recursive is set", async (t) => {
  const { today } = await setup(t);
  const page = await today.edit(source, { text: "- Root\n  - A\n    - A1\n  - B" });
  const [root, a, a1, b] = page.nodes;
  assert.ok(root && a && a1 && b);
  const lifted = await today.edit(source, { nodeId: root.id, remove: true, text: "pending edit" });
  assert.deepEqual(lifted.nodes, [{ id: a.id, text: "A" }, a1, { id: b.id, text: "B" }]);
  const pruned = await today.edit(source, { nodeId: a.id, remove: true, recursive: true });
  assert.deepEqual(pruned.nodes, [{ id: b.id, text: "B" }]);
  assert.equal(pruned.revision, page.revision + 2);
});

test("Today rejects incompatible operations, cycles and stale revisions", async (t) => {
  const { today } = await setup(t);
  const page = await today.edit(source, { text: "- Root\n  - Child" });
  const [root, child] = page.nodes;
  assert.ok(root && child);
  const nodeId = root.id;
  const invalid: EditTodayRequest[] = [
    {},
    { remove: true },
    { text: "A", moveToDate: destination },
    { text: "A", folded: true },
    { text: "A", recursive: true },
    { nodeId, recursive: true },
    { nodeId, singleNode: true },
    { nodeId, remove: true, moveToDate: destination },
    { nodeId, parentId: nodeId },
    { nodeId, parentId: child.id },
  ];
  for (const input of invalid)
    await assert.rejects(today.edit(source, input), { code: "invalid_message" });
  await assert.rejects(
    today.edit(source, { nodeId, text: "Stale", expectedRevision: page.revision + 1 }),
    { code: "revision_conflict" },
  );
  assert.deepEqual(await today.get(source), page);
});
