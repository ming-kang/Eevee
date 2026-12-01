import assert from "node:assert/strict";
import { test } from "node:test";
import type { TicketRecord, TicketTodoItem, TicketTodoOp, TodoId } from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import {
  buildEditTicketRequest,
  buildTodoOps,
  createNewEditableTodo,
  draftFromTicket,
  isNotReadyError,
  isRevisionConflictError,
  moveEditableTodo,
  nextTodoStatus,
} from "../src/lib/ticket-editor.ts";

function applyTodoOps(
  original: readonly TicketTodoItem[],
  ops: readonly TicketTodoOp[],
): TicketTodoItem[] {
  let nextSeq = 1;
  const list = original.map((item) => ({ ...item }));
  for (const op of ops) {
    if (op.op === "remove") {
      const idx = list.findIndex((item) => item.id === op.id);
      assert.notEqual(idx, -1, `remove missing id ${op.id}`);
      list.splice(idx, 1);
    } else if (op.op === "update") {
      const item = list.find((entry) => entry.id === op.id);
      assert.ok(item, `update missing id ${op.id}`);
      if (op.content !== undefined) item.content = op.content;
      if (op.status !== undefined) item.status = op.status;
    } else if (op.op === "move") {
      const idx = list.findIndex((entry) => entry.id === op.id);
      assert.notEqual(idx, -1, `move missing id ${op.id}`);
      const [moved] = list.splice(idx, 1);
      if (moved) list.splice(op.index, 0, moved);
    } else if (op.op === "add") {
      const added: TicketTodoItem = {
        id: `todo-new00${nextSeq++}` as TodoId,
        content: op.content,
        status: op.status ?? "pending",
      };
      if (op.index !== undefined) list.splice(op.index, 0, added);
      else list.push(added);
    }
  }
  return list;
}

const BASE_TICKET: TicketRecord = {
  id: "ticket-abc123",
  title: "Fix timeout",
  body: "## Spec\nInitial body",
  todos: [
    { id: "todo-000001", content: "Reproduce bug", status: "completed" },
    { id: "todo-000002", content: "Patch timeout", status: "in_progress" },
    { id: "todo-000003", content: "Add regression test", status: "pending" },
  ],
  status: "draft",
  revision: 4,
  createdAt: 100,
  updatedAt: 200,
};

test("buildEditTicketRequest returns null when draft matches ticket", () => {
  const draft = draftFromTicket(BASE_TICKET);
  assert.equal(buildEditTicketRequest(BASE_TICKET, draft), null);
});

test("buildTodoOps emits minimal item-level ops that reproduce remove, edit, reorder, and add", () => {
  const baseDraft = draftFromTicket(BASE_TICKET);
  const reordered = moveEditableTodo(baseDraft.todos, 2, -1); // [1, 3, 2]
  const second = reordered[1];
  const third = reordered[2];
  assert.ok(second && third);
  const edited = [
    createNewEditableTodo("Audit config", "pending"),
    { ...second, content: "Write full regression tests", status: "in_progress" as const },
    third,
    createNewEditableTodo("Update changelog", "pending"),
  ];

  const ops = buildTodoOps(BASE_TICKET.todos, edited);
  assert.ok(ops.some((op) => op.op === "remove" && op.id === "todo-000001"));
  assert.ok(ops.some((op) => op.op === "update" && op.id === "todo-000003"));
  assert.ok(ops.some((op) => op.op === "move" && op.id === "todo-000003"));
  assert.equal(ops.filter((op) => op.op === "add").length, 2);

  const simulated = applyTodoOps(BASE_TICKET.todos, ops);
  assert.deepEqual(
    simulated.map((item) => ({ content: item.content, status: item.status })),
    edited.map((item) => ({ content: item.content, status: item.status })),
  );
});

test("buildEditTicketRequest includes expectedRevision and only changed fields", () => {
  const draft = draftFromTicket(BASE_TICKET);
  const req = buildEditTicketRequest(BASE_TICKET, {
    ...draft,
    title: "Fix request timeout",
  });
  assert.deepEqual(req, {
    expectedRevision: 4,
    title: "Fix request timeout",
  });

  const withTodo = buildEditTicketRequest(BASE_TICKET, {
    ...draft,
    body: "## Updated",
    todos: [...draft.todos, createNewEditableTodo("Verify metrics")],
  });
  assert.equal(withTodo?.expectedRevision, 4);
  assert.equal(withTodo?.title, undefined);
  assert.equal(withTodo?.body, "## Updated");
  assert.equal(withTodo?.todoOps?.length, 1);
  assert.deepEqual(withTodo?.todoOps?.[0], {
    op: "add",
    content: "Verify metrics",
    status: "pending",
    index: 3,
  });
});

test("nextTodoStatus cycles pending -> in_progress -> completed -> pending", () => {
  assert.equal(nextTodoStatus("pending"), "in_progress");
  assert.equal(nextTodoStatus("in_progress"), "completed");
  assert.equal(nextTodoStatus("completed"), "pending");
});

test("isRevisionConflictError and isNotReadyError match EeveeApiError codes", () => {
  const conflict = new EeveeApiError(409, {
    code: "revision_conflict",
    message: "Revision mismatch",
  });
  const notReady = new EeveeApiError(503, {
    code: "not_ready",
    message: "Worker model not configured",
  });
  assert.equal(isRevisionConflictError(conflict), true);
  assert.equal(isRevisionConflictError(notReady), false);
  assert.equal(isRevisionConflictError(new Error("revision_conflict")), false);
  assert.equal(isNotReadyError(notReady), true);
  assert.equal(isNotReadyError(conflict), false);
});
