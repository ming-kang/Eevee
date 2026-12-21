import type { ToolDiagnostic } from "@earendil-works/pi-durable";
import type { ReadToolInput } from "@earendil-works/pi-durable/tools";
import { DEFAULT_MAX_BYTES, truncateHead, utf8HeadClip } from "@eevee/agent";
import { parseEeveeRef } from "@eevee/protocol";
import { eventText, type RouterHistoryIndex } from "./records.ts";
import { boundary } from "./text.ts";

const PAGE_CHARS = 16_000;

type History = Pick<RouterHistoryIndex, "position" | "countBefore" | "read">;

export function routerMessage(index: History, entryId: number) {
  const at = index.countBefore(entryId);
  const [event] = index.read(at, at + 1);
  if (event?.entryId !== entryId || (event.source !== "user" && event.source !== "assistant"))
    throw new Error("No such Router message.");
  return event;
}

export function readRange(index: History, range: string, around: number, offset: number): string {
  const address = range.trim();
  const ref = parseEeveeRef(address);
  const message = ref?.kind === "message" ? routerMessage(index, ref.entryId) : undefined;
  const match = /^(\d+)(?:\.\.(\d+))?$/.exec(address);
  if (!message && !match)
    throw new Error("Provide a message URI, event number or range like 40..51.");
  const first = message?.id ?? Number(match?.[1]);
  const last = Number(match?.[2] ?? first);
  const count = index.position().count;
  if (last < first || last >= count) throw new Error("No such event range.");
  const start = Math.max(0, first - around);
  const end = Math.min(count, last + 1 + around);
  const lines: string[] = [];
  let remaining = PAGE_CHARS;
  const single = message && around === 0;
  const events = single ? [message] : index.read(start, Math.min(end, start + 64));
  for (const event of events) {
    const original = eventText(event);
    const from = event.id === start ? boundary(original, offset) : 0;
    const text = original.slice(from);
    if (text.length > remaining) {
      const next = single ? address : `${event.id}..${end - 1}`;
      if (lines.length) return `${lines.join("\n\n")}\n[Continue with range=${next}]`;
      const length = boundary(text, remaining);
      return `${text.slice(0, length)}\n[Continue with range=${next} offset=${from + length}]`;
    }
    lines.push(text);
    remaining -= text.length + 2;
  }
  if (start + lines.length < end)
    lines.push(`[Continue with range=${start + lines.length}..${end - 1}]`);
  return lines.join("\n\n");
}

export function messageLines(text: string, { path, offset = 1, limit }: ReadToolInput) {
  const lines = text.split("\n");
  const start = Math.max(0, Math.trunc(offset) - 1);
  if (start >= lines.length)
    throw new Error(`Offset beyond end of message (${lines.length} lines).`);
  const selected = lines.slice(start, limit === undefined ? undefined : start + Math.max(0, limit));
  const page = truncateHead(selected.join("\n"));
  const diagnostics: ToolDiagnostic[] = [];
  let content = page.content;
  if (page.outputLines === 0 && page.truncated) {
    content = utf8HeadClip(selected[0] ?? "", DEFAULT_MAX_BYTES);
    diagnostics.push({
      severity: "warn",
      code: "truncated",
      message: `Line too long. Use history read with range=${path} for character pagination.`,
    });
  } else if (start + selected.length < lines.length || page.truncated) {
    diagnostics.push({
      severity: "info",
      code: "truncated",
      message: `Continue with offset=${start + Math.min(page.outputLines, selected.length) + 1}.`,
    });
  }
  return {
    output: [{ type: "text" as const, text: content }],
    structuredOutput: content,
    diagnostics,
  };
}
