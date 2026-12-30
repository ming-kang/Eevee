import type { AgentState, InboxState, LiveState } from "@earendil-works/pi-durable";

import type { Annotation } from "./annotations.ts";
import { routerInputData } from "./schemas/router-input.ts";

export type {
  AgentState,
  InboxItem,
  InboxState,
  LiveState,
  UsageState,
} from "@earendil-works/pi-durable";
export * from "./transcript-state.ts";

export const PASSIVE_COMPACTION_KIND = "eevee.compaction";

export function isCompactionEntry(entry: { readonly kind: string } | undefined): boolean {
  return entry?.kind === "pi.compaction" || entry?.kind === PASSIVE_COMPACTION_KIND;
}

export type ExtractedToolCall = {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly namespace?: string;
  readonly argumentsError?: string;
};

export type QueuedConversationInput = {
  readonly id: number;
  readonly mode: "steer" | "followUp";
  readonly text: string;
  readonly attachmentCount?: number;
  readonly annotations?: readonly Annotation[];
  readonly entryKind?: string;
};

const EMPTY_INBOX: InboxState = { items: [] };
const EMPTY_AGENT: AgentState = {};

type ViewDocs = { readonly docs: Readonly<Record<string, unknown>> };

export function liveStateOf(view?: ViewDocs): LiveState | undefined {
  return view?.docs["pi.live"] as LiveState | undefined;
}

export function inboxStateOf(view?: ViewDocs): InboxState {
  return (view?.docs["pi.inbox"] as InboxState | undefined) ?? EMPTY_INBOX;
}

export function agentStateOf(view?: ViewDocs): AgentState {
  return (view?.docs["pi.agent"] as AgentState | undefined) ?? EMPTY_AGENT;
}

export function selectQueuedInputs(inbox: InboxState): readonly QueuedConversationInput[] {
  const queued: QueuedConversationInput[] = [];
  for (const item of inbox.items ?? []) {
    if (item.mode === "write") continue;
    const input = routerInputData(item.entry);
    const attachmentCount = input
      ? (input.files ?? input.attachments ?? []).length
      : countImages(item.content);
    queued.push({
      id: Number(item.id),
      mode: item.mode,
      text: input?.text ?? extractContentText(item.content),
      ...(input?.annotations && { annotations: input.annotations }),
      ...(attachmentCount > 0 && { attachmentCount }),
      ...(item.entry?.kind !== undefined ? { entryKind: item.entry.kind } : {}),
    });
  }
  return queued;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function countImages(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  return content.filter((block) => isRecord(block) && block.type === "image").length;
}

export function extractContentThinking(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "thinking" && typeof block.thinking === "string") {
      parts.push(block.thinking);
    }
  }
  return parts.join("\n\n");
}

export const PUBLIC_SUMMARY_MARKER = "eeveeResponsesSummary";

export function extractPublicSummary(content: unknown): string | undefined {
  if (!Array.isArray(content)) return;
  const parts: string[] = [];
  for (const block of content) {
    if (
      isRecord(block) &&
      block.type === "thinking" &&
      block[PUBLIC_SUMMARY_MARKER] === true &&
      !block.redacted &&
      typeof block.thinking === "string"
    ) {
      parts.push(block.thinking);
    }
  }
  return parts.join("\n\n").trim() || undefined;
}

function toolCallFrom(block: unknown): ExtractedToolCall | undefined {
  if (
    !isRecord(block) ||
    block.type !== "toolCall" ||
    typeof block.id !== "string" ||
    typeof block.name !== "string"
  )
    return undefined;
  const { id, name, namespace, argumentsError } = block;
  return {
    id,
    name,
    arguments: isRecord(block.arguments) ? block.arguments : {},
    ...(typeof namespace === "string" && namespace.length > 0 ? { namespace } : {}),
    ...(typeof argumentsError === "string" && argumentsError.length > 0 ? { argumentsError } : {}),
  };
}

export function extractContentToolCalls(content: unknown): ExtractedToolCall[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => toolCallFrom(block) ?? []);
}

export function partialTextOf(live: LiveState | undefined): string {
  return extractContentText(live?.generation?.message?.content);
}

export function partialThinkingOf(live: LiveState | undefined): string {
  return extractContentThinking(live?.generation?.message?.content);
}

export function partialToolCallsOf(live: LiveState | undefined): readonly ExtractedToolCall[] {
  return extractContentToolCalls(live?.generation?.message?.content);
}
