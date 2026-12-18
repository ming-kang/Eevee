import { type TicketId, type TodayTodoState, ticketMentions } from "@eevee/protocol";
import type { EditableNode, NodeKey } from "./today-editor.ts";

type TodayRow = {
  readonly node: EditableNode;
  readonly depth: number;
  readonly childCount: number;
};

export function localTodayDate(now: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function formatDay(
  date: string,
  locale: string,
  { today = localTodayDate(), weekday = false }: { today?: string; weekday?: boolean } = {},
): string {
  return new Intl.DateTimeFormat(locale, {
    ...(date.slice(0, 4) === today.slice(0, 4) ? {} : { year: "numeric" }),
    month: weekday ? "long" : "short",
    day: "numeric",
    ...(weekday ? { weekday: "short" } : {}),
  }).format(new Date(`${date}T00:00`));
}

export function todayRows(nodes: readonly EditableNode[]): TodayRow[] {
  const children = new Map<NodeKey | undefined, EditableNode[]>();
  for (const node of nodes) {
    const list = children.get(node.parentId) ?? [];
    list.push(node);
    children.set(node.parentId, list);
  }
  const rows: TodayRow[] = [];
  const visit = (node: EditableNode, depth: number) => {
    const below = children.get(node.id) ?? [];
    rows.push({ node, depth, childCount: below.length });
    if (node.folded) return;
    for (const child of below) visit(child, depth + 1);
  };
  for (const node of children.get(undefined) ?? []) visit(node, 0);
  return rows;
}

export function linkedTodayParts<T extends { readonly id: TicketId }>(
  text: string,
  tickets: readonly T[],
) {
  const parts: { offset: number; text: string; ticket?: T }[] = [];
  let cursor = 0;
  for (const match of ticketMentions(text)) {
    const ticket = tickets.find((item) => item.id === match.ticketId);
    if (!ticket) continue;
    if (cursor < match.index) parts.push({ offset: cursor, text: text.slice(cursor, match.index) });
    parts.push({ offset: match.index, text: match.text, ticket });
    cursor = match.index + match.text.length;
  }
  if (!parts.length) return undefined;
  if (cursor < text.length) parts.push({ offset: cursor, text: text.slice(cursor) });
  return parts;
}

export function todayTextConflict(
  base: string,
  draft: string,
  incoming: string,
): "adopt" | "conflict" | "same" {
  if (incoming === base) return "same";
  if (draft === base || draft === incoming) return "adopt";
  return "conflict";
}

export function todaySubtreeRows(nodes: readonly EditableNode[], rootId: NodeKey): TodayRow[] {
  const rows = todayRows(
    nodes.map((node) => (node.id === rootId ? { ...node, folded: false } : node)),
  );
  const start = rows.findIndex((row) => row.node.id === rootId);
  if (start < 0) return [];
  const base = rows[start]?.depth ?? 0;
  const end = rows.findIndex((row, index) => index > start && row.depth <= base);
  return rows
    .slice(start + 1, end < 0 ? undefined : end)
    .map((row) => ({ ...row, depth: row.depth - base - 1 }));
}

export function todayPath(nodes: readonly EditableNode[], nodeId: NodeKey): EditableNode[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const path: EditableNode[] = [];
  for (let node = byId.get(nodeId); node && path.length <= nodes.length; ) {
    path.unshift(node);
    node = node.parentId === undefined ? undefined : byId.get(node.parentId);
  }
  return path;
}

type TodayPlacement = { readonly parentId: NodeKey | null; readonly after: NodeKey | null };

export function indentPlacement(
  nodes: readonly EditableNode[],
  nodeId: NodeKey,
): TodayPlacement | undefined {
  const node = nodes.find((item) => item.id === nodeId);
  if (!node) return undefined;
  const siblings = nodes.filter((item) => item.parentId === node.parentId);
  const previous = siblings[siblings.indexOf(node) - 1];
  if (!previous) return undefined;
  const lastChild = nodes.filter((item) => item.parentId === previous.id).at(-1);
  return { parentId: previous.id, after: lastChild?.id ?? null };
}

export function outdentPlacement(
  nodes: readonly EditableNode[],
  nodeId: NodeKey,
): TodayPlacement | undefined {
  const node = nodes.find((item) => item.id === nodeId);
  const parent =
    node?.parentId === undefined ? undefined : nodes.find((item) => item.id === node.parentId);
  if (!parent) return undefined;
  return { parentId: parent.parentId ?? null, after: parent.id };
}

export function nextLine(
  nodes: readonly EditableNode[],
  node: EditableNode,
  start: number,
  end: number,
) {
  if (!node.text.trim()) return undefined;
  const before = node.text.slice(0, start).trimEnd();
  const after = node.text.slice(end).trimStart();
  const previous = nodes
    .slice(0, nodes.indexOf(node))
    .findLast((item) => item.parentId === node.parentId);
  return {
    before: before || after || node.text,
    insert: {
      text: before ? after : "",
      parentId: node.parentId,
      after: before ? node.id : (previous?.id ?? null),
      ...(node.todo ? { todo: "todo" as const } : {}),
    },
  };
}

export function nextTodayTodo(todo: EditableNode["todo"]): TodayTodoState | null {
  return todo === undefined ? "todo" : todo === "todo" ? "done" : null;
}

export function earlierTodayDates(
  pages: readonly { readonly date: string; readonly nodeCount: number }[],
  date: string,
): string[] {
  return pages
    .filter((page) => page.date < date && page.nodeCount > 0)
    .map((page) => page.date)
    .sort((a, b) => b.localeCompare(a));
}
