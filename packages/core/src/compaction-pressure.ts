import { type Context, withAbortSignal } from "@earendil-works/chord/context";
import {
  estimateContextTokens,
  estimateTextAndImageContentTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import {
  AgentDoc,
  type Conversation,
  type Harness,
  InboxDoc,
  LiveDoc,
  type UserInput,
} from "@earendil-works/pi-durable";
import { compactionReserveTokens } from "@eevee/agent";
import type { OpenProjectDeps } from "./project.ts";

export type CompactionPressureDeps = Pick<OpenProjectDeps, "models" | "settings">;

export async function idleCompactionsAtLimit(
  harness: Harness,
  conversation: Conversation,
  context: Context,
  deps: CompactionPressureDeps,
  inputs: () => readonly UserInput[],
) {
  const id = conversation.id;
  const live = await harness.snapshot(LiveDoc, id, context);
  if (live?.run) return;
  const tasks = live?.compactions?.filter((item) => !item.blocking).map((item) => item.taskId);
  if (!tasks?.length) return;

  const agent = await harness.snapshot(AgentDoc, id, context);
  if (!agent?.model) return;
  const { provider, modelId } = agent.model;
  const model = deps.models().getModel(provider, modelId);
  if (!model || model.contextWindow <= 0) return;
  const reserve = compactionReserveTokens(
    agent,
    deps.settings?.compaction,
    `${provider}/${modelId}`,
  );
  const inbox = await harness.snapshot(InboxDoc, id, context);
  let incoming = 0;
  for (const item of inbox?.items ?? []) {
    if (item.mode !== "write") incoming += estimateTextAndImageContentTokens(item.content);
    else if (item.entry.head === "self") return;
  }
  for (const content of inputs()) incoming += estimateTextAndImageContentTokens(content);
  const used = estimateContextTokens((await conversation.context(context)).messages).tokens;
  if (used + incoming >= model.contextWindow - reserve) return tasks;
}

// Stop shares the Router input queue. Bound the wait, then let Pi handle the request.
const ROUTER_WAIT_MS = 2_000;

export async function waitForIdleCompaction(
  harness: Harness,
  conversation: Conversation,
  content: UserInput,
  context: Context,
  deps: CompactionPressureDeps,
): Promise<void> {
  const tasks = await idleCompactionsAtLimit(harness, conversation, context, deps, () => [content]);
  if (!tasks) return;
  const timeout = AbortSignal.timeout(ROUTER_WAIT_MS);
  const wait = withAbortSignal(timeout, context);
  try {
    await Promise.all(tasks.map((id) => harness.waitForTask(id, wait)));
  } catch (error) {
    if (!timeout.aborted || error !== timeout.reason) throw error;
  }
}
