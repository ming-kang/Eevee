import type { Context } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  type Conversation,
  type EntryRecord,
  type Harness,
} from "@earendil-works/pi-durable";
import { type BlockProblem, mayHoldGenui, type ReplyEnd, replyProblems } from "@eevee/genui";
import { extractContentText, formatEeveeRef, GENUI_CHECK_ENTRY_KIND } from "@eevee/protocol";
import { ProjectIndexDoc } from "./docs.ts";

const MAX_PROBLEMS = 10;
const SHOWN = {
  whole: "shown, but it reads something that doesn't exist",
  partly: "partly shown",
  source: "shown as source",
};
const ENDS: Readonly<Record<string, ReplyEnd>> = {
  stop: "finished",
  toolUse: "finished",
  length: "cut-off",
  aborted: "stopped",
};

type Reply = { readonly entryId: number; readonly text: string; readonly end: ReplyEnd };
type ReplyProblem = BlockProblem & { readonly entryId: number };

function repliesWithBlocks(entries: readonly EntryRecord[], after: number): Reply[] {
  const edited = new Set(entries.flatMap(({ edits = [] }) => edits.map(({ target }) => target)));
  return entries.flatMap((entry) => {
    const message = entry.model?.[0];
    if (entry.id <= after || edited.has(entry.id) || !AssistantEntry.is(entry)) return [];
    const end = message?.role === "assistant" ? ENDS[message.stopReason] : undefined;
    const text = message && end ? extractContentText(message.content) : "";
    return end && mayHoldGenui(text) ? [{ entryId: entry.id, text, end }] : [];
  });
}

function problemNote(problems: readonly ReplyProblem[]): string {
  const more = problems.length - MAX_PROBLEMS;
  return [
    "[GenUI check] Problems in genui blocks of your earlier replies:",
    ...problems
      .slice(0, MAX_PROBLEMS)
      .map(({ entryId, block, shown, line, message, after, kind }) => {
        const place = `${formatEeveeRef({ kind: "message", entryId })} block ${block}`;
        const at = line === undefined ? "" : `, line ${line}`;
        const when = after ? `simulated ${after} ${kind}` : SHOWN[shown];
        return `- ${place} (${when})${at}: ${message}`;
      }),
    ...(more > 0 ? [`- And ${more} more.`] : []),
    "Only revisit a block if it helps with the user's next message. For a fix, change the failing code and give the corrected block in full.",
  ].join("\n");
}

/** Tells the Router about blocks the user couldn't see, or that are wrong. Written ahead of a user message, so it starts no run. */
export async function noteGenuiProblems(harness: Harness, root: Conversation, context: Context) {
  const after = (await harness.snapshot(ProjectIndexDoc, context))?.genuiCheckedThrough ?? 0;
  const { entries } = await root.context(context);
  const replies = repliesWithBlocks(entries, after);
  const last = replies.at(-1)?.entryId;
  if (last === undefined) return;
  const problems = replies.flatMap(({ entryId, text, end }) =>
    replyProblems(text, end).map((problem): ReplyProblem => ({ entryId, ...problem })),
  );
  await harness.commit(async (tx) => {
    const index = await tx.doc(ProjectIndexDoc);
    if ((index.genuiCheckedThrough ?? 0) >= last) return;
    index.genuiCheckedThrough = last;
    if (!problems.length) return;
    await root.admit(tx, {
      type: "write",
      entry: {
        kind: GENUI_CHECK_ENTRY_KIND,
        model: [{ role: "user", content: problemNote(problems), timestamp: Date.now() }],
        data: { blocks: new Set(problems.map((item) => `${item.entryId}:${item.block}`)).size },
      },
    });
  }, context);
}
