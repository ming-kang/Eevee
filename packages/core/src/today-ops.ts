import { randomBytes } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { DocumentReader, Tx } from "@earendil-works/pi-durable";
import {
  type Actor,
  type EditTodayRequest,
  TODAY_NODE_IDS_LIMIT,
  type TodayNode,
  type TodayPage,
  type TodaySearchMatch,
  type TodaySummary,
  type TodayTodoState,
} from "@eevee/protocol";
import { localCalendarDate } from "./date-anchor.ts";
import {
  ProjectIndexDoc,
  readProjectIndex,
  TicketsDoc,
  TodayDoc,
  type TodayPageState,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { appendEvents, type EventDraft } from "./events.ts";

type TodayHost = DocumentReader & {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
};

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SEARCH_MATCHES = 50;

export function currentTodayDate(now: Date = new Date()): string {
  return localCalendarDate(now).date;
}

export function resolveTodayDate(date: string | undefined): string {
  const value = date?.trim() || currentTodayDate();
  if (!DATE_PATTERN.test(value)) {
    throw new ProjectError("invalid_message", `Invalid date ${value}; use YYYY-MM-DD.`);
  }
  return value;
}

function copyNode(node: Readonly<TodayNode>): TodayNode {
  return { ...node };
}

function toPage(date: string, state: Readonly<TodayPageState> | undefined): TodayPage {
  return {
    date,
    nodes: state?.nodes.map(copyNode) ?? [],
    revision: state?.revision ?? 0,
    updatedAt: state?.updatedAt ?? 0,
  };
}

export function summarizeTodayPage(page: TodayPage): TodaySummary {
  return {
    date: page.date,
    revision: page.revision,
    nodeCount: page.nodes.length,
    openTodos: page.nodes.filter((node) => node.todo === "todo").length,
    updatedAt: page.updatedAt,
  };
}

export async function readTodayPage(
  reader: DocumentReader,
  date: string | undefined,
  context: Context,
): Promise<TodayPage> {
  const resolved = resolveTodayDate(date);
  return toPage(resolved, await reader.snapshot(TodayDoc, resolved, context));
}

export async function listTodaySummaries(
  reader: DocumentReader,
  context: Context,
): Promise<TodaySummary[]> {
  const dates = (await readProjectIndex(reader, context))?.todayDates ?? [];
  const pages = await Promise.all(dates.map((date) => readTodayPage(reader, date, context)));
  return pages.map(summarizeTodayPage);
}

export async function searchToday(
  reader: DocumentReader,
  input: { readonly query?: string; readonly todo?: TodayTodoState },
  context: Context,
): Promise<TodaySearchMatch[]> {
  const query = input.query?.trim().toLowerCase() ?? "";
  if (query === "" && input.todo === undefined) {
    throw new ProjectError("invalid_message", "Pass query, todo, or both to search notes.");
  }
  const dates = (await readProjectIndex(reader, context))?.todayDates ?? [];
  const matches: TodaySearchMatch[] = [];
  for (const date of dates) {
    const page = await readTodayPage(reader, date, context);
    for (const node of page.nodes) {
      if (input.todo !== undefined && node.todo !== input.todo) continue;
      if (query !== "" && !node.text.toLowerCase().includes(query)) continue;
      matches.push({ date, node });
      if (matches.length >= MAX_SEARCH_MATCHES) return matches;
    }
  }
  return matches;
}

function newNodeId(used: ReadonlySet<string>): string {
  let id: string;
  do id = `n-${randomBytes(4).toString("hex")}`;
  while (used.has(id));
  return id;
}

function childrenByParent(nodes: readonly TodayNode[]) {
  const children = new Map<string | undefined, TodayNode[]>();
  for (const node of nodes) {
    const list = children.get(node.parentId) ?? [];
    list.push(node);
    children.set(node.parentId, list);
  }
  return children;
}

function subtreeIds(nodes: readonly TodayNode[], rootId: string): Set<string> {
  const children = childrenByParent(nodes);
  const ids = new Set([rootId]);
  for (const id of ids) {
    for (const child of children.get(id) ?? []) ids.add(child.id);
  }
  return ids;
}

function requireNode(nodes: readonly TodayNode[], id: string, date: string): TodayNode {
  const node = nodes.find((item) => item.id === id);
  if (node === undefined) {
    throw new ProjectError("today_node_not_found", `Unknown note ${id} on ${date}.`);
  }
  return node;
}

function insertAt(
  date: string,
  nodes: TodayNode[],
  parentId: string | undefined,
  after: string | null | undefined,
): number {
  if (parentId !== undefined) requireNode(nodes, parentId, date);
  if (after === undefined) return nodes.length;
  if (after === null) {
    const first = nodes.findIndex((node) => node.parentId === parentId);
    return first === -1 ? nodes.length : first;
  }
  const index = nodes.findIndex((node) => node.id === after);
  if (index === -1 || nodes[index]?.parentId !== parentId) {
    throw new ProjectError("invalid_message", `Note ${after} is not a sibling under that parent.`);
  }
  return index + 1;
}

type ParsedLine = { depth: number; text: string; todo?: TodayTodoState };

export function parseOutline(text: string): ParsedLine[] {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  const indents = lines.map((line) => {
    const match = /^[\t ]*/.exec(line)?.[0] ?? "";
    return match.replaceAll("\t", "  ").length;
  });
  const base = Math.min(...indents);
  const unit = indents.map((width) => width - base).find((width) => width > 0) ?? 2;
  const parsed: ParsedLine[] = [];
  lines.forEach((line, index) => {
    let body = line.trim();
    let todo: TodayTodoState | undefined;
    const checkbox = /^[-*]\s+\[( |x|X)\]\s*/.exec(body);
    if (checkbox !== null) {
      todo = checkbox[1] === " " ? "todo" : "done";
      body = body.slice(checkbox[0].length);
    } else {
      body = body.replace(/^[-*]\s+/, "");
    }
    const previous = parsed.at(-1);
    const wanted = Math.round(((indents[index] ?? base) - base) / unit);
    const depth = previous === undefined ? 0 : Math.min(wanted, previous.depth + 1);
    parsed.push({ depth, text: body, ...(todo === undefined ? {} : { todo }) });
  });
  return parsed;
}

function ensureDateListed(index: { todayDates?: string[] }, date: string): void {
  const dates = index.todayDates ?? [];
  if (!dates.includes(date)) {
    dates.push(date);
    dates.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  }
  index.todayDates = dates;
}

export type TodayEditResult = { readonly page: TodayPage; readonly nodeIds: readonly string[] };

const MENTION_PATTERN = /@(tk-[a-z0-9]{8})\b/g;

export function ticketMentions(text: string): string[] {
  return [...new Set([...text.matchAll(MENTION_PATTERN)].map((match) => match[1] as string))];
}

type NotePatch = Pick<EditTodayRequest, "text" | "todo" | "folded" | "parentId" | "after">;

type TodayOperation =
  | { kind: "add"; lines: ParsedLine[]; patch: NotePatch }
  | { kind: "remove"; node: TodayNode; recursive: boolean }
  | { kind: "edit"; node: TodayNode; patch: NotePatch }
  | { kind: "move"; node: TodayNode; patch: NotePatch; date: string };

function todayOperation(date: string, nodes: TodayNode[], input: EditTodayRequest): TodayOperation {
  const {
    nodeId,
    singleNode,
    remove,
    recursive,
    moveToDate,
    expectedRevision: _,
    ...patch
  } = input;
  if (recursive && !remove) throw new ProjectError("invalid_message", "recursive requires remove.");
  if (nodeId === undefined) {
    if (remove) throw new ProjectError("invalid_message", "nodeId is required to remove a note.");
    if (moveToDate !== undefined || patch.folded)
      throw new ProjectError("invalid_message", "moveToDate and folded require a nodeId.");
    const text = patch.text ?? "";
    if (!text.trim()) throw new ProjectError("invalid_message", "text is required to add a note.");
    return { kind: "add", lines: singleNode ? [{ depth: 0, text }] : parseOutline(text), patch };
  }
  if (singleNode) throw new ProjectError("invalid_message", "singleNode is only for new notes.");
  const node = requireNode(nodes, nodeId, date);
  if (remove) {
    if (moveToDate !== undefined)
      throw new ProjectError("invalid_message", "Cannot combine remove and moveToDate.");
    return { kind: "remove", node, recursive: !!recursive };
  }
  const target = moveToDate === undefined ? date : resolveTodayDate(moveToDate);
  return target === date
    ? { kind: "edit", node, patch }
    : { kind: "move", node, patch, date: target };
}

function setParent(node: TodayNode, parentId: string | undefined): void {
  if (parentId === undefined) delete node.parentId;
  else node.parentId = parentId;
}

function patchNote(node: TodayNode, { text, todo, folded }: NotePatch): void {
  if (text !== undefined) node.text = text;
  if (todo === null) delete node.todo;
  else if (todo !== undefined) node.todo = todo;
  if (folded) node.folded = true;
  else if (folded === false) delete node.folded;
}

function addNotes(
  date: string,
  nodes: TodayNode[],
  lines: ParsedLine[],
  patch: NotePatch,
): TodayNode[] {
  const parentId = patch.parentId ?? undefined;
  const at = insertAt(date, nodes, parentId, patch.after);
  const stack: string[] = [];
  const used = new Set(nodes.map((node) => node.id));
  const added = lines.map(({ depth, text, todo }): TodayNode => {
    const id = newNodeId(used);
    used.add(id);
    const node: TodayNode = { id, text };
    setParent(node, depth === 0 ? parentId : stack[depth - 1]);
    const state = todo ?? (depth === 0 ? patch.todo : undefined);
    if (state) node.todo = state;
    stack[depth] = id;
    return node;
  });
  nodes.splice(at, 0, ...added);
  return added;
}

function moveNotes(
  source: TodayPageState,
  destination: TodayPageState,
  { date, node, patch }: Extract<TodayOperation, { kind: "move" }>,
): TodayNode[] {
  const parentId = patch.parentId ?? undefined;
  const at = insertAt(date, destination.nodes, parentId, patch.after);
  const ids = subtreeIds(source.nodes, node.id);
  const reserved = new Set(ids);
  const renamed = new Map<string, string>();
  for (const item of destination.nodes) reserved.add(item.id);
  for (const item of destination.nodes) {
    if (!ids.has(item.id)) continue;
    const id = newNodeId(reserved);
    reserved.add(id);
    renamed.set(item.id, id);
  }
  const moving = source.nodes.filter((item) => ids.has(item.id)).map(copyNode);
  for (const item of moving) {
    if (item.id === node.id) {
      setParent(item, parentId);
      patchNote(item, patch);
    } else if (item.parentId !== undefined) {
      item.parentId = renamed.get(item.parentId) ?? item.parentId;
    }
    item.id = renamed.get(item.id) ?? item.id;
  }
  source.nodes = source.nodes.filter((item) => !ids.has(item.id));
  destination.nodes.splice(at, 0, ...moving);
  return moving;
}

function applyTodayEdit(
  date: string,
  page: TodayPageState,
  destination: TodayPageState,
  op: TodayOperation,
): TodayNode[] {
  const { nodes } = page;
  if (op.kind === "add") return addNotes(date, nodes, op.lines, op.patch);
  if (op.kind === "move") return moveNotes(page, destination, op);
  const { node } = op;
  if (op.kind === "remove") {
    const ids = op.recursive ? subtreeIds(nodes, node.id) : new Set([node.id]);
    if (!op.recursive) {
      for (const child of nodes) if (child.parentId === node.id) setParent(child, node.parentId);
    }
    page.nodes = nodes.filter((item) => !ids.has(item.id));
    return [];
  }
  patchNote(node, op.patch);
  const { parentId, after } = op.patch;
  if (parentId !== undefined || after !== undefined) {
    const parent = parentId === undefined ? node.parentId : (parentId ?? undefined);
    if (parent !== undefined && subtreeIds(nodes, node.id).has(parent))
      throw new ProjectError("invalid_message", "A note cannot move under itself.");
    const remaining = nodes.filter((item) => item.id !== node.id);
    const at = insertAt(date, remaining, parent, after);
    setParent(node, parent);
    remaining.splice(at, 0, node);
    page.nodes = remaining;
  }
  return [node];
}

function pageChanged(
  date: string,
  page: TodayPageState,
  nodeIds: string[],
  actor: Actor,
  now: number,
): EventDraft {
  page.revision++;
  page.updatedAt = now;
  return {
    type: "today.changed",
    data: {
      date,
      revision: page.revision,
      nodeIds: nodeIds.slice(0, TODAY_NODE_IDS_LIMIT),
      actor,
      nodeCount: page.nodes.length,
      openTodos: page.nodes.filter((node) => node.todo === "todo").length,
      updatedAt: now,
    },
  };
}

export async function editToday(
  host: TodayHost,
  date: string | undefined,
  input: EditTodayRequest,
  context: Context,
  actor: Actor = "user",
): Promise<TodayEditResult> {
  const resolved = resolveTodayDate(date);
  return host.commit(async (tx) => {
    const page = await tx.doc(TodayDoc, resolved, null);
    if (input.expectedRevision !== undefined && input.expectedRevision !== page.revision) {
      throw new ProjectError(
        "revision_conflict",
        `Today ${resolved} changed since revision ${input.expectedRevision}; current revision is ${page.revision}.`,
        { currentRevision: page.revision, current: toPage(resolved, page) },
      );
    }
    const op = todayOperation(resolved, page.nodes, input);
    const targetDate = op.kind === "move" ? op.date : resolved;
    const target = op.kind === "move" ? await tx.doc(TodayDoc, op.date, null) : page;
    const previous = new Set(op.kind === "edit" ? ticketMentions(op.node.text) : []);
    const changed = applyTodayEdit(resolved, page, target, op);
    const nodeIds = op.kind === "remove" ? [op.node.id] : changed.map((node) => node.id);
    const now = Date.now();
    const drafts: EventDraft[] = [];
    if (op.kind === "move") drafts.push(pageChanged(resolved, page, [], actor, now));
    drafts.push(pageChanged(targetDate, target, nodeIds, actor, now));
    if (op.kind === "move" || op.kind === "add")
      ensureDateListed(await tx.doc(ProjectIndexDoc), targetDate);
    let known: Set<string> | undefined;
    for (const node of changed) {
      for (const ticketId of ticketMentions(node.text)) {
        if (previous.has(ticketId)) continue;
        known ??= new Set((await tx.doc(TicketsDoc)).tickets.map((ticket) => ticket.id));
        if (known.has(ticketId))
          drafts.push({
            type: "ticket.mentioned",
            ticketId,
            data: { date: targetDate, nodeId: node.id },
          });
      }
    }
    await appendEvents(tx, drafts);
    return { page: toPage(targetDate, target), nodeIds };
  }, context);
}

export function formatTodayOutline(
  page: TodayPage,
  options: { readonly nodeId?: string; readonly depth?: number } = {},
): string {
  const children = childrenByParent(page.nodes);
  const lines: string[] = [];
  const maxDepth = options.depth ?? Number.POSITIVE_INFINITY;
  const visit = (node: TodayNode, depth: number) => {
    const box = node.todo === undefined ? "" : node.todo === "done" ? "[x] " : "[ ] ";
    const below = children.get(node.id) ?? [];
    const hidden = below.length > 0 && depth + 1 > maxDepth ? ` (+${below.length} below)` : "";
    lines.push(`${"  ".repeat(depth)}- ${box}${node.text} {${node.id}}${hidden}`);
    if (depth + 1 > maxDepth) return;
    for (const child of below) visit(child, depth + 1);
  };
  if (options.nodeId !== undefined) {
    visit(requireNode(page.nodes, options.nodeId, page.date), 0);
  } else {
    for (const node of children.get(undefined) ?? []) visit(node, 0);
  }
  return lines.join("\n");
}

export async function markRouterTodayRead(
  host: TodayHost,
  page: TodayPage,
  context: Context,
): Promise<void> {
  if (page.date !== currentTodayDate()) return;
  await host.commit(async (tx) => {
    const index = await tx.doc(ProjectIndexDoc);
    index.routerTodayRead = { date: page.date, revision: page.revision };
  }, context);
}

export async function routerTodayLine(reader: DocumentReader, context: Context): Promise<string> {
  const date = currentTodayDate();
  const [page, index] = await Promise.all([
    readTodayPage(reader, date, context),
    readProjectIndex(reader, context),
  ]);
  const summary = summarizeTodayPage(page);
  const read = index?.routerTodayRead;
  const changed =
    summary.revision > 0 && (read?.date !== date || read.revision !== summary.revision);
  return (
    `Today (${date}): ${summary.nodeCount} note${summary.nodeCount === 1 ? "" : "s"}, ` +
    `${summary.openTodos} open to-do${summary.openTodos === 1 ? "" : "s"}` +
    (changed ? "; changed since you last read it." : ".")
  );
}
