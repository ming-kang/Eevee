import type { Context } from "@earendil-works/chord/context";
import {
  type Conversation,
  ConversationBusy,
  type Harness,
  InboxDoc,
  LiveDoc,
  type LiveState,
} from "@earendil-works/pi-durable";
import { runFailureOf } from "./agent-state.ts";
import { ProjectError } from "./errors.ts";

export function retryableFailure(live: Pick<LiveState, "run" | "runFailure"> | undefined) {
  const failure = runFailureOf(live);
  return failure?.reason === "nothing_to_answer" ? undefined : failure;
}

export async function retryRouter(
  harness: Harness,
  root: Conversation,
  context: Context,
): Promise<void> {
  const view = await root.context(context);
  const last = view.entries.at(-1)?.id;
  const tail = view.head && (last === undefined || view.head.id > last) ? view.head.id : last;
  const lastMessage = view.messages.findLast((message) => message.role !== "system");
  const hasWork = lastMessage?.role === "user" || lastMessage?.role === "toolResult";
  await harness.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, root.id);
    if (live.run !== undefined)
      throw new ProjectError("router_busy", "Router is currently running.");
    if (tail !== (await tx.latestEntryId(root.id)))
      throw new ProjectError("revision_conflict", "Router history changed; try again.");
    const inbox = await tx.doc(InboxDoc, root.id);
    const queuedReset = inbox.items.some(
      (item) => item.mode === "write" && item.entry.head === "self",
    );
    if (queuedReset || !hasWork || !retryableFailure(live))
      throw new ProjectError("nothing_to_retry", "No failed Router turn to retry.");
    try {
      await root.admit(tx, { type: "continue" });
    } catch (error) {
      if (error instanceof ConversationBusy)
        throw new ProjectError("router_busy", "Router is currently running.");
      throw error;
    }
  }, context);
}
