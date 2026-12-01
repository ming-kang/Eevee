import {
  type CreateTicketTodoItem,
  generateTodoId,
  type TicketTodoItem,
  type TicketTodoOp,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";

export function createInitialTodos(items?: readonly CreateTicketTodoItem[]): TicketTodoItem[] {
  if (items === undefined || items.length === 0) return [];
  const seen = new Set<string>();
  const result: TicketTodoItem[] = [];
  for (const item of items) {
    const content = item.content.trim();
    if (content === "") {
      throw new ProjectError("invalid_todo", "TODO content must not be empty.");
    }
    const id = generateTodoId(seen);
    seen.add(id);
    result.push({
      id,
      content,
      status: item.status ?? "pending",
    });
  }
  return result;
}

export function applyTodoOps(
  current: readonly TicketTodoItem[],
  ops: readonly TicketTodoOp[],
): TicketTodoItem[] {
  const next: TicketTodoItem[] = current.map((item) => ({
    id: item.id,
    content: item.content,
    status: item.status,
  }));
  const seen = new Set<string>(next.map((item) => item.id));

  for (const op of ops) {
    switch (op.op) {
      case "add": {
        const content = op.content.trim();
        if (content === "") {
          throw new ProjectError("invalid_todo", "TODO content must not be empty.");
        }
        const id = generateTodoId(seen);
        seen.add(id);
        const item: TicketTodoItem = {
          id,
          content,
          status: op.status ?? "pending",
        };
        if (op.index === undefined) {
          next.push(item);
        } else {
          if (!Number.isInteger(op.index) || op.index < 0) {
            throw new ProjectError("invalid_todo", `Invalid TODO index: ${String(op.index)}.`);
          }
          next.splice(Math.min(op.index, next.length), 0, item);
        }
        break;
      }
      case "update": {
        const idx = next.findIndex((item) => item.id === op.id);
        const target = idx >= 0 ? next[idx] : undefined;
        if (target === undefined) {
          throw new ProjectError("invalid_todo", `Unknown TODO id "${op.id}".`);
        }
        if (op.content === undefined && op.status === undefined) {
          throw new ProjectError(
            "invalid_todo",
            `TODO update for "${op.id}" must specify content or status.`,
          );
        }
        if (op.content !== undefined) {
          const content = op.content.trim();
          if (content === "") {
            throw new ProjectError("invalid_todo", "TODO content must not be empty.");
          }
          target.content = content;
        }
        if (op.status !== undefined) {
          target.status = op.status;
        }
        break;
      }
      case "remove": {
        const idx = next.findIndex((item) => item.id === op.id);
        if (idx < 0) {
          throw new ProjectError("invalid_todo", `Unknown TODO id "${op.id}".`);
        }
        next.splice(idx, 1);
        break;
      }
      case "move": {
        const idx = next.findIndex((item) => item.id === op.id);
        if (idx < 0) {
          throw new ProjectError("invalid_todo", `Unknown TODO id "${op.id}".`);
        }
        if (!Number.isInteger(op.index) || op.index < 0) {
          throw new ProjectError("invalid_todo", `Invalid TODO index: ${String(op.index)}.`);
        }
        const [item] = next.splice(idx, 1);
        if (item !== undefined) {
          next.splice(Math.min(op.index, next.length), 0, item);
        }
        break;
      }
    }
  }

  return next;
}
