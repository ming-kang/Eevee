import type { Context } from "@earendil-works/chord/context";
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
  type Harness,
  LiveDoc,
  ResetEntry,
  type Tx,
  UserEntry,
} from "@earendil-works/pi-durable";
import {
  GENUI_CHECK_ENTRY_KIND,
  isFramingEntry,
  REPLY_RECOVERY_ENTRY_KIND,
  replaceableMessage,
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
      contributions[i]?.some((m) => m.role === "assistant" || m.role === "toolResult")
    )
      edits.push({ target: entry.id, action: "omit" });
  }
  return { firstKept, edits };
}

async function regenerationEdits(tx: Tx, id: ConversationId, view: ContextView) {
  const plan = regenerationPlan(view);
  const missing = () =>
    new ProjectError("nothing_to_regenerate", "No completed Router turn to regenerate.");
  if (!plan) throw missing();
  const { firstKept, edits } = plan;
  if (firstKept !== undefined) {
    const messages = await compactedPrompt(tx, id, firstKept);
    if (!messages || !edits[0]) throw missing();
    edits[0] = { target: edits[0].target, action: "replace", messages };
  }
  return edits;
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
      (isAboutReplies(kind) ||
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
    const edits =
      reason === undefined || reason === "nothing_to_answer" || reason === "reset"
        ? await regenerationEdits(tx, root.id, view)
        : [];
    try {
      await root.admit(tx, { type: "continue" });
    } catch (error) {
      if (error instanceof ConversationBusy)
        throw new ProjectError("router_busy", "Router is currently running.");
      throw error;
    }
    if (edits.length) await tx.appendEntry(root.id, { kind: ROUTER_RETRY_ENTRY_KIND, edits });
  }, context);
}
