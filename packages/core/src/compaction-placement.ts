import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  type CompactionResult,
  type Conversation,
  type ConversationId,
  type GenerationHooks,
  type Harness,
  InboxDoc,
  type InboxItem,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type SubmissionId,
  type TaskId,
} from "@earendil-works/pi-durable";
import type { CachedCompactionOptions } from "@eevee/agent";
import {
  type CompactConversationResponse,
  PASSIVE_COMPACTION_KIND,
  WorkerId,
} from "@eevee/protocol";
import { ProjectError } from "./errors.ts";
import { workerInTx } from "./ticket-store.ts";

function requestId(task: TaskId) {
  return `eevee.compaction:${task}`;
}

function pendingSummary(item: InboxItem) {
  return item.mode === "write" && item.entry.kind === PASSIVE_COMPACTION_KIND;
}

export function placeCompaction(
  getHarness: () => Harness,
): NonNullable<CachedCompactionOptions["place"]> {
  return async ({ entries, firstKept, model, reason, summary }, api, context) => {
    const { conversationId: id, taskId } = api;
    const conversation = await getHarness().conversation(id, context);
    if (!conversation) return "discard";
    const placement = await conversation.commit(async (tx) => {
      const task = await tx.task(taskId);
      if (task?.state.status !== "running" || task.abortRequested) return "discard";
      const live = await tx.doc(LiveDoc, id);
      const status = live.compactions?.find((item) => item.taskId === taskId);
      if (!status) return "discard";
      const ref = (await tx.doc(AgentDoc, id)).model;
      if (ref?.provider !== model.provider || ref.modelId !== model.modelId) return "discard";
      const base = entries[0]?.head === undefined ? undefined : entries[0].id;
      if ((await tx.latestHeadMarker(id))?.id !== base) return "discard";
      if (status.blocking) return "native";
      if (live.compactions?.some((item) => item.blocking)) return "discard";
      if (id !== ROOT_CONVERSATION_ID) {
        const owner = await workerInTx(tx, WorkerId.from(id));
        if (!owner || owner.worker.closedAt !== undefined) return "discard";
      }
      const inbox = await tx.doc(InboxDoc, id);
      // Pi drains retained inputs on an idle write, even when the write itself is stale.
      if (!live.run && (inbox.items.length || (live.runFailure && reason !== "manual")))
        return "discard";
      if (inbox.items.some((item) => item.mode === "write" && item.entry.head !== undefined))
        return "discard";
      if (live.run && (await tx.task(live.run.taskId))?.abortRequested) return "discard";
      const text = `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${summary}\n</summary>`;
      await conversation.admit(tx, {
        type: "write",
        requestId: requestId(taskId),
        entry: {
          kind: PASSIVE_COMPACTION_KIND,
          head: firstKept,
          data: { reason },
          model: [{ role: "user", content: [{ type: "text", text }], timestamp: api.now() }],
        },
      });
      return "submitted";
    }, context);
    if (placement === "native") {
      // Pi considers only strictly older cuts stale. An equal-cut queued write would win later.
      const inbox = await api.snapshot(InboxDoc, id, context);
      const previous = inbox?.items.find(pendingSummary);
      if (previous) await getHarness().abortSubmission(previous.id, context, id);
    }
    return placement;
  };
}

export function interruptCompaction(getHarness: () => Harness): GenerationHooks["onRunEnd"] {
  return async (end, api, context) => {
    if (end.kind === "answered" && !end.cut) return;
    const id = api.conversationId;
    const [live, inbox] = await Promise.all([
      api.snapshot(LiveDoc, id, context),
      api.snapshot(InboxDoc, id, context),
    ]);
    if (live?.run) return;
    const harness = getHarness();
    await Promise.all([
      ...(live?.compactions ?? [])
        .filter((item) => !item.blocking && item.trigger !== "manual")
        .map(({ taskId }) => harness.abortTask(taskId, context)),
      ...(inbox?.items ?? [])
        .filter(pendingSummary)
        .map((item) => harness.abortSubmission(item.id, context, id)),
    ]);
  };
}

async function placementResult(
  harness: Harness,
  id: SubmissionId,
  context: Context,
): Promise<CompactConversationResponse> {
  const submission = await harness.submission(id, context);
  const placed = await submission?.wait(context);
  if (placed?.status === "done") return { ok: true, compacted: true };
  return {
    ok: true,
    compacted: false,
    reason: placed?.reason === "aborted" ? "stopped" : "failed",
  };
}

export async function compactionResult(
  harness: Harness,
  id: ConversationId,
  task: TaskId<CompactionResult>,
  lastFailure?: () => TaskId | undefined,
): Promise<CompactConversationResponse> {
  const context = BACKGROUND_CONTEXT;
  const {
    state: { outcome },
  } = await harness.waitForTask(task, context);
  if (outcome.status !== "completed") {
    return {
      ok: true,
      compacted: false,
      reason: outcome.status === "aborted" ? "stopped" : "failed",
      ...("error" in outcome && outcome.error && { detail: outcome.error.message }),
    };
  }
  if (outcome.result.entryId !== undefined) return { ok: true, compacted: true };
  const write =
    outcome.result.submissionId ??
    (await harness.commit((tx) => tx.submissionByRequest(id, requestId(task)), context))?.id;
  if (write === undefined)
    return {
      ok: true,
      compacted: false,
      reason: lastFailure?.() === task ? "failed" : "too_short",
    };
  return placementResult(harness, write, context);
}

export function createRouterCompactor(
  harness: Harness,
  root: Conversation,
  lastFailure: () => TaskId | undefined,
) {
  const context = BACKGROUND_CONTEXT;
  const busy = () =>
    new ProjectError(
      "router_busy",
      "A summary is already in progress. Retry with your instructions after it finishes.",
    );

  async function admit(instructions?: string) {
    const live = await harness.snapshot(LiveDoc, root.id, context);
    const active = live?.compactions?.[0];
    if (active) {
      if (instructions) throw busy();
      return () => compactionResult(harness, root.id, active.taskId, lastFailure);
    }
    if (live?.run) {
      const inbox = await harness.snapshot(InboxDoc, root.id, context);
      const pending = inbox?.items.find(pendingSummary);
      if (pending) {
        if (instructions) throw busy();
        return () => placementResult(harness, pending.id, context);
      }
    }
    const task = await root.compact(instructions, context);
    return () => compactionResult(harness, root.id, task, lastFailure);
  }

  let admitting: ReturnType<typeof admit> | undefined;
  return async (instructions?: string) => {
    if (admitting && instructions) throw busy();
    admitting ??= admit(instructions).finally(() => {
      admitting = undefined;
    });
    return admitting;
  };
}
