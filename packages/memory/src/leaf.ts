import type { Message } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";

export const MEMORY_TOOL = "memory";

const LOOKUPS: ReadonlySet<string> = new Set([MEMORY_TOOL, "search", "zoom"]);
const EXCLUDED_STOP_REASONS: ReadonlySet<string> = new Set(["aborted", "error", "deferred"]);
const CALL_MARK = "→ ";
const CALL_VALUE_CHARS = 120;
const CALL_TEXT_CHARS = 240;

export type LeafKind = "user" | "assistant" | "tool";

export type LeafDraft = {
  readonly entry: number;
  readonly kind: LeafKind;
  readonly text: string;
  readonly at: number;
};

export type Leaf = LeafDraft & {
  readonly index: number;
};

const KINDS: Record<Exclude<Message["role"], "system">, LeafKind> = {
  user: "user",
  assistant: "assistant",
  toolResult: "tool",
};

export function leafOf(entry: EntryRecord): LeafDraft | undefined {
  if (entry.head !== undefined || entry.kind === "eevee.date-anchor") return undefined;
  const messages = (entry.model ?? []).filter(
    (message): message is Exclude<Message, { role: "system" }> =>
      message.role !== "system" &&
      !(message.role === "assistant" && EXCLUDED_STOP_REASONS.has(message.stopReason)),
  );
  const first = messages[0];
  if (first === undefined) return undefined;
  const text = messages.map(textOf).filter(Boolean).join("\n").trim();
  if (text === "") return undefined;
  return { entry: entry.id, kind: KINDS[first.role], text, at: first.timestamp };
}

export const sourceOf = (leaf: Pick<Leaf, "kind" | "text">): string => `${leaf.kind}: ${leaf.text}`;

export function proseOf(leaf: Pick<Leaf, "kind" | "text">): string {
  if (leaf.kind === "tool") return "";
  return leaf.text
    .split("\n")
    .filter((line) => !line.startsWith(CALL_MARK))
    .join("\n");
}

function textOf(message: Exclude<Message, { role: "system" }>): string {
  switch (message.role) {
    case "user":
      return typeof message.content === "string"
        ? message.content
        : message.content.map((part) => (part.type === "text" ? part.text : "[image]")).join("\n");
    case "assistant":
      return message.content
        .map((part) => {
          if (part.type === "text") return part.text;
          if (part.type !== "toolCall" || LOOKUPS.has(part.name)) return "";
          return `${CALL_MARK}${describeCall(part.name, part.arguments)}`;
        })
        .filter(Boolean)
        .join("\n");
    case "toolResult": {
      if (LOOKUPS.has(message.toolName)) return "";
      const output = message.content
        .map((part) => (part.type === "text" ? part.text : "[image]"))
        .join("\n");
      const status = message.isError ? " (error)" : "";
      return `${message.toolName}${status}: ${output}`;
    }
  }
}

const clip = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit - 1)}…` : text;

function callValues(value: unknown, key?: string): string[] {
  if (typeof value === "string") {
    const line = value.replace(/\s+/g, " ").trim();
    return line ? [clip(line, CALL_VALUE_CHARS)] : [];
  }
  if (typeof value === "number" || typeof value === "boolean")
    return [key === undefined ? String(value) : `${key}=${value}`];
  if (Array.isArray(value)) return value.flatMap((item) => callValues(item, key));
  if (value !== null && typeof value === "object")
    return Object.entries(value).flatMap(([name, item]) => callValues(item, name));
  return [];
}

function describeCall(name: string, args: unknown): string {
  const values = clip([...new Set(callValues(args))].join(" · "), CALL_TEXT_CHARS);
  return values ? `${name}: ${values}` : name;
}
