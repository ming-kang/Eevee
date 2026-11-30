import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { CompactionEntry } from "@earendil-works/pi-durable";
import {
  effectiveContextTokens,
  endOf,
  labelOf,
  type MemoryStore,
  maximalSpans,
  PENDING_LINE,
  parseLabel,
  parseMemorySpans,
  recallBudget,
  type Span,
  spanText,
  splitSpan,
} from "@eevee/memory";
import type {
  MemoryForestNode,
  MemoryForestResponse,
  MemorySearchResponse,
  MemorySpanZoomResponse,
  ProjectMemoryResponse,
  PutProjectMemoryRequest,
} from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import { getProject, inProject, type ProjectOpsDeps } from "./engine-projects.ts";

export function getProjectMemory(deps: ProjectOpsDeps, projectId: string): ProjectMemoryResponse {
  const project = getProject(deps, projectId);
  return { projectId: project.id, memory: project.memory ?? null };
}

export function putProjectMemory(
  deps: ProjectOpsDeps,
  projectId: string,
  input: PutProjectMemoryRequest,
): ProjectMemoryResponse {
  getProject(deps, projectId);
  const updated = deps.store.updateProject(projectId, { memory: input.memory });
  if (updated === undefined) {
    throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
  }
  deps.pool.touch(projectId);
  return { projectId: updated.id, memory: updated.memory ?? null };
}

function buildForestNode(
  store: MemoryStore,
  span: Span,
  includeFullText = false,
): MemoryForestNode {
  const built = store.node(span);
  const text = spanText(store, span) ?? PENDING_LINE;
  const firstLeaf = store.leaf(span.start);
  const lastLeaf = store.leaf(endOf(span) - 1);
  return {
    id: span.start,
    n: span.size,
    label: labelOf(span),
    text,
    summarized: built !== undefined,
    ...(span.size === 1 && firstLeaf !== undefined
      ? {
          leafKind: firstLeaf.kind,
          at: firstLeaf.at,
          ...(includeFullText ? { fullText: firstLeaf.text } : {}),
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
    await handle.memory.dreamer.sync(BACKGROUND_CONTEXT);
    const { store, dreamer } = handle.memory;
    const leafCount = store.leafCount();

    const slots = deps.knobs.modelSlots();
    const routerModel = slots.router;
    const contextWindow =
      routerModel === undefined
        ? undefined
        : deps.models().getModel(routerModel.provider, routerModel.modelId)?.contextWindow;
    const targetTokens = deps.knobs.routerContextTokens();
    const memoryViewRatio = deps.knobs.routerMemoryViewRatio();
    const effectiveTokens = effectiveContextTokens(contextWindow, targetTokens);
    const budget = recallBudget(contextWindow, targetTokens, memoryViewRatio);
    const headroomTokens = Math.max(0, effectiveTokens - budget.view.max);

    const recentPage = await handle.root.entries(
      { order: "descending" },
      100,
      undefined,
      BACKGROUND_CONTEXT,
    );
    const latestCompaction = recentPage.items.find((entry) => CompactionEntry.is(entry));
    const activeSpans = parseMemorySpans(latestCompaction) ?? [];

    const dreamerStatus = dreamer.status();
    const dreamerChoice = slots.dreamer;
    return {
      projectId,
      leafCount,
      nodeCount: store.nodeCount(),
      pendingLeaves: store.pendingLeaves().length,
      pendingMerges: store.pendingMerges().length,
      dreamer: {
        ...dreamerStatus,
        ...(dreamerChoice === undefined
          ? {}
          : { modelKey: `${dreamerChoice.provider}/${dreamerChoice.modelId}` }),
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
      activeView: activeSpans
        .filter((span) => endOf(span) <= leafCount)
        .map((span) => buildForestNode(store, span, false)),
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
      await dreamer.sync(BACKGROUND_CONTEXT);
    }
    const leafCount = store.leafCount();
    if (endOf(parsed) > leafCount) {
      throw new EngineError(
        404,
        "span_not_found",
        `Memory span ${labelOf(parsed)} exceeds current leaf count (${leafCount}).`,
      );
    }
    const span = buildForestNode(store, parsed, true);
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

export async function searchProjectMemory(
  deps: ProjectOpsDeps,
  projectId: string,
  query: string,
  options?: { readonly before?: number; readonly limit?: number },
): Promise<MemorySearchResponse> {
  const trimmed = query.trim();
  if (trimmed === "") {
    throw new EngineError(400, "invalid_query", "Search query must not be empty.");
  }
  const limit = Math.min(50, Math.max(1, options?.limit ?? 20));
  return inProject(deps, projectId, async (handle) => {
    await handle.memory.dreamer.sync(BACKGROUND_CONTEXT);
    const found = handle.memory.store.search(trimmed, limit + 1, options?.before);
    const hasMore = found.length > limit;
    const hits = hasMore ? found.slice(0, limit) : found;
    const oldest = hits.at(-1)?.index;
    const nextBefore = hasMore && oldest !== undefined && oldest > 0 ? oldest : undefined;
    return {
      projectId,
      query: trimmed,
      hits: hits.map((hit) => ({
        id: hit.index,
        kind: hit.kind,
        at: hit.at,
        snippet: hit.snippet,
      })),
      ...(nextBefore === undefined ? {} : { nextBefore }),
    };
  });
}
