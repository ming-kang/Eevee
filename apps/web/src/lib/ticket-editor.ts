import type {
  EditTicketRequest,
  TicketRecord,
  TicketTodoItem,
  TicketTodoOp,
  TicketTodoStatus,
  TodoId,
} from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";

export type EditableTodo = {
  readonly localId: string;
  readonly id?: TodoId;
  readonly content: string;
  readonly status: TicketTodoStatus;
};

export type TicketEditDraft = {
  readonly title: string;
  readonly body: string;
  readonly todos: readonly EditableTodo[];
};

let nextLocalTodoSeq = 1;

export function createNewEditableTodo(
  content: string,
  status: TicketTodoStatus = "pending",
): EditableTodo {
  return {
    localId: `new-todo-${nextLocalTodoSeq++}`,
    content,
    status,
  };
}

export function draftFromTicket(ticket: TicketRecord): TicketEditDraft {
  return {
    title: ticket.title,
    body: ticket.body,
    todos: ticket.todos.map((item) => ({
      localId: item.id,
      id: item.id,
      content: item.content,
      status: item.status,
    })),
  };
}

export function nextTodoStatus(status: TicketTodoStatus): TicketTodoStatus {
  switch (status) {
    case "pending":
      return "in_progress";
    case "in_progress":
      return "completed";
    case "completed":
      return "pending";
  }
}

export function moveEditableTodo(
  todos: readonly EditableTodo[],
  index: number,
  direction: -1 | 1,
): EditableTodo[] {
  const target = index + direction;
  if (index < 0 || index >= todos.length || target < 0 || target >= todos.length) {
    return [...todos];
  }
  const next = [...todos];
  const [moved] = next.splice(index, 1);
  if (moved) next.splice(target, 0, moved);
  return next;
}

export function buildTodoOps(
  original: readonly TicketTodoItem[],
  draft: readonly EditableTodo[],
): TicketTodoOp[] {
  const ops: TicketTodoOp[] = [];
  const origById = new Map<TodoId, TicketTodoItem>(original.map((item) => [item.id, item]));
  const keptExisting = draft.filter(
    (item): item is EditableTodo & { readonly id: TodoId } =>
      item.id !== undefined && origById.has(item.id) && item.content.trim().length > 0,
  );
  const keptIds = new Set<TodoId>(keptExisting.map((item) => item.id));

  const workingIds: TodoId[] = [];
  for (const item of original) {
    if (!keptIds.has(item.id)) {
      ops.push({ op: "remove", id: item.id });
    } else {
      workingIds.push(item.id);
    }
  }

  for (const item of keptExisting) {
    const prev = origById.get(item.id);
    if (!prev) continue;
    const trimmed = item.content.trim();
    const contentChanged = trimmed !== prev.content;
    const statusChanged = item.status !== prev.status;
    if (contentChanged || statusChanged) {
      ops.push({
        op: "update",
        id: item.id,
        ...(contentChanged ? { content: trimmed } : {}),
        ...(statusChanged ? { status: item.status } : {}),
      });
    }
  }

  const desiredExistingOrder = keptExisting.map((item) => item.id);
  for (let targetIdx = 0; targetIdx < desiredExistingOrder.length; targetIdx += 1) {
    const id = desiredExistingOrder[targetIdx];
    if (!id) continue;
    const currentIdx = workingIds.indexOf(id);
    if (currentIdx !== -1 && currentIdx !== targetIdx) {
      ops.push({ op: "move", id, index: targetIdx });
      workingIds.splice(currentIdx, 1);
      workingIds.splice(targetIdx, 0, id);
    }
  }

  let effectiveIndex = 0;
  for (const item of draft) {
    const trimmed = item.content.trim();
    if (trimmed.length === 0) continue;
    if (item.id === undefined || !origById.has(item.id)) {
      ops.push({
        op: "add",
        content: trimmed,
        status: item.status,
        index: effectiveIndex,
      });
    }
    effectiveIndex += 1;
  }

  return ops;
}

export function buildEditTicketRequest(
  original: TicketRecord,
  draft: TicketEditDraft,
  expectedRevision = original.revision,
): EditTicketRequest | null {
  const trimmedTitle = draft.title.trim();
  const titleChanged = trimmedTitle.length > 0 && trimmedTitle !== original.title;
  const bodyChanged = draft.body !== original.body;
  const todoOps = buildTodoOps(original.todos, draft.todos);

  if (!titleChanged && !bodyChanged && todoOps.length === 0) {
    return null;
  }

  return {
    expectedRevision,
    ...(titleChanged ? { title: trimmedTitle } : {}),
    ...(bodyChanged ? { body: draft.body } : {}),
    ...(todoOps.length > 0 ? { todoOps } : {}),
  };
}

export function isRevisionConflictError(err: unknown): boolean {
  return err instanceof EeveeApiError && err.error.code === "revision_conflict";
}

export function isNotReadyError(err: unknown): boolean {
  return err instanceof EeveeApiError && err.error.code === "not_ready";
}
