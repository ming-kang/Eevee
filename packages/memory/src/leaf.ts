import type { Message, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { estimateTokens, fitTokens, oneLine } from "./text.ts";

export const MEMORY_TOOL = "memory";
const LOOKUPS = new Set([MEMORY_TOOL, "search", "zoom"]);
const EXCLUDED = new Set(["aborted", "error", "deferred"]);
const OBSERVATION_TOKENS = 1024;

export type LeafKind = "user" | "assistant" | "tool";
export type LeafDraft = {
  readonly entry: number;
  readonly callEntry?: number;
  readonly kind: LeafKind;
  readonly text: string;
  readonly source?: string;
  readonly at: number;
};
export type Leaf = LeafDraft & { readonly index: number };
type Content = Pick<Leaf, "kind" | "text" | "source">;
export const sourceOf = (leaf: Content) => `${leaf.kind}: ${leaf.source ?? leaf.text}`;
export const proseOf = (leaf: Content) => (leaf.kind === "tool" ? "" : leaf.text);

type PendingCall = { entry: number; call: ToolCall };

function bounded(text: string): string {
  if (estimateTokens(text) <= OBSERVATION_TOKENS) return text;
  const head = fitTokens(text, OBSERVATION_TOKENS / 2);
  const tail = Array.from(text.slice(-4096)).reverse().join("");
  return `${head} ${Array.from(fitTokens(tail, OBSERVATION_TOKENS / 2 - 2))
    .reverse()
    .join("")}`;
}

function codeSummary(details: unknown): string | undefined {
  if (
    !details ||
    typeof details !== "object" ||
    !("calls" in details) ||
    !Array.isArray(details.calls)
  )
    return "";
  const counts = new Map<string, number>();
  let failed = 0;
  for (const call of details.calls) {
    if (!call || typeof call.name !== "string" || LOOKUPS.has(call.name)) continue;
    counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
    if (call.status === "error" || call.status === "failed") failed++;
  }
  if (!counts.size) return details.calls.length ? undefined : "";
  const names = Array.from(counts, ([name, count]) => `${name}×${count}`);
  if (failed) names.push(`${failed} failed`);
  return ` [${names.join(", ")}]`;
}

function project(
  result: ToolResultMessage,
  call: ToolCall | undefined,
  output: string,
): string | undefined {
  const name = result.toolName;
  const args = call?.arguments ?? {};
  const status = result.isError ? " (error)" : "";
  const details: unknown = result.details;
  let label = name;
  switch (name) {
    case "read":
    case "edit":
    case "write": {
      if (typeof args.path !== "string") break;
      label += ` ${args.path}`;
      if (name === "read") {
        if (typeof args.offset === "number") label += ` offset=${args.offset}`;
        if (typeof args.limit === "number") label += ` limit=${args.limit}`;
      } else if (name === "edit" && Array.isArray(args.edits))
        label += ` (${args.edits.length} edits)`;
      else if (typeof args.content === "string")
        label += ` (${args.content.split("\n").length} lines)`;
      if (!result.isError) return bounded(label);
      break;
    }
    case "bash":
      if (typeof args.command === "string") label += ` ${args.command}`;
      if (
        details &&
        typeof details === "object" &&
        "exitCode" in details &&
        typeof details.exitCode === "number"
      )
        label += ` [exit ${details.exitCode}]`;
      break;
    case "codemode": {
      const summary = codeSummary(details);
      if (summary === undefined) return undefined;
      label += summary;
      break;
    }
    default:
      if (call) label += ` ${fitTokens(JSON.stringify(args), 80)}`;
      if (["grep", "ls", "find"].includes(name) && !result.isError)
        output = fitTokens(oneLine(output), 64);
  }
  return bounded(`${label}${status}: ${output}`);
}

function visible(message: Exclude<Message, { role: "system" }>): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .flatMap((part) =>
      part.type === "text" ? [part.text] : part.type === "image" ? ["[image]"] : [],
    )
    .join("\n");
}

export class LeafProjector {
  readonly #calls = new Map<string, PendingCall>();

  extract(entry: EntryRecord): LeafDraft[] {
    if (entry.head !== undefined || entry.kind === "eevee.date-anchor") return [];
    const leaves: LeafDraft[] = [];
    for (const message of entry.model ?? []) {
      if (message.role === "system") continue;
      if (message.role === "assistant") {
        if (EXCLUDED.has(message.stopReason)) continue;
        for (const part of message.content) {
          if (part.type === "toolCall" && !LOOKUPS.has(part.name))
            this.#calls.set(part.id, { entry: entry.id, call: part });
        }
      }
      const at = message.timestamp;
      const text = visible(message);
      if (message.role !== "toolResult") {
        if (text.trim()) leaves.push({ entry: entry.id, at, kind: message.role, text });
        continue;
      }
      if (LOOKUPS.has(message.toolName)) continue;
      const pending = this.#calls.get(message.toolCallId);
      const origin = pending?.call.name === message.toolName ? pending : undefined;
      if (origin) this.#calls.delete(message.toolCallId);
      const source = project(message, origin?.call, text);
      if (source === undefined) continue;
      const args = origin ? ` ${JSON.stringify(origin.call.arguments)}` : "";
      leaves.push({
        entry: entry.id,
        at,
        kind: "tool",
        source,
        ...(origin ? { callEntry: origin.entry } : {}),
        text: `${message.toolName}${args}${message.isError ? " (error)" : ""}: ${text}`,
      });
    }
    return leaves;
  }
}

export const leafOf = (entry: EntryRecord) => new LeafProjector().extract(entry)[0];
