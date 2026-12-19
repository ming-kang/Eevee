import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  applyProjectChange,
  type EditTodayRequest,
  NodeId,
  type ProjectChange,
} from "@eevee/protocol";
import { ProjectIndexDoc, TodayDoc } from "../src/docs.ts";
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
  await assert.rejects(move({ parentId: NodeId.from(999) }), {
    code: "today_node_not_found",
  });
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

test("moving a multi-level subtree preserves every ID and rejects destination collisions without renaming", async (t) => {
  const { today, harness } = await setup(t);
  const original = await today.edit(source, { text: "- Root\n  - Child\n    - Leaf" });
  const [root, child, leaf] = original.nodes;
  assert.ok(root && child && leaf);
  const moved = await today.edit(source, { nodeId: root.id, moveToDate: destination });
  assert.deepEqual(moved.nodes, [root, child, leaf]);
  assert.deepEqual((await today.get(source)).nodes, []);
  await assert.rejects(today.edit(source, { nodeId: leaf.id, text: "Stale page" }), {
    code: "today_node_not_found",
  });
  const added = await today.edit(source, { text: "Next" });
  const [next] = added.nodes;
  assert.ok(next);
  assert.equal(next.id, NodeId.from(4));

  await harness.commit(async (tx) => {
    const page = await tx.doc(TodayDoc, destination, null);
    page.nodes.push({ id: next.id, text: "Squatter" });
  }, BACKGROUND_CONTEXT);
  const beforeDestination = await today.get(destination);
  const beforeSource = await today.get(source);
  await assert.rejects(today.edit(source, { nodeId: next.id, moveToDate: destination }), {
    code: "invalid_action",
  });
  assert.deepEqual(await today.get(destination), beforeDestination);
  assert.deepEqual(await today.get(source), beforeSource);
});

test("a previous day's allocation cannot be reused after its highest numbered note is deleted", async (t) => {
  const { today, harness } = await setup(t);
  const page = await today.edit(source, { text: "One\nTwo" });
  const last = page.nodes.at(-1);
  assert.ok(last);
  await today.edit(source, { nodeId: last.id, remove: true });
  await harness.commit(async (tx) => {
    (await tx.doc(ProjectIndexDoc)).lastNode = 1;
  }, BACKGROUND_CONTEXT);
  await assert.rejects(today.edit(destination, { text: "Another" }), { code: "invalid_action" });
  assert.deepEqual((await today.get(destination)).nodes, []);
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
    { code: "revision_conflict", currentRevision: page.revision, current: page },
  );
  assert.deepEqual(await today.get(source), page);
});
