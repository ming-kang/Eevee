import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { Conversation, Cursor, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import {
  type DreamerStatus,
  ENTRY_PAGE,
  effectiveContextTokens,
  endOf,
  estimateTokens,
  fitTokens,
  freeLeafLine,
  isTurnLeaf,
  type Leaf,
  LINE_TOKENS,
  labelOf,
  leafSpan,
  type MemorySearchOptions,
  type MemoryStore,
  maximalSpans,
  PENDING_LINE,
  parseLabel,
  recallBudget,
  type Span,
  spanText,
  splitSpan,
  turnCalls,
} from "@eevee/memory";
import type {
  MemoryForestNode,
  MemoryForestResponse,
  MemorySearchResponse,
  MemorySpanZoomResponse,
  MemoryTurnCall,
  ModelChoice,
  ProjectDreamerDiagnostic,
  ProjectMemoryResponse,
  PutProjectMemoryRequest,
} from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import { inProject, type ProjectOpsDeps } from "./project-ops-deps.ts";

export type DescribeProjectDreamerInput = {
  readonly state: "active" | "not_open";
  readonly models: Models;
  readonly dreamerChoice: ModelChoice | undefined;
  readonly dreamerStatus?: DreamerStatus;
};

export async function describeProjectDreamer(
  input: DescribeProjectDreamerInput,
): Promise<ProjectDreamerDiagnostic> {
  const { dreamerChoice, dreamerStatus } = input;
  const modelKey =
    dreamerChoice === undefined ? undefined : `${dreamerChoice.provider}/${dreamerChoice.modelId}`;

  if (input.state === "not_open" || dreamerStatus === undefined) {
    return {
      active: false,
      running: false,
      state: "not_open",
      reason: "Project is not open",
      ...(modelKey === undefined ? {} : { modelKey }),
    };
  }

  const queued = dreamerStatus.queuedLeaves + dreamerStatus.queuedMerges;
  const counts = {
    ...(modelKey === undefined ? {} : { modelKey }),
    inFlight: dreamerStatus.inFlight,
    queued,
    retrying: dreamerStatus.retrying,
    ...(dreamerStatus.lastError === undefined ? {} : { lastError: dreamerStatus.lastError }),
  };

  if (dreamerChoice === undefined) {
    return {
      active: false,
      running: false,
      state: "disabled",
      reason: "No dreamer model configured",
      ...counts,
    };
  }

  const resolvedModel = input.models.getModel(dreamerChoice.provider, dreamerChoice.modelId);
  if (resolvedModel === undefined) {
    return {
      active: false,
      running: false,
      state: "disabled",
      reason: `Configured dreamer model "${modelKey}" was not found`,
      ...counts,
    };
  }

  const running = dreamerStatus.active && (dreamerStatus.inFlight > 0 || queued > 0);

  if (dreamerStatus.failing) {
    return {
      active: dreamerStatus.active,
      running,
      state: "failing",
      reason: dreamerStatus.lastError
        ? `Dreamer failing: ${dreamerStatus.lastError}`
        : "Dreamer summarization is failing",
      ...counts,
    };
  }

  if ((await input.models.checkAuth(dreamerChoice.provider)) === undefined) {
    return {
      active: false,
      running: false,
      state: "disabled",
      reason: `Provider "${dreamerChoice.provider}" is not authenticated for dreamer model "${modelKey}"`,
      ...counts,
    };
  }

  if (!dreamerStatus.active) {
    return {
      active: false,
      running: false,
      state: "disabled",
      reason: "Dreamer is inactive",
      ...counts,
    };
  }

  if (running) {
    return {
      active: true,
      running: true,
      state: "running",
      reason:
        dreamerStatus.inFlight > 0
          ? `Summarizing memory (${dreamerStatus.inFlight} in flight, ${queued} queued)`
          : `Queued ${queued} memory summarization task${queued === 1 ? "" : "s"}`,
      ...counts,
    };
  }

  return {
    active: true,
    running: false,
    state: "idle",
    reason: `Ready (${modelKey})`,
    ...counts,
  };
}

export function getProjectMemory(deps: ProjectOpsDeps, projectId: string): ProjectMemoryResponse {
  const project = deps.requireProject(projectId);
  return { projectId: project.id, memory: project.memory ?? null };
}

export function putProjectMemory(
  deps: ProjectOpsDeps,
  projectId: string,
  input: PutProjectMemoryRequest,
): ProjectMemoryResponse {
  deps.requireProject(projectId);
  const updated = deps.store.updateProject(projectId, { memory: input.memory });
  if (updated === undefined) {
    throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
  }
  return { projectId: updated.id, memory: updated.memory ?? null };
}

/** Messages after the last compaction, still raw in the Router's context. */
export const MEMORY_RECENT_LIMIT = 100;

function ownWords(leaf: Leaf): string {
  return isTurnLeaf(leaf) ? (leaf.source ?? leaf.text) : leaf.text;
}

function fullTextOf(leaf: Leaf): string | undefined {
  if (!isTurnLeaf(leaf)) return leaf.text;
  return leaf.prose === undefined || leaf.prose === "" ? undefined : leaf.prose;
}

async function readTurnCalls(root: Conversation, leaf: Leaf): Promise<MemoryTurnCall[]> {
  const entries: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await root.entries(
      {
        minEntryId: leaf.entry as EntryId,
        maxEntryId: Math.max(leaf.entry, ...(leaf.results ?? [])) as EntryId,
        order: "ascending",
      },
      ENTRY_PAGE,
      cursor,
      BACKGROUND_CONTEXT,
    );
    entries.push(...page.items);
    cursor = page.next;
  } while (cursor !== undefined);
  return turnCalls(leaf, entries).map(({ tool, args, result }) => ({
    tool,
    args,
    status: result === undefined ? "unknown" : result.isError ? "failed" : "done",
    ...(result === undefined ? {} : { output: result.output }),
    ...(result?.details === undefined ? {} : { details: result.details }),
  }));
}

function buildForestNode(
  store: MemoryStore,
  span: Span,
  includeFullText = false,
): MemoryForestNode {
  const built = store.node(span);
  const firstLeaf = store.leaf(span.start);
  // A leaf shows its own lines unless only a model summary fits; a branch shows nothing until
  // the Dreamer writes it, so the model-facing "zoom it" hint never reaches the UI.
  const text =
    span.size === 1 &&
    firstLeaf !== undefined &&
    (built === undefined || freeLeafLine(firstLeaf) !== undefined)
      ? fitTokens(ownWords(firstLeaf), LINE_TOKENS)
      : built !== undefined
        ? (spanText(store, span) ?? "")
        : "";
  const lastLeaf = store.leaf(endOf(span) - 1);
  const fullText = includeFullText && firstLeaf !== undefined ? fullTextOf(firstLeaf) : undefined;
  return {
    id: span.start,
    n: span.size,
    label: labelOf(span),
    text,
    summarized: built !== undefined,
    ...store.nodeProvenance(span),
    ...(span.size === 1 && firstLeaf !== undefined
      ? {
          leafKind: firstLeaf.kind,
          at: firstLeaf.at,
          ...(fullText === undefined ? {} : { fullText }),
        }
      : {}),
    ...(firstLeaf !== undefined ? { startAt: firstLeaf.at } : {}),
    ...(lastLeaf !== undefined ? { endAt: lastLeaf.at } : {}),
  };
}

export async function getProjectMemoryForest(
  deps: ProjectOpsDeps,
  projectId: string,
): Promise<MemoryForestResponse> {
  return inProject(deps, projectId, async (handle) => {
    await handle.memory.dreamer.readable();
    const { store, dreamer } = handle.memory;
    const leafCount = store.leafCount();

    const knobs = deps.knobs.current();
    const routerModel = knobs.modelSlots.router;
    const contextWindow =
      routerModel === undefined
        ? undefined
        : deps.models().getModel(routerModel.provider, routerModel.modelId)?.contextWindow;
    const targetTokens = knobs.limits.routerContextTokens;
    const memoryViewRatio = knobs.limits.routerMemoryViewRatio;
    const effectiveTokens = effectiveContextTokens(contextWindow, targetTokens);
    const budget = recallBudget(contextWindow, targetTokens, memoryViewRatio);
    const headroomTokens = Math.max(0, effectiveTokens - budget.view.max);

    const lines = (await store.committedLines(BACKGROUND_CONTEXT)).filter(
      ({ span }) => endOf(span) <= leafCount,
    );
    const viewTokens = lines.reduce((sum, { line }) => sum + estimateTokens(line) + 1, 0);
    const rawStart = lines.reduce((end, { span }) => Math.max(end, endOf(span)), 0);
    const recentFrom = Math.max(rawStart, leafCount - MEMORY_RECENT_LIMIT);
    const recent: MemoryForestNode[] = [];
    for (let index = recentFrom; index < leafCount; index++) {
      recent.push(buildForestNode(store, leafSpan(index), false));
    }

    const dreamerStatus = dreamer.status();
    const dreamerChoice = knobs.modelSlots.dreamer;
    const dreamerDiag = await describeProjectDreamer({
      state: "active",
      models: deps.models(),
      dreamerChoice,
      dreamerStatus,
    });
    return {
      projectId,
      leafCount,
      nodeCount: store.nodeCount(),
      pendingLeaves: store.pendingLeaves().length,
      pendingMerges: store.pendingMerges().length,
      dreamer: {
        ...dreamerStatus,
        active: dreamerDiag.active,
        ...(dreamerChoice === undefined
          ? {}
          : { modelKey: `${dreamerChoice.provider}/${dreamerChoice.modelId}` }),
        reason: dreamerDiag.reason,
        ...(dreamerDiag.lastError === undefined ? {} : { lastError: dreamerDiag.lastError }),
      },
      budget: {
        targetTokens,
        effectiveTokens,
        ...(contextWindow === undefined ? {} : { contextWindow }),
        memoryViewRatio,
        viewMinTokens: budget.view.min,
        viewMaxTokens: budget.view.max,
        headroomTokens,
      },
      usage: store.usage(),
      activeView: lines.map(({ span, text }) => ({
        ...buildForestNode(store, span),
        text,
        summarized: !text.startsWith(PENDING_LINE),
      })),
      ...(lines.length === 0 ? {} : { viewTokens }),
      recent,
      ...(recentFrom > rawStart ? { recentOmitted: recentFrom - rawStart } : {}),
      roots: maximalSpans(leafCount).map((span) => buildForestNode(store, span, false)),
    };
  });
}

export async function getProjectMemorySpan(
  deps: ProjectOpsDeps,
  projectId: string,
  rawSpan: string,
): Promise<MemorySpanZoomResponse> {
  const parsed = parseLabel(rawSpan.trim());
  if (parsed === undefined) {
    throw new EngineError(400, "invalid_span", `Invalid memory span "${rawSpan}".`);
  }
  return inProject(deps, projectId, async (handle) => {
    const { store, dreamer } = handle.memory;
    if (endOf(parsed) > store.leafCount()) {
      await dreamer.readable();
    }
    const leafCount = store.leafCount();
    if (endOf(parsed) > leafCount) {
      throw new EngineError(
        404,
        "span_not_found",
        `Memory span ${labelOf(parsed)} exceeds current leaf count (${leafCount}).`,
      );
    }
    const node = buildForestNode(store, parsed, true);
    const leaf = parsed.size === 1 ? store.leaf(parsed.start) : undefined;
    const span =
      leaf !== undefined && isTurnLeaf(leaf)
        ? { ...node, calls: await readTurnCalls(handle.root, leaf) }
        : node;
    const children =
      parsed.size > 1
        ? splitSpan(parsed).map((child) => buildForestNode(store, child, false))
        : undefined;
    return {
      span,
      ...(children === undefined ? {} : { children }),
    };
  });
}

export type ProjectMemorySearchOptions = Omit<MemorySearchOptions, "query" | "limit"> & {
  readonly limit?: number;
};

export async function searchProjectMemory(
  deps: ProjectOpsDeps,
  projectId: string,
  query: string,
  options?: ProjectMemorySearchOptions,
): Promise<MemorySearchResponse> {
  const trimmed = query.trim();
  if (trimmed === "") {
    throw new EngineError(400, "invalid_query", "Search query must not be empty.");
  }
  const limit = Math.min(50, Math.max(1, options?.limit ?? 20));
  return inProject(deps, projectId, async (handle) => {
    await handle.memory.dreamer.readable();
    const page = handle.memory.store.searchPage({ ...options, query: trimmed, limit });
    const { nextOffset, nextBefore } = page;
    return {
      projectId,
      query: trimmed,
      order: page.order,
      hits: page.hits.map((hit) => ({
        id: hit.index,
        kind: hit.kind,
        at: hit.at,
        snippet: hit.snippet,
        matches: hit.matches,
      })),
      ...(page.ranked && page.more ? { more: true as const } : {}),
      ...(nextOffset === undefined || page.snapshot === undefined
        ? {}
        : { snapshot: page.snapshot, nextOffset }),
      ...(nextBefore === undefined ? {} : { nextBefore }),
    };
  });
}
