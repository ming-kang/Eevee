import type { Context } from "@earendil-works/chord/context";
import { copyJson, type JsonRepresentation } from "@earendil-works/chord/json";
import {
  type AssistantMessage,
  contentText,
  getCurrentSystemMessage,
  isRetryableAssistantError,
  type Message,
  retryDelayMs,
  type Usage,
} from "@earendil-works/pi-ai";
import { sleep } from "@earendil-works/pi-ai/utils/sleep";
import {
  AgentDoc,
  type CompactionHooks,
  type CompactionReason,
  CompactionTask,
  type ContextView,
  type ConversationId,
  type ConversationRetryPolicy,
  type ConversationStreamOptions,
  defineExtension,
  type EntryId,
  type Extension,
  type HookApi,
  hook,
  type ModelRef,
  ProviderDoc,
  type TaskId,
} from "@earendil-works/pi-durable";
import { AGENT_EXTENSIONS } from "../index.ts";
import {
  blockTag,
  checkpointSummary,
  extractFileOps,
  handoffBody,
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
  readonly retry?: () => ConversationRetryPolicy | undefined;
  readonly onCompact?: (event: CachedCompactionEvent) => void;
  readonly onUsage?: (
    conversationId: ConversationId,
    model: ModelRef,
    usage: Usage,
  ) => void | Promise<void>;
  readonly checkpoint?: CheckpointProvider;
  readonly onManualFailure?: (taskId: TaskId) => void;
};

type Compaction = Parameters<CompactionHooks["beforeCompact"]>[0];
type SummaryMemo =
  | { readonly ok: true; readonly text: string; readonly usage: JsonRepresentation<Usage> }
  | { readonly ok: false; readonly retryable: boolean; readonly aborted?: boolean };
const DEFAULT_RETRY: ConversationRetryPolicy = {
  enabled: true,
  maxRetries: 2,
  baseDelayMs: 200,
};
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

function notifyIgnoringErrors(listener: () => void) {
  try {
    listener();
  } catch {}
}

function responseOutcome(response: AssistantMessage, blocks: readonly string[]): SummaryMemo {
  if (response.stopReason === "aborted") return { ok: false, retryable: false, aborted: true };
  const text = contentText(response.content);
  if (
    response.stopReason === "stop" &&
    !response.content.some((block) => block.type === "toolCall") &&
    handoffBody(text, blocks)
  ) {
    return {
      ok: true,
      text,
      usage: copyJson(response.usage, {
        omitUndefinedProperties: true,
      }) as JsonRepresentation<Usage>,
    };
  }
  return {
    ok: false,
    retryable: response.stopReason === "error" && isRetryableAssistantError(response),
  };
}

export function createCachedCompactionExtension(options: CachedCompactionOptions = {}): Extension {
  const beforeCompact: CompactionHooks["beforeCompact"] = async (compaction, api, context) => {
    const startedAt = api.now();
    const decline = () => {
      if (compaction.reason === "manual" && !context.abortSignal?.aborted)
        options.onManualFailure?.(api.taskId);
      return { kind: "decline" } as const;
    };
    const [agent, provider, prefix, facts] = await Promise.all([
      api.snapshot(AgentDoc, api.conversationId, context),
      api.snapshot(ProviderDoc, api.conversationId, context),
      cachedPrefix(options.snapshot, compaction, api, context),
      options.checkpoint?.(compaction, api, context),
    ]);
    const ref = agent?.model;
    if (!ref) return decline();
    const model = api.models.getModel(ref.provider, ref.modelId);
    if (!model) return decline();
    const blocks = facts?.blocks ?? [];
    const carried = blocks.flatMap((block) => blockTag(block) ?? []);
    const { deferred: _deferred, ...forwarded } = options.streamOptions ?? {};
    const signal = context.abortSignal;
    const thinking = agent.thinkingLevel ?? "off";
    const policy = options.retry?.() ?? DEFAULT_RETRY;

    const summarize = async (
      source: readonly Message[],
      kept: KeptStart | undefined,
      tag: string,
    ): Promise<{ text: string; usage: Usage } | undefined> => {
      const messages: Message[] = [
        ...source,
        {
          role: "user",
          content: summaryInstruction(kept, compaction.instructions, carried, facts?.outline),
          timestamp: startedAt,
        },
      ];
      const maxTokens = Math.min(
        SUMMARY_MAX_TOKENS,
        model.maxTokens > 0 ? model.maxTokens : SUMMARY_MAX_TOKENS,
      );
      const maxAttempts = policy.enabled ? policy.maxRetries + 1 : 1;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (signal?.aborted) return;
        const memoKey = `eevee.summary:${compaction.firstKept}:${compaction.reason}:${tag}:${attempt}`;
        const cached = await api.memo<SummaryMemo>(memoKey, context);
        let outcome: SummaryMemo;
        if (cached !== undefined) {
          outcome = cached;
        } else {
          let response: AssistantMessage | undefined;
          try {
            response = await api.models.completeSimple(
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
          } catch {
            response = undefined;
          }
          if (response === undefined) {
            outcome = await api.memo(
              memoKey,
              { ok: false, retryable: true } satisfies SummaryMemo,
              context,
            );
          } else {
            const candidate = responseOutcome(response, blocks);
            outcome = await api.memo(memoKey, candidate, context);
            if (outcome === candidate && !signal?.aborted) {
              try {
                await options.onUsage?.(api.conversationId, ref, response.usage);
              } catch {}
            }
          }
        }
        if (outcome.ok) return { text: outcome.text, usage: outcome.usage as Usage };
        if (signal?.aborted || outcome.aborted || !outcome.retryable) return;
        if (cached === undefined && attempt < maxAttempts) {
          try {
            await sleep(retryDelayMs(policy, attempt), signal ?? new AbortController().signal);
          } catch {
            return;
          }
        }
      }
    };

    const result =
      (prefix && (await summarize(prefix.messages, prefix.kept, "prefix"))) ||
      (!prefix || options.checkpoint
        ? await summarize(
            compaction.messages.filter((message) => message.role !== "system").map(clipToolResult),
            undefined,
            "older",
          )
        : undefined);
    if (!result) return decline();

    const { text, usage } = result;
    const files = extractFileOps(compaction.entries);
    const { summary, readFiles, modifiedFiles } = checkpointSummary(text, files, blocks);
    notifyIgnoringErrors(() =>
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

  return defineExtension({
    name: AGENT_EXTENSIONS.cachedCompaction,
    hooks: [hook(CompactionTask, { beforeCompact })],
  });
}

export {
  checkpointSummary,
  computeFileLists,
  extractFileOps,
  keptStart,
  summaryInstruction,
} from "./summary.ts";
