import { randomBytes } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { DocumentReader, Tx } from "@earendil-works/pi-durable";
import {
  type Actor,
  type ConvertTodayNodeRequest,
  type EditTodayRequest,
  type Ticket,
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
import { createTicketInTx } from "./ticket-ops.ts";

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
  return {
    id: node.id,
    ...(node.parentId === undefined ? {} : { parentId: node.parentId }),
    text: node.text,
    ...(node.todo === undefined ? {} : { todo: node.todo }),
    ...(node.folded === undefined ? {} : { folded: node.folded }),
  };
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

function newNodeId(nodes: readonly TodayNode[]): string {
  let id: string;
  do id = `n-${randomBytes(4).toString("hex")}`;
  while (nodes.some((node) => node.id === id));
  return id;
}

function subtreeIds(nodes: readonly TodayNode[], rootId: string): Set<string> {
  const ids = new Set([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const node of nodes) {
      if (node.parentId !== undefined && ids.has(node.parentId) && !ids.has(node.id)) {
        ids.add(node.id);
        grew = true;
      }
    }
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
  nodes: TodayNode[],
  parentId: string | undefined,
  after: string | null | undefined,
): number {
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

function touch(page: TodayPageState, now: number): void {
  page.revision += 1;
  page.updatedAt = now;
}

export type TodayEditResult = { readonly page: TodayPage; readonly nodeIds: readonly string[] };

const MENTION_PATTERN = /@(tk-[a-z0-9]{8})\b/g;

export function ticketMentions(text: string): string[] {
  return [...new Set([...text.matchAll(MENTION_PATTERN)].map((match) => match[1] as string))];
}

function mentionsByNode(nodes: readonly TodayNode[]): Map<string, Set<string>> {
  return new Map(nodes.map((node) => [node.id, new Set(ticketMentions(node.text))]));
}

type TouchedPage = {
  readonly date: string;
  readonly page: TodayPageState;
  readonly before: Map<string, Set<string>>;
  readonly nodeIds: readonly string[];
};

async function todayEventsInTx(tx: Tx, pages: readonly TouchedPage[], actor: Actor): Promise<void> {
  const { tickets } = await tx.doc(TicketsDoc);
  const known = new Set(tickets.map((ticket) => ticket.id));
  const drafts: EventDraft[] = [];
  for (const { date, page, before, nodeIds } of pages) {
    drafts.push({
      type: "today.changed",
      data: {
        date,
        revision: page.revision,
        nodeIds: nodeIds.slice(0, TODAY_NODE_IDS_LIMIT),
        actor,
        nodeCount: page.nodes.length,
        openTodos: page.nodes.filter((node) => node.todo === "todo").length,
        updatedAt: page.updatedAt,
      },
    });
    const seen = new Set<string>();
    for (const node of page.nodes) {
      const previous = before.get(node.id) ?? new Set<string>();
      for (const ticketId of ticketMentions(node.text)) {
        const key = `${ticketId}:${node.id}`;
        if (previous.has(ticketId) || !known.has(ticketId) || seen.has(key)) continue;
        seen.add(key);
        drafts.push({ type: "ticket.mentioned", ticketId, data: { date, nodeId: node.id } });
      }
    }
  }
  await appendEvents(tx, drafts);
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
    const before = mentionsByNode(page.nodes);
    const result = await applyTodayEdit(tx, page, resolved, input);
    const touched: TouchedPage[] = [
      {
        date: resolved,
        page,
        before,
        nodeIds: result.page.date === resolved ? result.nodeIds : [],
      },
    ];
    if (result.page.date !== resolved) {
      const destination = await tx.doc(TodayDoc, result.page.date, null);
      touched.push({
        date: result.page.date,
        page: destination,
        before: new Map(),
        nodeIds: result.nodeIds,
      });
    }
    await todayEventsInTx(tx, touched, actor);
    return result;
  }, context);
}

async function applyTodayEdit(
  tx: Tx,
  page: TodayPageState,
  resolved: string,
  input: EditTodayRequest,
): Promise<TodayEditResult> {
  if (input.expectedRevision !== undefined && input.expectedRevision !== page.revision) {
    throw new ProjectError(
      "revision_conflict",
      `Notes for ${resolved} changed since revision ${input.expectedRevision}; current revision is ${page.revision}.`,
      { currentRevision: page.revision, current: toPage(resolved, page) },
    );
  }
  const index = await tx.doc(ProjectIndexDoc);
  const now = Date.now();
  const parentId = input.parentId === null ? undefined : input.parentId;
  if (parentId !== undefined) requireNode(page.nodes, parentId, resolved);
  const touched: string[] = [];

  if (input.nodeId === undefined) {
    if (input.remove === true) {
      throw new ProjectError("invalid_message", "nodeId is required to remove a note.");
    }
    const text = input.text ?? "";
    if (text.trim() === "") {
      throw new ProjectError("invalid_message", "text is required to add a note.");
    }
    const parsed = parseOutline(text);
    const added: TodayNode[] = [];
    const stack: string[] = [];
    for (const line of parsed) {
      const id = newNodeId([...page.nodes, ...added]);
      stack.length = line.depth;
      const parent = line.depth === 0 ? parentId : stack[line.depth - 1];
      const todo =
        line.todo ??
        (parsed.length === 1 && input.todo !== undefined && input.todo !== null
          ? input.todo
          : undefined);
      added.push({
        id,
        ...(parent === undefined ? {} : { parentId: parent }),
        text: line.text,
        ...(todo === undefined ? {} : { todo }),
      });
      stack.push(id);
    }
    const at = insertAt(page.nodes, parentId, input.after);
    page.nodes.splice(at, 0, ...added);
    touched.push(...added.map((node) => node.id));
    touch(page, now);
    ensureDateListed(index, resolved);
    return { page: toPage(resolved, page), nodeIds: touched };
  }

  const node = requireNode(page.nodes, input.nodeId, resolved);
  if (input.remove === true) {
    if (input.recursive === true) {
      const ids = subtreeIds(page.nodes, node.id);
      page.nodes = page.nodes.filter((item) => !ids.has(item.id));
    } else {
      for (const child of page.nodes) {
        if (child.parentId === node.id) {
          if (node.parentId === undefined) delete child.parentId;
          else child.parentId = node.parentId;
        }
      }
      page.nodes = page.nodes.filter((item) => item.id !== node.id);
    }
    touch(page, now);
    return { page: toPage(resolved, page), nodeIds: [node.id] };
  }

  if (input.moveToDate !== undefined && input.moveToDate !== resolved) {
    const target = resolveTodayDate(input.moveToDate);
    const destination = await tx.doc(TodayDoc, target, null);
    const ids = subtreeIds(page.nodes, node.id);
    const moving = page.nodes.filter((item) => ids.has(item.id)).map(copyNode);
    page.nodes = page.nodes.filter((item) => !ids.has(item.id));
    const top = moving.find((item) => item.id === node.id);
    if (top !== undefined) {
      if (parentId === undefined) delete top.parentId;
      else top.parentId = parentId;
      if (input.text !== undefined) top.text = input.text;
      if (input.todo !== undefined) {
        if (input.todo === null) delete top.todo;
        else top.todo = input.todo;
      }
    }
    if (parentId !== undefined) requireNode(destination.nodes, parentId, target);
    for (const item of moving) {
      if (destination.nodes.some((existing) => existing.id === item.id)) {
        const fresh = newNodeId([...destination.nodes, ...moving]);
        for (const child of moving) if (child.parentId === item.id) child.parentId = fresh;
        item.id = fresh;
      }
    }
    destination.nodes.splice(insertAt(destination.nodes, parentId, input.after), 0, ...moving);
    touch(page, now);
    touch(destination, now);
    ensureDateListed(index, target);
    return { page: toPage(target, destination), nodeIds: moving.map((item) => item.id) };
  }

  if (input.text !== undefined) node.text = input.text;
  if (input.todo !== undefined) {
    if (input.todo === null) delete node.todo;
    else node.todo = input.todo;
  }
  if (input.folded !== undefined) {
    if (input.folded) node.folded = true;
    else delete node.folded;
  }
  if (input.parentId !== undefined || input.after !== undefined) {
    const nextParent = input.parentId === undefined ? node.parentId : parentId;
    if (nextParent !== undefined && subtreeIds(page.nodes, node.id).has(nextParent)) {
      throw new ProjectError("invalid_message", "A note cannot move under itself.");
    }
    const from = page.nodes.indexOf(node);
    page.nodes.splice(from, 1);
    if (nextParent === undefined) delete node.parentId;
    else node.parentId = nextParent;
    page.nodes.splice(insertAt(page.nodes, nextParent, input.after), 0, node);
  }
  touch(page, now);
  ensureDateListed(index, resolved);
  return { page: toPage(resolved, page), nodeIds: [node.id] };
}

export function formatTodayOutline(
  page: TodayPage,
  options: { readonly nodeId?: string; readonly depth?: number } = {},
): string {
  const children = new Map<string | undefined, TodayNode[]>();
  for (const node of page.nodes) {
    const list = children.get(node.parentId) ?? [];
    list.push(node);
    children.set(node.parentId, list);
  }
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

function outlineBody(nodes: readonly TodayNode[], rootId: string): string {
  const lines: string[] = [];
  const visit = (parentId: string, depth: number) => {
    for (const node of nodes) {
      if (node.parentId !== parentId) continue;
      const box = node.todo === undefined ? "" : node.todo === "done" ? "[x] " : "[ ] ";
      lines.push(`${"  ".repeat(depth)}- ${box}${node.text}`);
      visit(node.id, depth + 1);
    }
  };
  visit(rootId, 0);
  return lines.join("\n");
}

export type TodayConvertResult = { readonly page: TodayPage; readonly ticket: Ticket };

export async function convertTodayNode(
  host: TodayHost,
  date: string | undefined,
  input: ConvertTodayNodeRequest,
  context: Context,
  actor: Actor = "user",
): Promise<TodayConvertResult> {
  const resolved = resolveTodayDate(date);
  return host.commit(async (tx) => {
    const page = await tx.doc(TodayDoc, resolved, null);
    if (input.expectedRevision !== undefined && input.expectedRevision !== page.revision) {
      throw new ProjectError(
        "revision_conflict",
        `Notes for ${resolved} changed since revision ${input.expectedRevision}; current revision is ${page.revision}.`,
        { currentRevision: page.revision, current: toPage(resolved, page) },
      );
    }
    const node = requireNode(page.nodes, input.nodeId, resolved);
    const title = node.text.replace(MENTION_PATTERN, "").trim();
    if (title === "") {
      throw new ProjectError("invalid_message", "Write the note first, then convert it.");
    }
    const before = mentionsByNode(page.nodes);
    const ticket = await createTicketInTx(tx, {
      title,
      body: outlineBody(page.nodes, node.id),
    });
    const ids = subtreeIds(page.nodes, node.id);
    const mention = `@${ticket.id}`;
    page.nodes = page.nodes
      .filter((item) => item.id === node.id || !ids.has(item.id))
      .map((item) => (item.id === node.id ? { ...item, text: mention } : item));
    touch(page, Date.now());
    ensureDateListed(await tx.doc(ProjectIndexDoc), resolved);
    await todayEventsInTx(tx, [{ date: resolved, page, before, nodeIds: [node.id] }], actor);
    return { page: toPage(resolved, page), ticket };
  }, context);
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
