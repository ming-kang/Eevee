import { formatEeveeRef, type NoteTodo, type TicketId, ticketMentions } from "@eevee/protocol";
import { plainText } from "./markdown-text.ts";
import type { EditableNode, NodeKey } from "./note-editor.ts";

type NoteRow = {
  readonly node: EditableNode;
  readonly depth: number;
  readonly childCount: number;
};

export function noteTitle(markdown: string) {
  const first =
    markdown
      .trimStart()
      .slice(0, 512)
      .split(/[\r\n]/, 1)[0] ?? "";
  const label = plainText(first) || first.trim();
  const chars = [...label];
  return chars.length > 72 ? `${chars.slice(0, 72).join("")}…` : label;
}

export function messageNote(message: { entryId: number; text: string }, mode: "link" | "copy") {
  if (mode === "copy") return message.text;
  const href = formatEeveeRef({ kind: "message", entryId: message.entryId });
  const label = noteTitle(message.text).replace(/[\\[\]<>]/g, "\\$&");
  return `[${label || `m-${message.entryId}`}](${href})`;
}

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

function rowsBelow(nodes: readonly EditableNode[], parentId?: NodeKey, expand = false): NoteRow[] {
  const children = new Map<NodeKey | undefined, EditableNode[]>();
  for (const node of nodes) {
    const list = children.get(node.parentId) ?? [];
    list.push(node);
    children.set(node.parentId, list);
  }
  const rows: NoteRow[] = [];
  const visit = (node: EditableNode, depth: number) => {
    const below = children.get(node.id) ?? [];
    rows.push({ node, depth, childCount: below.length });
    if (!expand && node.folded) return;
    for (const child of below) visit(child, depth + 1);
  };
  for (const node of children.get(parentId) ?? []) visit(node, 0);
  return rows;
}

export function linkedNoteParts<T extends { readonly id: TicketId }>(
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

export function noteTextConflict(
  base: string,
  draft: string,
  incoming: string,
): "adopt" | "conflict" | "same" {
  if (incoming === base) return "same";
  if (draft === base || draft === incoming) return "adopt";
  return "conflict";
}

export function noteRows(nodes: readonly EditableNode[]): NoteRow[] {
  return rowsBelow(nodes);
}

export function noteSubtreeRows(nodes: readonly EditableNode[], rootId: NodeKey): NoteRow[] {
  return rowsBelow(nodes, rootId);
}

export function noteExcerpt(nodes: readonly EditableNode[], id: NodeKey): string {
  const root = nodes.find((node) => node.id === id);
  if (!root) return "";
  const rows = rowsBelow(nodes, id, true);
  if (!rows.length) return root.text;
  return [
    root.text,
    ...rows.map(({ node, depth }) => {
      const indent = "  ".repeat(depth);
      return `${indent}- ${node.text.replaceAll("\n", `\n${indent}  `)}`;
    }),
  ].join("\n");
}

export function notePath(nodes: readonly EditableNode[], nodeId: NodeKey): EditableNode[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const path: EditableNode[] = [];
  for (let node = byId.get(nodeId); node && path.length <= nodes.length; ) {
    path.unshift(node);
    node = node.parentId === undefined ? undefined : byId.get(node.parentId);
  }
  return path;
}

type NotePlacement = { readonly parentId: NodeKey | null; readonly after: NodeKey | null };

export function indentPlacement(
  nodes: readonly EditableNode[],
  nodeId: NodeKey,
): NotePlacement | undefined {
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
): NotePlacement | undefined {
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

export function nextNoteTodo(todo: EditableNode["todo"]): NoteTodo | null {
  return todo === undefined ? "todo" : todo === "todo" ? "done" : null;
}
