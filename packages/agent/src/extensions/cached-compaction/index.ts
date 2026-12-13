import type { Context as ChordContext } from "@earendil-works/chord/context";
import {
  type Context,
  contentText,
  getCurrentSystemMessage,
  type Message,
  retryAssistantCall,
  type Usage,
} from "@earendil-works/pi-ai";
import {
  AgentDoc,
  type CompactionReason,
  CompactionTask,
  type ConversationId,
  type ConversationStreamOptions,
  type Cursor,
  defineExtension,
  type EntryId,
  type EntryRecord,
  type Extension,
  type HookApi,
  hook,
  type ModelRef,
  ProviderDoc,
} from "@earendil-works/pi-durable";
import {
  blockTag,
  checkpointSummary,
  extractFileOps,
  keptStart,
  reconstructConversationMessages,
  summaryInstruction,
} from "./summary.ts";

export const CACHED_COMPACTION_EXTENSION = "eevee.cached-compaction";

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

export type CheckpointBlocks = (
  compaction: { readonly firstKept: EntryId },
  api: HookApi,
  context: ChordContext,
) => Promise<readonly string[]>;

export type CachedCompactionOptions = {
  readonly streamOptions?: ConversationStreamOptions;
  readonly onCompact?: (event: CachedCompactionEvent) => void;
  readonly checkpoint?: CheckpointBlocks;
};

const SCAN_PAGE_SIZE = 256;
const SUMMARY_MAX_TOKENS = 16_384;
const OVERFLOW_RESULT_CHARS = 2_000;

async function entriesFrom(
  api: HookApi,
  firstKept: EntryId,
  context: ChordContext,
): Promise<EntryRecord[]> {
  const entries: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await api.entries(
      { minEntryId: firstKept, order: "ascending" },
      SCAN_PAGE_SIZE,
      cursor,
      context,
    );
    entries.push(...page.items);
    cursor = page.next;
  } while (cursor !== undefined);
  return entries;
}

function clipToolResult(message: Message): Message {
  if (message.role !== "toolResult") return message;
  const text = contentText(message.content);
  if (text.length <= OVERFLOW_RESULT_CHARS && message.content.every((part) => part.type === "text"))
    return message;
  const clipped =
    text.length <= OVERFLOW_RESULT_CHARS
      ? text
      : `${text.slice(0, OVERFLOW_RESULT_CHARS)}\n[… ${text.length - OVERFLOW_RESULT_CHARS} more characters]`;
  return { ...message, content: [{ type: "text", text: clipped }] };
}

export function createCachedCompactionExtension(options?: CachedCompactionOptions): Extension {
  return defineExtension({
    name: CACHED_COMPACTION_EXTENSION,
    hooks: [
      hook(CompactionTask, {
        beforeCompact: async (compaction, api, context) => {
          const startedAt = api.now();
          try {
            const [agentState, providerState] = await Promise.all([
              api.snapshot(AgentDoc, api.conversationId, context),
              api.snapshot(ProviderDoc, api.conversationId, context),
            ]);
            const ref = agentState?.model;
            if (ref === undefined) return undefined;
            const model = api.models.getModel(ref.provider, ref.modelId);
            if (model === undefined) return undefined;
            const thinkingLevel = agentState?.thinkingLevel ?? "off";
            const sessionId = providerState?.sessionId;

            // An overflowing context cannot be replayed for a cache hit, so it summarizes only the older range.
            const overflow = compaction.reason === "overflow";
            const { messages, keptMessages } = reconstructConversationMessages(
              compaction.entries,
              overflow ? [] : await entriesFrom(api, compaction.firstKept, context),
            );
            // Without a replayed system message there is no generation prefix whose cache a request
            // over the same leading messages could hit.
            if (getCurrentSystemMessage(messages) === undefined) return undefined;
            const kept = overflow ? undefined : keptStart(messages, keptMessages);
            if (!overflow && kept === undefined) return undefined;

            const blocks = (await options?.checkpoint?.(compaction, api, context)) ?? [];
            const carried = blocks.flatMap((block) => blockTag(block) ?? []);
            const maxTokens =
              model.maxTokens > 0
                ? Math.min(SUMMARY_MAX_TOKENS, model.maxTokens)
                : SUMMARY_MAX_TOKENS;

            const { deferred: _deferred, ...forwarded } = options?.streamOptions ?? {};
            const summaryContext: Context = {
              messages: [
                ...(overflow ? messages.map(clipToolResult) : messages),
                {
                  role: "user",
                  content: [
                    {
                      type: "text",
                      text: summaryInstruction(kept, compaction.instructions, carried),
                    },
                  ],
                  timestamp: api.now(),
                },
              ],
            };
            const response = await retryAssistantCall(
              () =>
                api.models.completeSimple(model, summaryContext, {
                  ...forwarded,
                  maxTokens,
                  signal: context.abortSignal,
                  telemetry: context.telemetry,
                  disableContinuation: true,
                  ...(sessionId === undefined ? {} : { sessionId }),
                  ...(thinkingLevel === "off" ? {} : { reasoning: thinkingLevel }),
                }),
              { enabled: true, maxRetries: 2, baseDelayMs: 200 },
              context.abortSignal,
            );
            if (context.abortSignal?.aborted === true || response.stopReason === "aborted") {
              return undefined;
            }
            if (
              response.stopReason !== "stop" ||
              response.content.some((block) => block.type === "toolCall")
            ) {
              return undefined;
            }
            const text = contentText(response.content).trim();
            if (text.length === 0) return undefined;

            const fileOps = extractFileOps(compaction.entries);
            const checkpoint = checkpointSummary(text, fileOps, blocks);
            try {
              options?.onCompact?.({
                conversationId: api.conversationId,
                reason: compaction.reason,
                firstKept: compaction.firstKept,
                model: { provider: ref.provider, modelId: ref.modelId },
                usage: response.usage,
                durationMs: Math.max(0, api.now() - startedAt),
                readFiles: checkpoint.readFiles,
                modifiedFiles: checkpoint.modifiedFiles,
              });
            } catch {
              // A throwing listener must not turn a valid summary into a native re-summarization.
            }
            return { kind: "summary", summary: checkpoint.summary };
          } catch {
            return undefined;
          }
        },
      }),
    ],
  });
}

export {
  type CompactionFileLists,
  checkpointSummary,
  computeFileLists,
  extractFileOps,
  type FileOperations,
  formatFileOperations,
  type KeptStart,
  keptStart,
  type ReconstructedContext,
  reconstructConversationMessages,
  summaryInstruction,
} from "./summary.ts";
