import { awaitWithContext, type Context, withAbortSignal } from "@earendil-works/chord/context";
import { copyJson, type JsonRepresentation } from "@earendil-works/chord/json";
import {
  type AssistantMessage,
  contentText,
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
  type ConversationId,
  type ConversationRetryPolicy,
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
  type TaskId,
} from "@earendil-works/pi-durable";
import { AGENT_EXTENSIONS } from "../index.ts";
import { compactionBarrierHook, compactionBarrierTask } from "./barrier.ts";
import {
  blockTag,
  checkpointSummary,
  extractFileOps,
  handoffBody,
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

export type CachedCompactionOptions = {
  readonly place?: (
    candidate: Pick<Compaction, "entries" | "firstKept" | "reason"> & {
      summary: string;
      model: ModelRef;
    },
    api: HookApi,
    context: Context,
  ) => Promise<"native" | "submitted" | "discard">;
  readonly onRunEnd?: GenerationHooks["onRunEnd"];
  readonly timeoutMs?: number;
  readonly streamOptions?: ConversationStreamOptions;
  readonly retry?: () => ConversationRetryPolicy | undefined;
  readonly onCompact?: (event: CachedCompactionEvent) => void;
  readonly onUsage?: (
    conversationId: ConversationId,
    model: ModelRef,
    usage: Usage,
  ) => void | Promise<void>;
  readonly checkpoint?: CheckpointProvider;
  readonly onFailure?: (id: ConversationId, task: TaskId) => void;
  readonly onError?: (error: unknown) => void;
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
const TOOL_RESULT_CHARS = 2_000;

function leadingSystem(messages: readonly Message[]): readonly Message[] {
  const index = messages.findIndex((message) => message.role === "system");
  const system = messages[index];
  if (!system || index === 0) return messages;
  return [system, ...messages.slice(0, index), ...messages.slice(index + 1)];
}

function clipToolResult(message: Message): Message {
  if (message.role !== "toolResult") return message;
  const text = contentText(message.content);
  const clipped =
    text.length <= TOOL_RESULT_CHARS
      ? text
      : `${text.slice(0, TOOL_RESULT_CHARS / 2)}\n[… ${text.length - TOOL_RESULT_CHARS} characters omitted …]\n${text.slice(-TOOL_RESULT_CHARS / 2)}`;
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

async function summarizeSlice(
  compaction: Compaction,
  api: HookApi,
  context: Context,
  options: CachedCompactionOptions,
) {
  const startedAt = api.now();
  const signal = context.abortSignal;
  if (!signal) throw new Error("Compaction requires a deadline");
  const agent = await api.snapshot(AgentDoc, api.conversationId, context);
  const ref = agent?.model;
  if (!ref) return;
  const model = api.models.getModel(ref.provider, ref.modelId);
  if (!model) return;

  // Pi may reselect after a restart. Never reuse an attempt or absorb newer input at a different cut.
  const selection = JSON.stringify([
    compaction.entries[0]?.id,
    compaction.firstKept,
    ref.provider,
    ref.modelId,
  ]);
  if ((await api.memo("eevee.compaction.source", selection, context)) !== selection) return;
  const [provider, facts] = await Promise.all([
    api.snapshot(ProviderDoc, api.conversationId, context),
    options.checkpoint?.(compaction, api, context),
  ]);
  const blocks = facts?.blocks ?? [];
  const carried = blocks.flatMap((block) => blockTag(block) ?? []);
  const instruction: Message = {
    role: "user",
    content: summaryInstruction(compaction.instructions, carried, facts?.outline),
    timestamp: startedAt,
  };
  const { deferred: _deferred, ...forwarded } = options.streamOptions ?? {};
  const thinking = agent.thinkingLevel ?? "off";
  const policy = options.retry?.() ?? DEFAULT_RETRY;
  let retries = policy.enabled ? policy.maxRetries : 0;

  const summarize = async (source: readonly Message[], tag: "prefix" | "short") => {
    const messages = [...source, instruction];
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted();
      const key = `eevee.summary:${tag}:${attempt}`;
      const cached = await api.memo<SummaryMemo>(key, context);
      let outcome = cached;
      if (outcome === undefined) {
        const response = await api.models
          .completeSimple(
            model,
            { messages },
            {
              ...forwarded,
              signal,
              telemetry: context.telemetry,
              disableContinuation: true,
              ...(tag === "prefix" && provider?.sessionId
                ? { sessionId: provider.sessionId }
                : { cacheRetention: "none" }),
              ...(thinking === "off" ? {} : { reasoning: thinking }),
            },
          )
          .catch(() => undefined);
        signal.throwIfAborted();
        const candidate: SummaryMemo = response
          ? responseOutcome(response, blocks)
          : { ok: false, retryable: true };
        outcome = await api.memo(key, candidate, context);
        if (response && outcome === candidate) {
          try {
            await options.onUsage?.(api.conversationId, ref, response.usage);
          } catch {}
        }
      }
      if (outcome.ok || !outcome.retryable || retries === 0) return outcome;
      retries--;
      if (cached === undefined) await sleep(retryDelayMs(policy, attempt), signal);
    }
  };

  let result: SummaryMemo | undefined;
  if (compaction.reason !== "overflow")
    result = await summarize(leadingSystem(compaction.messages), "prefix");
  if (!result || (!result.ok && !result.aborted && options.checkpoint)) {
    const shortened = compaction.messages
      .filter((message) => message.role !== "system")
      .map(clipToolResult);
    result = await summarize(shortened, "short");
  }
  if (!result.ok) return;
  signal.throwIfAborted();
  const files = extractFileOps(compaction.entries);
  const from = compaction.entries.find((entry) => entry.head === undefined)?.id;
  const { summary, readFiles, modifiedFiles } = checkpointSummary(result.text, files, blocks, from);
  return {
    summary,
    event: {
      conversationId: api.conversationId,
      reason: compaction.reason,
      firstKept: compaction.firstKept,
      model: ref,
      usage: result.usage as Usage,
      durationMs: Math.max(0, api.now() - startedAt),
      readFiles,
      modifiedFiles,
    },
  };
}

export function createCachedCompactionExtension(options: CachedCompactionOptions = {}): Extension {
  const beforeCompact: CompactionHooks["beforeCompact"] = async (compaction, api, context) => {
    const timed = withAbortSignal(AbortSignal.timeout(options.timeoutMs ?? 120_000), context);
    try {
      const result = await awaitWithContext(summarizeSlice(compaction, api, timed, options), timed);
      if (result) {
        const { summary, event } = result;
        const placement = await options.place?.(
          { ...compaction, model: event.model, summary },
          api,
          context,
        );
        if (placement !== "discard") {
          notifyIgnoringErrors(() => options.onCompact?.(event));
          return placement === "submitted" ? { kind: "decline" } : { kind: "summary", summary };
        }
      }
    } catch (error) {
      if (!timed.abortSignal?.aborted) notifyIgnoringErrors(() => options.onError?.(error));
    }
    // A thrown hook would let Pi's default summarizer run without the host's placement guard.
    if (!context.abortSignal?.aborted)
      notifyIgnoringErrors(() => options.onFailure?.(api.conversationId, api.taskId));
    return { kind: "decline" };
  };

  return defineExtension({
    name: AGENT_EXTENSIONS.cachedCompaction,
    tasks: [compactionBarrierTask],
    hooks: [
      hook(CompactionTask, { beforeCompact }),
      compactionBarrierHook,
      ...(options.onRunEnd ? [hook(GenerationTask, { onRunEnd: options.onRunEnd })] : []),
    ],
  });
}

export {
  checkpointSummary,
  computeFileLists,
  createFileOpsCollector,
  extractFileOps,
  summaryInstruction,
} from "./summary.ts";
