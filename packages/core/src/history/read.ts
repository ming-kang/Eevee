import { isHistoryMessage } from "@eevee/protocol";
import { ProjectError } from "../errors.ts";
import { eventText, type RouterHistoryEvent, type RouterHistoryIndex } from "./records.ts";
import { boundary } from "./text.ts";

const PAGE_CHARS = 16_000;
const PAGE_EVENTS = 64;
const NEIGHBOR_CHARS = 240;

type History = Pick<RouterHistoryIndex, "position" | "countBefore" | "read">;
type Block = { entryId: number; text: string };

export function routerMessage(index: History, entryId: number) {
  const at = index.countBefore(entryId);
  const [event] = index.read(at, at + 1);
  if (event?.entryId !== entryId || !isHistoryMessage(event))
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

function toBlocks(events: readonly RouterHistoryEvent[]): Block[] {
  const blocks: Block[] = [];
  for (const event of events) {
    const block = blocks.at(-1);
    if (block?.entryId === event.entryId) block.text += `\n\n${eventText(event)}`;
    else blocks.push({ entryId: event.entryId, text: eventText(event) });
  }
  return blocks;
}

function shorten(block: Block) {
  const end = boundary(block.text, NEIGHBOR_CHARS);
  if (end < block.text.length)
    block.text = `${block.text.slice(0, end)}… [+${block.text.length - end} characters: range=m-${block.entryId}]`;
}

function withNeighbors(before: Block[], target: string[], after: Block[], budget: number): string {
  const size = (blocks: Block[]) => blocks.reduce((sum, { text }) => sum + text.length + 2, 0);
  const farthestFirst = [
    ...before.map((block, i) => ({ block, distance: before.length - i })),
    ...after.map((block, i) => ({ block, distance: i + 1 })),
  ].sort((a, b) => b.distance - a.distance);
  for (const { block } of farthestFirst) {
    if (size(before) + size(after) <= budget) break;
    shorten(block);
  }
  const text = (blocks: Block[]) => blocks.map((block) => block.text);
  return [...text(before), ...target, ...text(after)].join("\n\n");
}

export function readRange(index: History, range: string, around: number, offset: number): string {
  const [first, last] = parseRange(range);
  const start = index.countBefore(first);
  const end = index.countBefore(last + 1);
  if (start === end) {
    const nearby = toBlocks(index.read(Math.max(0, start - 1), start + 1));
    const nearest = nearby.map(({ entryId }) => `m-${entryId}`).join(" and ");
    throw new Error(`Nothing at ${range.trim()}.${nearest && ` Nearest: ${nearest}.`}`);
  }
  const blocks = toBlocks(index.read(start, Math.min(end, start + PAGE_EVENTS)));
  const unread = end > start + PAGE_EVENTS && blocks.length > 1 ? blocks.pop() : undefined;
  const from = (entryId: number) => (entryId === last ? `m-${last}` : `m-${entryId}..m-${last}`);
  const lines: string[] = [];
  let remaining = PAGE_CHARS;
  for (const [i, block] of blocks.entries()) {
    const skip = i === 0 ? boundary(block.text, offset) : 0;
    const text = block.text.slice(skip);
    if (text.length > remaining) {
      if (lines.length)
        return `${lines.join("\n\n")}\n[Continue with range=${from(block.entryId)}]`;
      const length = boundary(text, remaining);
      return `${text.slice(0, length)}\n[Continue with range=${from(block.entryId)} offset=${skip + length}]`;
    }
    lines.push(text);
    remaining -= text.length + 2;
  }
  if (unread) return `${lines.join("\n\n")}\n[Continue with range=${from(unread.entryId)}]`;
  const before = toBlocks(index.read(Math.max(0, start - around), start));
  const after = toBlocks(index.read(end, end + around));
  return withNeighbors(before, lines, after, remaining);
}
