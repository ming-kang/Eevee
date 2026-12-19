import type { Context } from "@earendil-works/chord/context";
import {
  type Conversation,
  type Cursor,
  defineDoc,
  type EntryId,
  type Harness,
  ToolResultEntry,
} from "@earendil-works/pi-durable";
import { QuestionId, type QuestionLocation } from "@eevee/protocol";
import { readRouterQuestion } from "./docs.ts";
import { ProjectError } from "./errors.ts";

const QuestionLocations = defineDoc<{ through: number; entries: Record<string, number> }>({
  kind: "eevee.question-locations",
  version: 1,
  scope: "session",
  initial: () => ({ through: 0, entries: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

export async function locateQuestion(
  harness: Harness,
  root: Conversation,
  id: QuestionId,
  context: Context,
): Promise<QuestionLocation> {
  if (!(await readRouterQuestion(harness, id, context)))
    throw new ProjectError("question_not_found", `Unknown question ${id}`);
  const index = await harness.snapshot(QuestionLocations, context);
  if (index?.entries[id]) return { entryId: index.entries[id] };

  const through = index?.through ?? 0;
  const query = { order: "ascending", minEntryId: (through + 1) as EntryId } as const;
  const additions = new Map<QuestionId, number>();
  let cursor: Cursor | undefined;
  let end = through;
  do {
    const page = await root.entries(query, 200, cursor, context);
    for (const entry of page.items) {
      if (!ToolResultEntry.is(entry)) continue;
      const message = entry.model?.[0];
      if (message?.role !== "toolResult" || message.isError || message.toolName !== "ask_user")
        continue;
      const details = message.details as { kind?: unknown; item?: { id?: unknown } } | undefined;
      const key = details?.item?.id;
      if (details?.kind === "ask_user" && QuestionId.is(key) && !additions.has(key))
        additions.set(key, entry.id);
    }
    end = page.items.at(-1)?.id ?? end;
    cursor = page.next;
  } while (cursor !== undefined && !additions.has(id));

  if (end === through) return {};
  return harness.commit(async (tx) => {
    const doc = await tx.doc(QuestionLocations);
    for (const [key, location] of additions) doc.entries[key] ??= location;
    doc.through = Math.max(doc.through, end);
    const entryId = doc.entries[id];
    return entryId ? { entryId } : {};
  }, context);
}
