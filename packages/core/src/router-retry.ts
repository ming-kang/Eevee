import type { Context } from "@earendil-works/chord/context";
import { contentText, type Message, type ToolResultMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  CompactionEntry,
  type ContextEdit,
  type ContextView,
  type Conversation,
  ConversationBusy,
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Harness,
  LiveDoc,
  ResetEntry,
  type Tx,
  UserEntry,
} from "@earendil-works/pi-durable";
import {
  extractContentToolCalls,
  GENUI_CHECK_ENTRY_KIND,
  isFramingEntry,
  REPLY_RECOVERY_ENTRY_KIND,
  readsOnly,
  replaceableMessage,
  toolCallReadsOnly,
} from "@eevee/protocol";
import { ROUTER_RETRY_ENTRY_KIND } from "./docs.ts";
import { ProjectError } from "./errors.ts";

const isAboutReplies = (kind: string) =>
  kind === REPLY_RECOVERY_ENTRY_KIND || kind === GENUI_CHECK_ENTRY_KIND;

async function compactedPrompt(tx: Tx, conversationId: ConversationId, firstKept: EntryId) {
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries({ conversationId, maxEntryId: firstKept }, 200, cursor);
    for (const entry of page.items) {
      if (entry.id === firstKept) continue;
      if (ResetEntry.is(entry)) return;
      if (entry.head !== undefined || isFramingEntry(entry)) continue;
      const messages = entry.model?.filter((message) => message.role === "user");
      if (messages?.length) return UserEntry.is(entry) ? messages : undefined;
    }
    cursor = page.next;
  } while (cursor !== undefined);
}

const MAX_ARG_CHARS = 1_200;
const MAX_RESULT_CHARS = 1_200;
const MAX_NOTE_CHARS = 24_000;
const MAX_NOTE_LINES = 100;

function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  const prefix = text.slice(0, max);
  return `${(prefix.isWellFormed() ? prefix : prefix.slice(0, -1)).trimEnd()} …`;
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

const field = (value: unknown, key: string): unknown =>
  value !== null && typeof value === "object" ? Reflect.get(value, key) : undefined;

function resultOutcome(result: ToolResultMessage | undefined): string {
  if (!result) return "no recorded result (check current state before repeating)";
  const text = clipText(contentText(result.content), MAX_RESULT_CHARS);
  return `${result.isError ? "error" : "ok"}${text ? `: ${text}` : ""}`;
}

function codemodeEffectLines(
  args: Record<string, unknown>,
  result: ToolResultMessage | undefined,
): string[] {
  const nested = result?.nestedCalls?.calls;
  if (nested?.length) {
    return nested
      .filter((call) => !readsOnly(call.name, call.arguments))
      .map(
        (call) =>
          `- ${call.name} ${clipText(jsonText(call.arguments ?? {}), MAX_ARG_CHARS)} (nested) -> ${
            call.status === "error"
              ? `error${call.error ? `: ${clipText(call.error, MAX_RESULT_CHARS)}` : ""}`
              : call.status
          }`,
      );
  }
  const calls = field(result?.details, "calls");
  if (Array.isArray(calls) && calls.length) {
    const lines: string[] = [];
    for (const item of calls) {
      const name = field(item, "name");
      if (typeof name !== "string") continue;
      const rawArgs = field(item, "args");
      let parsed: unknown;
      try {
        parsed = typeof rawArgs === "string" && rawArgs ? JSON.parse(rawArgs) : undefined;
      } catch {
        parsed = undefined;
      }
      if (readsOnly(name, parsed)) continue;
      const status = field(item, "status");
      const error = field(item, "error");
      const outcome =
        typeof status === "string"
          ? `${status}${typeof error === "string" && error ? `: ${clipText(error, MAX_RESULT_CHARS)}` : ""}`
          : "unknown outcome";
      lines.push(
        `- ${name} ${clipText(typeof rawArgs === "string" ? rawArgs : "{}", MAX_ARG_CHARS)} (nested) -> ${outcome}`,
      );
    }
    return lines;
  }
  return [
    `- codemode ${clipText(jsonText(args), MAX_ARG_CHARS)} -> ${result ? resultOutcome(result) : "no recorded result; nested calls may have run"}`,
  ];
}

function priorSideEffects(entries: readonly EntryRecord[], promptIndex: number): string[] {
  const results = new Map<string, ToolResultMessage>();
  for (let i = promptIndex + 1; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || isFramingEntry(entry) || isAboutReplies(entry.kind)) continue;
    for (const message of entry.model ?? []) {
      if (message.role === "toolResult") results.set(message.toolCallId, message);
    }
  }

  const lines: string[] = [];
  for (let i = promptIndex + 1; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || isFramingEntry(entry) || isAboutReplies(entry.kind)) continue;
    for (const message of entry.model ?? []) {
      if (message.role !== "assistant") continue;
      if (message.stopReason === "aborted" || message.stopReason === "error") continue;
      for (const call of extractContentToolCalls(message.content)) {
        const result = results.get(call.id);
        if (call.name === "codemode") {
          if (toolCallReadsOnly(call.name, call.arguments, result?.details)) continue;
          lines.push(...codemodeEffectLines(call.arguments, result));
        } else if (!readsOnly(call.name, call.arguments)) {
          lines.push(
            `- ${call.name} ${clipText(jsonText(call.arguments), MAX_ARG_CHARS)} -> ${resultOutcome(result)}`,
          );
        }
      }
    }
  }
  if (lines.length > MAX_NOTE_LINES) {
    return [
      ...lines.slice(0, MAX_NOTE_LINES),
      `- … and ${lines.length - MAX_NOTE_LINES} more prior tool calls omitted from this note`,
    ];
  }
  return lines;
}

function formatSideEffectNote(lines: string[]): string {
  const body = lines.join("\n");
  return `<prior-side-effects>
Model-only note about earlier attempts at answering the user message above, not a new user request. Assistant messages and tool results from those attempts were omitted, but the non-readonly calls below already ran or started. Do not repeat side effects that already succeeded. File contents read earlier are no longer in context; read a file again before overwriting it. Check current state before repeating a call whose outcome is unknown.

${clipText(body, MAX_NOTE_CHARS)}
</prior-side-effects>`;
}

function regenerationPlan({ entries, contributions, head }: ContextView) {
  const turns = contributions.map((items, i) => {
    const entry = entries[i];
    return entry && isFramingEntry(entry) ? [] : items;
  });
  const promptIndex = turns.findLastIndex((items) => items.some((m) => m.role === "user"));
  const prompt = entries[promptIndex];
  const last = turns.flat().findLast((m) => m.role === "user" || m.role === "assistant");
  if (!prompt || last?.role !== "assistant") return;
  const firstKept = head?.id === prompt.id && CompactionEntry.is(head) ? head.head : undefined;
  if (firstKept === undefined && !UserEntry.is(prompt) && !AssistantEntry.is(prompt)) return;

  const edits: ContextEdit[] = [];
  for (let i = promptIndex + 1; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    if (
      isAboutReplies(entry.kind) ||
      entry.kind === ROUTER_RETRY_ENTRY_KIND ||
      contributions[i]?.some((m) => m.role === "assistant" || m.role === "toolResult")
    )
      edits.push({ target: entry.id, action: "omit" });
  }
  return { firstKept, edits, effects: priorSideEffects(entries, promptIndex) };
}

async function regenerationDraft(tx: Tx, id: ConversationId, view: ContextView) {
  const plan = regenerationPlan(view);
  const missing = () =>
    new ProjectError("nothing_to_regenerate", "No completed Router turn to regenerate.");
  if (!plan) throw missing();
  const { firstKept, edits, effects } = plan;
  if (firstKept !== undefined) {
    const messages = await compactedPrompt(tx, id, firstKept);
    if (!messages || !edits[0]) throw missing();
    edits[0] = { target: edits[0].target, action: "replace", messages };
  }
  const model: Message[] = effects.length
    ? [{ role: "user", content: formatSideEffectNote(effects), timestamp: Date.now() }]
    : [];
  return { edits, model };
}

async function requireSettled(tx: Tx, root: Conversation, view: ContextView) {
  const live = await tx.doc(LiveDoc, root.id);
  if (live.run !== undefined) throw new ProjectError("router_busy", "Router is currently running.");
  const last = view.entries.at(-1)?.id;
  const tail = view.head && (last === undefined || view.head.id > last) ? view.head.id : last;
  if (tail !== (await tx.latestEntryId(root.id)))
    throw new ProjectError("revision_conflict", "Router history changed; try again.");
  return live;
}

export async function replacementEdits(
  tx: Tx,
  root: Conversation,
  view: ContextView,
  entryId: number,
): Promise<ContextEdit[]> {
  const live = await requireSettled(tx, root, view);
  if (live.compactions?.length)
    throw new ProjectError("router_busy", "Router is compacting its context.");
  if (replaceableMessage(view.entries) !== entryId)
    throw new ProjectError("message_not_editable", "This message can no longer be edited.");
  return view.entries.flatMap(({ id, kind, model }): ContextEdit[] =>
    id === entryId ||
    (id > entryId &&
      (kind === ROUTER_RETRY_ENTRY_KIND ||
        isAboutReplies(kind) ||
        model?.some(({ role }) => role === "assistant" || role === "toolResult")))
      ? [{ target: id, action: "omit" }]
      : [],
  );
}

export async function retryRouter(
  harness: Harness,
  root: Conversation,
  context: Context,
): Promise<void> {
  const view = await root.context(context);
  await harness.commit(async (tx) => {
    const live = await requireSettled(tx, root, view);
    const reason = live.runFailure?.reason;
    const regeneration =
      reason === undefined || reason === "nothing_to_answer" || reason === "reset"
        ? await regenerationDraft(tx, root.id, view)
        : undefined;
    try {
      await root.admit(tx, { type: "continue" });
    } catch (error) {
      if (error instanceof ConversationBusy)
        throw new ProjectError("router_busy", "Router is currently running.");
      throw error;
    }
    if (regeneration && (regeneration.edits.length || regeneration.model.length))
      await tx.appendEntry(root.id, {
        kind: ROUTER_RETRY_ENTRY_KIND,
        ...(regeneration.edits.length ? { edits: regeneration.edits } : {}),
        ...(regeneration.model.length ? { model: regeneration.model } : {}),
      });
  }, context);
}
