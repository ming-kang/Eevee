import type { Context } from "@earendil-works/chord/context";
import {
  estimateContextTokens,
  estimateTextAndImageContentTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import {
  type Agent,
  type CompactionSettings,
  DEFAULT_COMPACTION_POLICY,
  defineTask,
  GenerationTask,
  type HookApi,
  hook,
  hookTask,
  InboxDoc,
  type InboxItem,
  LiveDoc,
  type Settings,
} from "@earendil-works/pi-durable";

type Boundary = "tools" | "final";
const completed = { status: "terminal", outcome: { status: "completed", result: null } } as const;

export function compactionReserveTokens(
  agent: Pick<Agent, "compaction">,
  settings: CompactionSettings | undefined,
  key: string,
): number {
  return (
    agent.compaction?.modelOverrides?.[key]?.reserveTokens ??
    settings?.modelOverrides?.[key]?.reserveTokens ??
    agent.compaction?.reserveTokens ??
    settings?.reserveTokens ??
    DEFAULT_COMPACTION_POLICY.reserveTokens
  );
}

function incomingTokens(items: InboxItem[], at: Boundary, settings: Settings) {
  let steer = true;
  let followUp = at === "final";
  let tokens = 0;
  for (const item of items) {
    if (item.mode === "write") {
      if (item.entry.head === "self") return undefined;
      continue;
    }
    if (item.mode === "steer") {
      if (!steer) continue;
      steer = settings.steeringMode === "all";
    } else {
      if (!followUp) continue;
      followUp = settings.followUpMode === "all";
    }
    tokens += estimateTextAndImageContentTokens(item.content);
  }
  return tokens;
}

export const compactionBarrierTask = defineTask<
  { at: Boundary },
  { phase: "inspect" } | { phase: "resume" },
  null
>({
  name: "eevee.compaction-barrier",
  version: 1,
  initial: () => ({ phase: "inspect" }),
  phases: {
    async inspect(task, runtime, context) {
      const id = runtime.conversationId;
      const agent = await runtime.agent(context);
      const ref = agent.model;
      const model = ref && runtime.models.getModel(ref.provider, ref.modelId);
      if (!ref || !model || model.contextWindow <= 0)
        return runtime.commit(() => completed, context);
      const settings = runtime.settings;
      const reserve = compactionReserveTokens(
        agent,
        settings.compaction,
        `${ref.provider}/${ref.modelId}`,
      );
      const high = model.contextWindow - reserve;
      const used = estimateContextTokens((await runtime.context(id, context)).messages).tokens;
      await runtime.commit(async (tx) => {
        const live = await tx.doc(LiveDoc, id);
        const on = live.compactions?.filter((c) => !c.blocking).map((c) => c.taskId);
        if (!on?.length) return completed;
        const inbox = await tx.doc(InboxDoc, id);
        const incoming = incomingTokens(inbox.items, task.input.at, settings);
        if (incoming === undefined || used + incoming < high) return completed;
        return { status: "waiting", checkpoint: { phase: "resume" }, policy: "allSettled", on };
      }, context);
    },
    resume: (_task, runtime, context) => runtime.commit(() => completed, context),
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

async function barrier(at: Boundary, api: HookApi, context: Context) {
  const live = await api.snapshot(LiveDoc, api.conversationId, context);
  if (!live?.compactions?.some((c) => !c.blocking)) return;
  if (at === "final") {
    const inbox = await api.snapshot(InboxDoc, api.conversationId, context);
    if (!inbox?.items.some((item) => item.mode !== "write")) return;
  }
  return { tasks: [hookTask(compactionBarrierTask, { at })] };
}

export const compactionBarrierHook = hook(GenerationTask, {
  afterTools: (_assistant, _results, api, context) => barrier("tools", api, context),
  afterRun: (_run, api, context) => barrier("final", api, context),
});
