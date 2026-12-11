import type { TodayNode } from "@eevee/protocol";

export type TodayRow = {
  readonly node: TodayNode;
  readonly depth: number;
  readonly childCount: number;
};

export function localTodayDate(now: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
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

export function openTodoCount(nodes: readonly TodayNode[]): number {
  return nodes.filter((node) => node.todo === "todo").length;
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
