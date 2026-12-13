import type { Context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  CompactionTask,
  DEFAULT_COMPACTION_POLICY,
  defineExtension,
  type EntryId,
  type EntryRecord,
  type Extension,
  type HookApi,
  hook,
} from "@earendil-works/pi-durable";
import type { Span } from "./span.ts";
import { createMemoryTool, type MemoryAccess } from "./tool.ts";
import {
  composeView,
  findLatestMemoryView,
  memoryViewOfEntry,
  renderMemoryView,
  viewBudget,
} from "./view.ts";

export const MEMORY_EXTENSION = "eevee.memory";
const HISTORY_PAGE = 256;

export type MemoryExtensionOptions = {
  readonly resolve: (conversationId: number) => MemoryAccess | undefined;
  readonly decorateTool?: <T extends object>(tool: T) => T;
};

export async function previousMemoryView(
  api: Pick<HookApi, "entries">,
  head: EntryRecord | undefined,
  context: Context,
): Promise<Span[] | undefined> {
  if (head === undefined) return undefined;
  const direct = memoryViewOfEntry(head);
  if (direct !== undefined) return direct.spans;
  if (head.id <= 1) return undefined;
  const found = await findLatestMemoryView((cursor) =>
    api.entries(
      { maxEntryId: (head.id - 1) as EntryId, order: "descending" },
      HISTORY_PAGE,
      cursor,
      context,
    ),
  );
  return found?.spans;
}

async function usableContextTokens(api: HookApi, context: Context): Promise<number | undefined> {
  const agent = await api.snapshot(AgentDoc, api.conversationId, context);
  const ref = agent?.model;
  if (ref === undefined) return undefined;
  const window = api.models.getModel(ref.provider, ref.modelId)?.contextWindow;
  if (window === undefined || window <= 0) return undefined;
  const settings = agent?.compaction;
  const reserve =
    settings?.modelOverrides?.[`${ref.provider}/${ref.modelId}`]?.reserveTokens ??
    settings?.reserveTokens ??
    DEFAULT_COMPACTION_POLICY.reserveTokens;
  return Math.max(0, window - reserve);
}

export async function memoryCompactionSummary(
  access: MemoryAccess,
  input: {
    readonly firstKept: number;
    readonly head: EntryRecord | undefined;
    readonly usable: number;
  },
  api: Pick<HookApi, "entries">,
  context: Context,
): Promise<string | undefined> {
  await access.sync(context);
  if (!access.store.status().ready) return undefined;
  const extra = access.pendingBefore(input.firstKept);
  const count = extra === undefined ? access.store.countBeforeEntry(input.firstKept) : extra.id + 1;
  if (count === 0) return undefined;
  const previous = await previousMemoryView(api, input.head, context);
  const view = composeView(access.forest.overlay(extra), previous, count, viewBudget(input.usable));
  return renderMemoryView(view, await access.opening?.(context));
}

export function createMemoryExtension(options: MemoryExtensionOptions): Extension {
  const tool = createMemoryTool(options.resolve);
  return defineExtension({
    name: MEMORY_EXTENSION,
    tools: [options.decorateTool === undefined ? tool : options.decorateTool(tool)],
    hooks: [
      hook(CompactionTask, {
        beforeCompact: async (compaction, api, context) => {
          const access = options.resolve(api.conversationId);
          if (access === undefined) return undefined;
          try {
            const usable = await usableContextTokens(api, context);
            if (usable === undefined) return undefined;
            const summary = await memoryCompactionSummary(
              access,
              { firstKept: compaction.firstKept, head: compaction.entries[0], usable },
              api,
              context,
            );
            return summary === undefined ? undefined : { kind: "summary", summary };
          } catch (error) {
            access.onError?.(error);
            return undefined;
          }
        },
      }),
    ],
  });
}
