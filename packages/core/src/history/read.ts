import {
  type Cursor,
  type EntryId,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { type HistoryToolDetails, isHistoryMessage } from "@eevee/protocol";
import { ProjectError } from "../errors.ts";
import { historyResultRow } from "./excerpt.ts";
import type { MarksState } from "./marks.ts";
import { projectExchanges } from "./projection.ts";
import { eventText, type RouterHistoryEvent, type RouterHistoryIndex } from "./records.ts";
import { boundary } from "./text.ts";

const PAGE_CHARS = 16_000;
const PAGE_EVENTS = 64;
const NEIGHBOR_CHARS = 240;
const SCAN_LIMIT = 128;

type History = Pick<RouterHistoryIndex, "byEntry">;
type Block = { entryId: number; text: string; events: readonly Omit<RouterHistoryEvent, "id">[] };

export function routerMessage(index: History, entryId: number) {
  const event = index.byEntry(entryId).find(isHistoryMessage);
  if (!event)
    throw new ProjectError("invalid_request", `No such Router message: eevee:m-${entryId}.`);
  return event;
}

function parseRange(range: string): [number, number] {
  const ids = range
    .trim()
    .split("..")
    .map((address) => Number(/^(?:(?:eevee:)?m-|#)?(\d+)$/i.exec(address.trim())?.[1]));
  const [first = Number.NaN, last = first] = ids;
  if (ids.length > 2 || !Number.isSafeInteger(first) || !Number.isSafeInteger(last))
    throw new Error("Provide a message such as m-42 or a range such as m-40..m-51.");
  if (last < first) throw new Error("The range must start at its earliest message.");
  return [first, last];
}

function blockFor(events: readonly Omit<RouterHistoryEvent, "id">[]): Block | undefined {
  const first = events[0];
  if (!first) return;
  return {
    entryId: first.entryId,
    events,
    text: events.map((event) => eventText({ ...event, id: 0 })).join("\n\n"),
  };
}

type Reader = Pick<Tx, "scanEntries">;

async function rangeBlocks(
  tx: Reader,
  state: MarksState,
  minEntryId: number | undefined,
  maxEntryId: number | undefined,
  order: "ascending" | "descending",
  maxBlocks: number,
): Promise<Block[]> {
  if (maxBlocks <= 0) return [];
  if (minEntryId !== undefined && minEntryId < 1) minEntryId = 1;
  if (maxEntryId !== undefined && maxEntryId < 1) return [];
  const blocks: Block[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(
      {
        conversationId: ROOT_CONVERSATION_ID,
        order,
        ...(minEntryId !== undefined ? { minEntryId: minEntryId as EntryId } : {}),
        ...(maxEntryId !== undefined ? { maxEntryId: maxEntryId as EntryId } : {}),
      },
      SCAN_LIMIT,
      cursor,
    );
    for (const entry of page.items) {
      if (entry.id <= state.resetFrom) continue;
      const block = blockFor(projectExchanges(entry));
      if (block) blocks.push(block);
      if (blocks.length >= maxBlocks) break;
    }
    if (blocks.length >= maxBlocks) break;
    cursor = page.next;
  } while (cursor !== undefined);
  return order === "descending" ? blocks.toReversed() : blocks;
}

function clipBlock(block: Block, start: number, end: number) {
  if (!start && end >= block.text.length) return;
  let offset = 0;
  block.events = block.events.flatMap((event) => {
    const from = offset;
    const to = from + eventText({ ...event, id: 0 }).length;
    offset = to + 2;
    if (from >= end || to <= start) return [];
    const body = to - event.text.length;
    return [{ ...event, text: block.text.slice(Math.max(start, body), Math.min(end, to)) }];
  });
  block.text = block.text.slice(start, end);
}

function shorten(block: Block) {
  const end = boundary(block.text, NEIGHBOR_CHARS);
  const hidden = block.text.length - end;
  if (hidden > 0) {
    clipBlock(block, 0, end);
    block.text += `… [+${hidden} characters: range=m-${block.entryId}]`;
  }
}

function shortenNeighbors(before: Block[], after: Block[], budget: number) {
  const size = (blocks: Block[]) => blocks.reduce((sum, { text }) => sum + text.length + 2, 0);
  const farthestFirst = [
    ...before.map((block, i) => ({ block, distance: before.length - i })),
    ...after.map((block, i) => ({ block, distance: i + 1 })),
  ].sort((a, b) => b.distance - a.distance);
  for (const { block } of farthestFirst) {
    if (size(before) + size(after) <= budget) break;
    shorten(block);
  }
}

function readPage(blocks: Block[], more = "") {
  const events = blocks.flatMap((block) => block.events);
  const details: HistoryToolDetails = {
    kind: "history",
    rows: events.slice(0, PAGE_EVENTS).map((event) => historyResultRow(event)),
    ...(events.length > PAGE_EVENTS && { truncated: true }),
  };
  return { text: blocks.map((block) => block.text).join("\n\n") + more, details };
}

export async function readRange(
  tx: Reader,
  state: MarksState,
  range: string,
  around: number,
  offset: number,
) {
  const [first, last] = parseRange(range);
  const collected = await rangeBlocks(tx, state, first, last, "ascending", PAGE_EVENTS + 1);
  if (collected.length === 0) {
    const [before, after] = await Promise.all([
      rangeBlocks(tx, state, undefined, first - 1, "descending", 1),
      rangeBlocks(tx, state, first, undefined, "ascending", 1),
    ]);
    const nearby = [...before, ...after];
    const nearest = nearby.map(({ entryId }) => `m-${entryId}`).join(" and ");
    throw new Error(`Nothing at ${range.trim()}.${nearest && ` Nearest: ${nearest}.`}`);
  }
  const hasMore = collected.length > PAGE_EVENTS;
  const blocks = collected.slice(0, PAGE_EVENTS);
  const unread = hasMore && blocks.length > 1 ? blocks.pop() : undefined;
  const from = (entryId: number) => (entryId === last ? `m-${last}` : `m-${entryId}..m-${last}`);
  let remaining = PAGE_CHARS;
  for (const [i, block] of blocks.entries()) {
    const skip = i === 0 ? boundary(block.text, offset) : 0;
    const text = block.text.slice(skip);
    if (text.length > remaining) {
      if (i) return readPage(blocks.slice(0, i), `\n[Continue with range=${from(block.entryId)}]`);
      const length = boundary(text, remaining);
      clipBlock(block, skip, skip + length);
      return readPage(
        [block],
        `\n[Continue with range=${from(block.entryId)} offset=${skip + length}]`,
      );
    }
    clipBlock(block, skip, block.text.length);
    remaining -= text.length + 2;
  }
  if (unread) return readPage(blocks, `\n[Continue with range=${from(unread.entryId)}]`);
  const [before, after] = await Promise.all([
    rangeBlocks(tx, state, undefined, first - 1, "descending", around),
    rangeBlocks(tx, state, last + 1, undefined, "ascending", around),
  ]);
  shortenNeighbors(before, after, remaining);
  return readPage([...before, ...blocks, ...after]);
}
