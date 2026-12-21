import type { Context } from "@earendil-works/chord/context";
import {
  type Api,
  contentText,
  getCurrentSystemMessage,
  type Message,
  type Model,
  retryAssistantCall,
  type Usage,
} from "@earendil-works/pi-ai";
import { estimateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  AgentDoc,
  CompactionEntry,
  type CompactionHooks,
  type CompactionReason,
  CompactionTask,
  type ContextView,
  type ConversationId,
  type ConversationStreamOptions,
  defineExtension,
  type EntryId,
  type Extension,
  type GenerationHooks,
  GenerationTask,
  type HookApi,
  hook,
  type ModelRef,
  ProviderDoc,
} from "@earendil-works/pi-durable";
import { AGENT_EXTENSIONS } from "../index.ts";
import {
  blockTag,
  checkpointSummary,
  extractFileOps,
  type KeptStart,
  keptStart,
  summaryInstruction,
} from "./summary.ts";

export type CachedCompactionEvent = {
  readonly conversationId: ConversationId;
  readonly reason: CompactionReason;
  readonly firstKept: EntryId;
  readonly model: ModelRef;
  readonly usage: Usage;
  readonly durationMs: number;
  readonly readFiles: readonly string[];
  readonly modifiedFiles: readonly string[];
};

export type CheckpointProvider = (
  compaction: Pick<Compaction, "firstKept" | "entries">,
  api: HookApi,
  context: Context,
) => Promise<{
  readonly blocks: readonly string[];
  readonly outline?: string;
}>;

export type ContextSnapshot = (
  id: ConversationId,
  context: Context,
  at?: EntryId,
) => Promise<ContextView | undefined>;

export type CachedCompactionOptions = {
  readonly snapshot?: ContextSnapshot;
  readonly streamOptions?: ConversationStreamOptions;
  readonly onCompact?: (event: CachedCompactionEvent) => void;
  readonly onUsage?: (model: ModelRef, usage: Usage) => void;
  readonly checkpoint?: CheckpointProvider;
};

type Compaction = Parameters<CompactionHooks["beforeCompact"]>[0];
const SUMMARY_MAX_TOKENS = 16_384;
const TOOL_RESULT_CHARS = 2_000;

async function cachedPrefix(
  snapshot: ContextSnapshot | undefined,
  compaction: Compaction,
  api: HookApi,
  context: Context,
) {
  if (!snapshot || compaction.reason === "overflow") return;
  const view = await snapshot(api.conversationId, context).catch(() => undefined);
  const cut = compaction.entries.length;
  if (
    !view ||
    view.entries[cut]?.id !== compaction.firstKept ||
    !compaction.entries.every((entry, i) => entry.id === view.entries[i]?.id) ||
    view.entries.slice(cut).some((entry) => entry.edits?.length) ||
    !getCurrentSystemMessage(view.messages)
  )
    return;
  const kept = keptStart(view.messages, view.contributions[cut] ?? []);
  if (kept) return { messages: view.messages, kept };
}

function clipToolResult(message: Message): Message {
  if (message.role !== "toolResult") return message;
  const text = contentText(message.content);
  const clipped =
    text.length <= TOOL_RESULT_CHARS
      ? text
      : `${text.slice(0, TOOL_RESULT_CHARS)}\n[… ${text.length - TOOL_RESULT_CHARS} more characters]`;
  return { ...message, content: [{ type: "text", text: clipped }] };
}

function notify(listener: () => void) {
  try {
    listener();
  } catch {
    // A listener failure must not discard a valid handoff or trigger another model call.
  }
}

function outputBudget(model: Model<Api>, messages: readonly Message[], cached: boolean) {
  const max = Math.min(SUMMARY_MAX_TOKENS, model.maxTokens || SUMMARY_MAX_TOKENS);
  if (model.contextWindow <= 0) return max;
  // Recorded usage only describes the unmodified prefix, not a clipped transcript.
  const input = cached
    ? estimateContextTokens(messages).tokens
    : messages.reduce((n, message) => n + estimateMessageTokens(message), 0);
  return Math.min(max, model.contextWindow - input);
}

export function createCachedCompactionExtension(options: CachedCompactionOptions = {}): Extension {
  const beforeCompact: CompactionHooks["beforeCompact"] = async (compaction, api, context) => {
    const startedAt = api.now();
    const [agent, provider, prefix, facts] = await Promise.all([
      api.snapshot(AgentDoc, api.conversationId, context),
      api.snapshot(ProviderDoc, api.conversationId, context),
      cachedPrefix(options.snapshot, compaction, api, context),
      options.checkpoint?.(compaction, api, context),
    ]);
    const ref = agent?.model;
    if (!ref) return;
    const model = api.models.getModel(ref.provider, ref.modelId);
    if (!model) return;
    const blocks = facts?.blocks ?? [];
    const carried = blocks.flatMap((block) => blockTag(block) ?? []);
    const { deferred: _deferred, ...forwarded } = options.streamOptions ?? {};
    const signal = context.abortSignal;
    const thinking = agent.thinkingLevel ?? "off";

    const summarize = async (source: readonly Message[], kept?: KeptStart) => {
      if (signal?.aborted) return "aborted" as const;
      const messages: Message[] = [
        ...source,
        {
          role: "user",
          content: summaryInstruction(kept, compaction.instructions, carried, facts?.outline),
          timestamp: api.now(),
        },
      ];
      const maxTokens = outputBudget(model, messages, kept !== undefined);
      if (maxTokens <= 0) return;
      const attempt = async () => {
        const response = await api.models.completeSimple(
          model,
          { messages },
          {
            ...forwarded,
            maxTokens,
            signal,
            telemetry: context.telemetry,
            disableContinuation: true,
            ...(kept && provider?.sessionId
              ? { sessionId: provider.sessionId }
              : { cacheRetention: "none" }),
            ...(thinking === "off" ? {} : { reasoning: thinking }),
          },
        );
        notify(() => options.onUsage?.(ref, response.usage));
        return response;
      };
      const response = await retryAssistantCall(
        attempt,
        { enabled: true, maxRetries: 2, baseDelayMs: 200 },
        signal,
      ).catch(() => undefined);
      if (signal?.aborted || response?.stopReason === "aborted") return "aborted" as const;
      if (
        response?.stopReason !== "stop" ||
        response.content.some((block) => block.type === "toolCall")
      )
        return;
      const text = contentText(response.content).trim();
      if (text) return { text, usage: response.usage };
    };

    let result = prefix && (await summarize(prefix.messages, prefix.kept));
    if (!result && (!prefix || options.checkpoint)) {
      const older = compaction.messages
        .filter((message) => message.role !== "system")
        .map(clipToolResult);
      result = await summarize(older);
    }
    if (!result) return;
    if (result === "aborted") return { kind: "decline" };

    const { text, usage } = result;
    const files = extractFileOps(compaction.entries);
    const { summary, readFiles, modifiedFiles } = checkpointSummary(text, files, blocks);
    notify(() =>
      options.onCompact?.({
        conversationId: api.conversationId,
        reason: compaction.reason,
        firstKept: compaction.firstKept,
        model: ref,
        usage,
        durationMs: Math.max(0, api.now() - startedAt),
        readFiles,
        modifiedFiles,
      }),
    );
    return { kind: "summary", summary };
  };

  const beforeRequest: GenerationHooks["beforeRequest"] = async ({ messages }, api, context) => {
    const { snapshot } = options;
    if (!snapshot) return;
    const index = messages.findIndex((message) => message.role !== "system");
    const first = messages[index];
    if (first?.role !== "user") return;
    const text = contentText(first.content);
    const start = text.indexOf("<summary>");
    if (
      start < 0 ||
      (text.startsWith('<summary>\n<handoff source="eevee">\n', start) &&
        text.endsWith("\n</handoff>\n</summary>"))
    )
      return;

    const head = (await snapshot(api.conversationId, context))?.head;
    const summary = head?.model?.[0];
    if (
      !head?.head ||
      !CompactionEntry.is(head) ||
      summary?.role !== "user" ||
      contentText(summary.content) !== text
    )
      return;

    const key = `eevee.handoff:${head.id}`;
    let content = await api.memo<string>(key, context);
    if (content === undefined) {
      const previous = await snapshot(api.conversationId, context, head.head);
      const cut = previous?.entries.findIndex((entry) => entry.id === head.head) ?? -1;
      const entries = previous && cut >= 0 ? previous.entries.slice(0, cut) : [];
      const facts = await options.checkpoint?.({ firstKept: head.head, entries }, api, context);
      const restored = text.replace(
        /<summary>([\s\S]*)<\/summary>/,
        (_, body: string) =>
          `<summary>\n${checkpointSummary(body, extractFileOps(entries), facts?.blocks ?? []).summary}\n</summary>`,
      );
      content = await api.memo(key, restored, context);
    }
    if (content === text) return;
    return { messages: messages.with(index, { ...first, content }) };
  };

  return defineExtension({
    name: AGENT_EXTENSIONS.cachedCompaction,
    hooks: [hook(CompactionTask, { beforeCompact }), hook(GenerationTask, { beforeRequest })],
  });
}

export {
  checkpointSummary,
  computeFileLists,
  extractFileOps,
  keptStart,
  summaryInstruction,
} from "./summary.ts";
