import type { TodayNode, TodayTodoState } from "@eevee/protocol";

type TodayRow = {
  readonly node: TodayNode;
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

export function todayRows(nodes: readonly TodayNode[]): TodayRow[] {
  const children = new Map<string | undefined, TodayNode[]>();
  for (const node of nodes) {
    const list = children.get(node.parentId) ?? [];
    list.push(node);
    children.set(node.parentId, list);
  }
  const rows: TodayRow[] = [];
  const visit = (node: TodayNode, depth: number) => {
    const below = children.get(node.id) ?? [];
    rows.push({ node, depth, childCount: below.length });
    if (node.folded) return;
    for (const child of below) visit(child, depth + 1);
  };
  for (const node of children.get(undefined) ?? []) visit(node, 0);
  return rows;
}

const MENTION_PATTERN = /@(tk-[a-z0-9]{8})\b/g;

export function todayMentions(text: string): string[] {
  return [...new Set(Array.from(text.matchAll(MENTION_PATTERN), (match) => match[1] as string))];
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

export function todaySubtreeRows(nodes: readonly TodayNode[], rootId: string): TodayRow[] {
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

export function todayPath(nodes: readonly TodayNode[], nodeId: string): TodayNode[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const path: TodayNode[] = [];
  for (let node = byId.get(nodeId); node && path.length <= nodes.length; ) {
    path.unshift(node);
    node = node.parentId === undefined ? undefined : byId.get(node.parentId);
  }
  return path;
}

type TodayPlacement = { readonly parentId: string | null; readonly after: string | null };

export function indentPlacement(
  nodes: readonly TodayNode[],
  nodeId: string,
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
  nodes: readonly TodayNode[],
  nodeId: string,
): TodayPlacement | undefined {
  const node = nodes.find((item) => item.id === nodeId);
  const parent =
    node?.parentId === undefined ? undefined : nodes.find((item) => item.id === node.parentId);
  if (!parent) return undefined;
  return { parentId: parent.parentId ?? null, after: parent.id };
}

export function nextTodayTodo(todo: TodayNode["todo"]): TodayTodoState | null {
  return todo === undefined ? "todo" : todo === "todo" ? "done" : null;
}

export function linkedTodayTicket<T extends { readonly id: string }>(
  text: string,
  tickets: readonly T[],
): T | undefined {
  if (!text.startsWith("@")) return undefined;
  const [id] = todayMentions(text);
  return id !== undefined && text === `@${id}`
    ? tickets.find((ticket) => ticket.id === id)
    : undefined;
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
