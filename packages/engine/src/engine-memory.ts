import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { CompactionEntry } from "@earendil-works/pi-durable";
import {
  type DreamerStatus,
  effectiveContextTokens,
  endOf,
  type LeafKind,
  labelOf,
  type MemorySearchMatch,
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

    const recentPage = await handle.root.entries(
      { order: "descending" },
      100,
      undefined,
      BACKGROUND_CONTEXT,
    );
    const latestCompaction = recentPage.items.find((entry) => CompactionEntry.is(entry));
    const activeSpans = parseMemorySpans(latestCompaction) ?? [];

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

export type ProjectMemorySearchOptions = {
  readonly before?: number;
  readonly limit?: number;
  readonly kind?: LeafKind;
  readonly since?: number;
  readonly until?: number;
  readonly match?: MemorySearchMatch;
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
    await handle.memory.dreamer.sync(BACKGROUND_CONTEXT);
    const { hits, ranked, more, nextBefore } = handle.memory.store.searchPage({
      ...options,
      query: trimmed,
      limit,
    });
    return {
      projectId,
      query: trimmed,
      hits: hits.map((hit) => ({
        id: hit.index,
        kind: hit.kind,
        at: hit.at,
        snippet: hit.snippet,
      })),
      ...(ranked && more ? { more: true as const } : {}),
      ...(nextBefore === undefined ? {} : { nextBefore }),
    };
  });
}
