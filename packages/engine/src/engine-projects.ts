import { rm } from "node:fs/promises";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
  CompactionEntry,
  type ConversationWatch,
  type ConversationWindow,
  type EntryId,
  type EntryQuery,
  type Submission,
} from "@earendil-works/pi-durable";
import type {
  BoardView,
  ListWorkerTasksOptions as CoreListWorkerTasksOptions,
  OutputReadOptions,
  ProjectHandle,
  ProjectTarget,
} from "@eevee/core";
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
import {
  type AnswerQuestionRequest,
  type AnswerQuestionResponse,
  type ClearConversationRequest,
  type CompactConversationRequest,
  type ConversationRef,
  type CreateProjectRequest,
  type CreateTicketRequest,
  type DeleteProjectResponse,
  type DeleteTicketResponse,
  EntriesQuerySchema,
  type EntryRecordPayload,
  type GetProjectResponse,
  isActiveTaskStatus,
  type KillWorkerTaskResponse,
  type ListEntriesResponse,
  type ListProjectFilesResponse,
  type ListProjectTasksResponse,
  ListWorkerTasksQuerySchema,
  type ListWorkerTasksResponse,
  type MemoryForestNode,
  type MemoryForestResponse,
  type MemorySearchResponse,
  type OkResponse,
  type ProjectFilesQuery,
  ProjectFilesQuerySchema,
  type ProjectMemoryResponse,
  type ProjectSummary,
  type ProjectTaskItemPayload,
  type ProjectUsageResponse,
  type PutProjectMemoryRequest,
  type QuestionId,
  type ReadWorkerTaskResponse,
  type ScanOrder,
  type SendMessageRequest,
  type SendMessageResponse,
  type SpawnWorkerRequest,
  type SpawnWorkerResponse,
  type TicketResponse,
  type UpdateProjectRequest,
  type UpdateTicketRequest,
  type UpdateWorkerRequest,
  validateTaskReadOptions as validateProtocolTaskReadOptions,
  type WorkerId,
  type WorkerResponse,
} from "@eevee/protocol";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { type DataDirLayout, projectPaths } from "./data-dir.ts";
import type { EngineKnobs } from "./engine-config.ts";
import {
  EngineError,
  guardAsync,
  guardSync,
  parseQueryParams,
  toEngineError,
} from "./engine-error.ts";
import { expandMessageSkills, type SkillsDeps } from "./engine-skills.ts";
import { subscribeWorkerTaskStream, type WorkerTaskStream } from "./engine-task-stream.ts";
import type { ProjectPool } from "./project-pool.ts";
import type { EngineStore } from "./store.ts";
import { buildUserMessageContent, searchWorkspaceFiles } from "./workspace-files.ts";

export type ListEntriesParams = {
  readonly order?: ScanOrder;
  readonly limit?: number;
  readonly minEntryId?: number;
  readonly maxEntryId?: number;
  readonly cursor?: string;
};

export type ProjectOpsDeps = {
  readonly layout: DataDirLayout;
  readonly store: EngineStore;
  readonly pool: ProjectPool;
  readonly knobs: EngineKnobs;
  readonly models: () => Models;
  readonly skills: SkillsDeps;
  readonly assertOpen: () => void;
  readonly requireProject: (projectId: string) => ProjectSummary;
  readonly cancelProjectOAuth: (projectId: string) => Promise<void>;
};

export type ProjectsHandle = {
  create(input: CreateProjectRequest): ProjectSummary;
  list(): ProjectSummary[];
  get(projectId: string): ProjectSummary;
  update(projectId: string, patch: UpdateProjectRequest): Promise<GetProjectResponse>;
  delete(projectId: string): Promise<DeleteProjectResponse>;
  getMemory(projectId: string): ProjectMemoryResponse;
  putMemory(projectId: string, input: PutProjectMemoryRequest): ProjectMemoryResponse;
  getMemoryForest(
    projectId: string,
    options?: { readonly span?: string },
  ): Promise<MemoryForestResponse>;
  searchMemory(
    projectId: string,
    query: string,
    options?: { readonly before?: number; readonly limit?: number },
  ): Promise<MemorySearchResponse>;
  getUsage(projectId: string): Promise<ProjectUsageResponse>;
  listFiles(projectId: string, params?: ProjectFilesQuery): Promise<ListProjectFilesResponse>;
  getBoard(projectId: string): Promise<BoardView>;
  sendMessage(
    projectId: string,
    ref: ConversationRef,
    input: SendMessageRequest,
  ): Promise<SendMessageResponse>;
  listEntries(
    projectId: string,
    ref: ConversationRef,
    params?: ListEntriesParams,
  ): Promise<ListEntriesResponse>;
  interrupt(projectId: string, ref: ConversationRef): Promise<OkResponse>;
  retry(projectId: string, ref: ConversationRef): Promise<SendMessageResponse>;
  compact(
    projectId: string,
    ref: ConversationRef,
    input?: CompactConversationRequest,
  ): Promise<OkResponse>;
  clear(
    projectId: string,
    ref: ConversationRef,
    input?: ClearConversationRequest,
  ): Promise<OkResponse>;
  spawnWorker(projectId: string, input: SpawnWorkerRequest): Promise<SpawnWorkerResponse>;
  updateWorker(
    projectId: string,
    workerId: WorkerId,
    input: UpdateWorkerRequest,
  ): Promise<WorkerResponse>;
  closeWorker(projectId: string, workerId: WorkerId): Promise<WorkerResponse>;
  watchConversation(
    projectId: string,
    ref: ConversationRef,
    context?: Context,
    window?: ConversationWindow,
  ): Promise<ConversationWatch>;
  answerQuestion(
    projectId: string,
    questionId: QuestionId,
    input: AnswerQuestionRequest,
  ): Promise<AnswerQuestionResponse>;
  createTicket(projectId: string, input: CreateTicketRequest): Promise<TicketResponse>;
  updateTicket(
    projectId: string,
    ticketId: string,
    input: UpdateTicketRequest,
  ): Promise<TicketResponse>;
  deleteTicket(projectId: string, ticketId: string): Promise<DeleteTicketResponse>;
  listProjectTasks(
    projectId: string,
    options?: CoreListWorkerTasksOptions,
  ): Promise<ListProjectTasksResponse>;
  listWorkerTasks(
    projectId: string,
    workerId: WorkerId,
    options?: CoreListWorkerTasksOptions,
  ): Promise<ListWorkerTasksResponse>;
  readWorkerTask(
    projectId: string,
    workerId: WorkerId,
    taskId: string,
    options?: OutputReadOptions,
  ): Promise<ReadWorkerTaskResponse>;
  subscribeWorkerTaskStream(
    projectId: string,
    workerId: WorkerId,
    taskId: string,
    options?: OutputReadOptions,
  ): Promise<WorkerTaskStream>;
  killWorkerTask(
    projectId: string,
    workerId: WorkerId,
    taskId: string,
  ): Promise<KillWorkerTaskResponse>;
};

function conversationTarget(ref: ConversationRef): ProjectTarget {
  return ref;
}

async function submissionResponse(submission: Submission): Promise<SendMessageResponse> {
  const { status } = await submission.status(BACKGROUND_CONTEXT);
  return { submissionId: submission.id, status };
}

async function inProject<T>(
  deps: ProjectOpsDeps,
  projectId: string,
  run: (handle: ProjectHandle) => Promise<T>,
): Promise<T> {
  const handle = await deps.pool.openProject(projectId);
  try {
    return await run(handle);
  } catch (error) {
    throw toEngineError(error);
  } finally {
    deps.pool.touch(projectId);
  }
}

export function createProject(deps: ProjectOpsDeps, input: CreateProjectRequest): ProjectSummary {
  let created: ProjectSummary;
  try {
    created = deps.store.createProject(input);
  } catch (error) {
    throw toEngineError(error);
  }
  deps.pool.notifyProjectCreated(created.id);
  return created;
}

export function listProjects(deps: ProjectOpsDeps): ProjectSummary[] {
  return deps.store.listProjects();
}

export function getProject(deps: ProjectOpsDeps, projectId: string): ProjectSummary {
  return deps.requireProject(projectId);
}

export async function updateProject(
  deps: ProjectOpsDeps,
  projectId: string,
  patch: UpdateProjectRequest,
): Promise<GetProjectResponse> {
  getProject(deps, projectId);
  let updated: ProjectSummary | undefined;
  try {
    updated = deps.store.updateProject(projectId, patch);
  } catch (error) {
    throw toEngineError(error);
  }
  if (updated === undefined) {
    throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
  }
  const openHandle = deps.pool.getOpenHandle(projectId);
  if (openHandle !== undefined) {
    deps.pool.touch(projectId);
    if (patch.workspaces !== undefined) {
      await openHandle.reconfigureWorkspaces(updated.workspaces);
      await deps.pool.updateProjectMcpRoots(projectId, updated.workspaces);
    }
    if (patch.tools !== undefined) {
      await openHandle.reconfigureTools();
    }
  }
  return { project: updated };
}

export async function deleteProject(
  deps: ProjectOpsDeps,
  projectId: string,
): Promise<DeleteProjectResponse> {
  deps.requireProject(projectId);
  await deps.pool.deleteOpenProject(
    projectId,
    async () => {
      deps.store.deleteProject(projectId);
      const paths = projectPaths(deps.layout, projectId);
      await rm(paths.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
    () => deps.cancelProjectOAuth(projectId),
  );
  return { ok: true, id: projectId };
}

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
  options?: { readonly span?: string },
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
    const keepRecentRatio = deps.knobs.routerKeepRecentRatio();
    const memoryViewRatio = deps.knobs.routerMemoryViewRatio();
    const effectiveTokens = effectiveContextTokens(contextWindow, targetTokens);
    const budget = recallBudget(contextWindow, targetTokens, {
      keepRecentRatio,
      memoryViewRatio,
    });
    const keepRecentTokens =
      budget.compaction?.keepRecentTokens ?? Math.round(effectiveTokens * keepRecentRatio);
    const headroomTokens = Math.max(0, effectiveTokens - keepRecentTokens - budget.view.max);

    const recentPage = await handle.root.entries(
      { order: "descending" },
      100,
      undefined,
      BACKGROUND_CONTEXT,
    );
    const latestCompaction = recentPage.items.find((entry) => CompactionEntry.is(entry));
    const activeSpans = parseMemorySpans(latestCompaction) ?? [];

    let selectedSpanNode: MemoryForestNode | undefined;
    let childrenNodes: MemoryForestNode[] | undefined;
    if (options?.span !== undefined && options.span.trim() !== "") {
      const parsed = parseLabel(options.span.trim());
      if (parsed === undefined) {
        throw new EngineError(400, "invalid_span", `Invalid memory span "${options.span}".`);
      }
      if (endOf(parsed) > leafCount) {
        throw new EngineError(
          404,
          "span_not_found",
          `Memory span ${labelOf(parsed)} exceeds current leaf count (${leafCount}).`,
        );
      }
      selectedSpanNode = buildForestNode(store, parsed, true);
      if (parsed.size > 1) {
        childrenNodes = splitSpan(parsed).map((child) => buildForestNode(store, child, false));
      }
    }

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
        keepRecentRatio,
        keepRecentTokens,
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
      ...(selectedSpanNode === undefined ? {} : { span: selectedSpanNode }),
      ...(childrenNodes === undefined ? {} : { children: childrenNodes }),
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

export async function getProjectUsage(
  deps: ProjectOpsDeps,
  projectId: string,
): Promise<ProjectUsageResponse> {
  return inProject(deps, projectId, async (handle) => {
    const [usage, daily] = await Promise.all([
      handle.usage(BACKGROUND_CONTEXT),
      handle.dailyUsage(BACKGROUND_CONTEXT),
    ]);
    return {
      projectId,
      usage,
      ...(daily.length > 0 ? { daily } : {}),
    };
  });
}

export async function listProjectFiles(
  deps: ProjectOpsDeps,
  projectId: string,
  params: ProjectFilesQuery = {},
): Promise<ListProjectFilesResponse> {
  const project = deps.requireProject(projectId);
  const validated = parseQueryParams(ProjectFilesQuerySchema, params);
  const files = await searchWorkspaceFiles(project.workspaces, validated.q ?? "", validated.limit);
  return { files };
}

export async function sendMessage(
  deps: ProjectOpsDeps,
  projectId: string,
  ref: ConversationRef,
  input: SendMessageRequest,
): Promise<SendMessageResponse> {
  const project = deps.requireProject(projectId);
  const rawText = input.text ?? "";
  const expandedText =
    rawText.length > 0 ? await expandMessageSkills(deps.skills, projectId, rawText) : "";
  const content = await buildUserMessageContent({
    text: expandedText,
    ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
    workspaces: project.workspaces,
  });
  const options = input.whenBusy === undefined ? undefined : { whenBusy: input.whenBusy };
  return inProject(deps, projectId, async (handle) =>
    submissionResponse(await handle.send(conversationTarget(ref), content, options)),
  );
}

export async function listEntries(
  deps: ProjectOpsDeps,
  projectId: string,
  ref: ConversationRef,
  params: ListEntriesParams = {},
): Promise<ListEntriesResponse> {
  const validated = parseQueryParams(EntriesQuerySchema, params);
  const limit = validated.limit ?? 50;
  const cursor = validated.cursor === undefined ? undefined : decodeCursor(validated.cursor);
  const query: Omit<EntryQuery, "conversationId"> = {
    ...(validated.order === undefined ? {} : { order: validated.order }),
    ...(validated.minEntryId === undefined ? {} : { minEntryId: validated.minEntryId as EntryId }),
    ...(validated.maxEntryId === undefined ? {} : { maxEntryId: validated.maxEntryId as EntryId }),
  };
  return inProject(deps, projectId, async (handle) => {
    const page = await handle.listEntries(
      conversationTarget(ref),
      query,
      limit,
      cursor,
      BACKGROUND_CONTEXT,
    );
    return {
      entries: page.items as unknown as EntryRecordPayload[],
      ...(page.next === undefined ? {} : { nextCursor: encodeCursor(page.next) }),
    };
  });
}

export async function interrupt(
  deps: ProjectOpsDeps,
  projectId: string,
  ref: ConversationRef,
): Promise<OkResponse> {
  return inProject(deps, projectId, async (handle) => {
    await handle.interrupt(conversationTarget(ref), BACKGROUND_CONTEXT);
    return { ok: true };
  });
}

export async function retry(
  deps: ProjectOpsDeps,
  projectId: string,
  ref: ConversationRef,
): Promise<SendMessageResponse> {
  return inProject(deps, projectId, async (handle) =>
    submissionResponse(await handle.retry(conversationTarget(ref), BACKGROUND_CONTEXT)),
  );
}

export async function compactConversation(
  deps: ProjectOpsDeps,
  projectId: string,
  ref: ConversationRef,
  input?: CompactConversationRequest,
): Promise<OkResponse> {
  return inProject(deps, projectId, async (handle) => {
    const instructions = input?.instructions?.trim() || undefined;
    await handle.compact(conversationTarget(ref), instructions, BACKGROUND_CONTEXT);
    return { ok: true };
  });
}

export async function clearConversation(
  deps: ProjectOpsDeps,
  projectId: string,
  ref: ConversationRef,
  input?: ClearConversationRequest,
): Promise<OkResponse> {
  if (ref !== "router") {
    throw new EngineError(400, "invalid_target", "Only router conversations can be cleared.");
  }
  return inProject(deps, projectId, async (handle) => {
    const handoff = input?.handoff?.trim() || undefined;
    await handle.clearRouter(handoff, BACKGROUND_CONTEXT);
    return { ok: true };
  });
}

export async function spawnWorker(
  deps: ProjectOpsDeps,
  projectId: string,
  input: SpawnWorkerRequest,
): Promise<SpawnWorkerResponse> {
  return inProject(deps, projectId, async (handle) => {
    const result = await handle.spawnWorker(input, BACKGROUND_CONTEXT);
    handle.requestPump();
    return result;
  });
}

export async function updateWorker(
  deps: ProjectOpsDeps,
  projectId: string,
  workerId: WorkerId,
  input: UpdateWorkerRequest,
): Promise<WorkerResponse> {
  return inProject(deps, projectId, async (handle) => {
    const model = input.model === null ? undefined : input.model;
    return {
      worker: await handle.updateWorkerModel(workerId, model, BACKGROUND_CONTEXT),
    };
  });
}

export async function closeWorker(
  deps: ProjectOpsDeps,
  projectId: string,
  workerId: WorkerId,
): Promise<WorkerResponse> {
  return inProject(deps, projectId, async (handle) => ({
    worker: await handle.closeWorker(workerId, BACKGROUND_CONTEXT),
  }));
}

export async function answerQuestion(
  deps: ProjectOpsDeps,
  projectId: string,
  questionId: QuestionId,
  input: AnswerQuestionRequest,
): Promise<AnswerQuestionResponse> {
  return inProject(deps, projectId, async (handle) => ({
    question: await handle.answerQuestion(questionId, input.answers, BACKGROUND_CONTEXT),
  }));
}

export async function createTicket(
  deps: ProjectOpsDeps,
  projectId: string,
  input: CreateTicketRequest,
): Promise<TicketResponse> {
  return inProject(deps, projectId, async (handle) => ({
    ticket: await handle.createTicket(input, BACKGROUND_CONTEXT),
  }));
}

export async function updateTicket(
  deps: ProjectOpsDeps,
  projectId: string,
  ticketId: string,
  input: UpdateTicketRequest,
): Promise<TicketResponse> {
  return inProject(deps, projectId, async (handle) => ({
    ticket: await handle.updateTicket(ticketId, input, BACKGROUND_CONTEXT),
  }));
}

export async function deleteTicket(
  deps: ProjectOpsDeps,
  projectId: string,
  ticketId: string,
): Promise<DeleteTicketResponse> {
  return inProject(deps, projectId, async (handle) => ({
    ok: true,
    id: await handle.deleteTicket(ticketId, BACKGROUND_CONTEXT),
  }));
}

export async function listProjectTasks(
  deps: ProjectOpsDeps,
  projectId: string,
  options?: CoreListWorkerTasksOptions,
): Promise<ListProjectTasksResponse> {
  const validated =
    options === undefined ? undefined : parseQueryParams(ListWorkerTasksQuerySchema, options);
  const board = await getBoard(deps, projectId);
  const tasks: ProjectTaskItemPayload[] = [];
  for (const worker of board.workers) {
    for (const task of worker.tasks) {
      tasks.push({ ...task, workerId: worker.id });
    }
  }
  tasks.sort((a, b) => {
    if (a.startedAt !== b.startedAt) return a.startedAt - b.startedAt;
    if (a.workerId !== b.workerId) return a.workerId < b.workerId ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const status = validated?.status ?? "all";
  const limit = validated?.limit;
  const active = tasks.filter((task) => isActiveTaskStatus(task.status));
  const finished = tasks.filter((task) => !isActiveTaskStatus(task.status));
  if (status === "active") {
    return { tasks: limit === undefined ? active : active.slice(-limit) };
  }
  const boundedFinished = limit === undefined ? finished : finished.slice(-limit);
  return { tasks: status === "finished" ? boundedFinished : [...active, ...boundedFinished] };
}

export async function listWorkerTasks(
  deps: ProjectOpsDeps,
  projectId: string,
  workerId: WorkerId,
  options?: CoreListWorkerTasksOptions,
): Promise<ListWorkerTasksResponse> {
  const validated =
    options === undefined ? undefined : parseQueryParams(ListWorkerTasksQuerySchema, options);
  return inProject(deps, projectId, async (handle) => ({
    tasks: [...(await handle.listWorkerTasks(workerId, validated, BACKGROUND_CONTEXT))],
  }));
}

function validateTaskReadOptions(options?: OutputReadOptions): void {
  if (options === undefined) return;
  try {
    validateProtocolTaskReadOptions(options);
  } catch (error) {
    throw new EngineError(
      400,
      "invalid_query",
      error instanceof Error ? error.message : String(error),
    );
  }
}

export async function readWorkerTask(
  deps: ProjectOpsDeps,
  projectId: string,
  workerId: WorkerId,
  taskId: string,
  options?: OutputReadOptions,
): Promise<ReadWorkerTaskResponse> {
  validateTaskReadOptions(options);
  return inProject(deps, projectId, (handle) =>
    handle.readWorkerTaskOutput(workerId, taskId, options, BACKGROUND_CONTEXT),
  );
}

export async function subscribeTaskStream(
  deps: ProjectOpsDeps,
  projectId: string,
  workerId: WorkerId,
  taskId: string,
  options?: OutputReadOptions,
): Promise<WorkerTaskStream> {
  validateTaskReadOptions(options);
  return inProject(deps, projectId, (handle) =>
    subscribeWorkerTaskStream(handle, workerId, taskId, options),
  );
}

export async function killWorkerTask(
  deps: ProjectOpsDeps,
  projectId: string,
  workerId: WorkerId,
  taskId: string,
): Promise<KillWorkerTaskResponse> {
  return inProject(deps, projectId, async (handle) => ({
    task: await handle.killWorkerTask(workerId, taskId, BACKGROUND_CONTEXT),
  }));
}

export async function getBoard(deps: ProjectOpsDeps, projectId: string): Promise<BoardView> {
  const board = await inProject(deps, projectId, (handle) => handle.board(BACKGROUND_CONTEXT));
  deps.pool.cacheBoard(projectId, board);
  return board;
}

export async function watchConversation(
  deps: ProjectOpsDeps,
  projectId: string,
  ref: ConversationRef,
  context: Context = BACKGROUND_CONTEXT,
  window?: ConversationWindow,
): Promise<ConversationWatch> {
  return inProject(deps, projectId, (handle) =>
    handle.watchConversation(conversationTarget(ref), context, window),
  );
}

export function createProjectsHandle(deps: ProjectOpsDeps): ProjectsHandle {
  return {
    create: guardSync(deps.assertOpen, (input) => createProject(deps, input)),
    list: guardSync(deps.assertOpen, () => listProjects(deps)),
    get: guardSync(deps.assertOpen, (projectId) => getProject(deps, projectId)),
    update: guardAsync(deps.assertOpen, (projectId, patch) =>
      updateProject(deps, projectId, patch),
    ),
    delete: guardAsync(deps.assertOpen, (projectId) => deleteProject(deps, projectId)),
    getMemory: guardSync(deps.assertOpen, (projectId) => getProjectMemory(deps, projectId)),
    putMemory: guardSync(deps.assertOpen, (projectId, input) =>
      putProjectMemory(deps, projectId, input),
    ),
    getMemoryForest: guardAsync(deps.assertOpen, (projectId, options) =>
      getProjectMemoryForest(deps, projectId, options),
    ),
    searchMemory: guardAsync(deps.assertOpen, (projectId, query, options) =>
      searchProjectMemory(deps, projectId, query, options),
    ),
    getUsage: guardAsync(deps.assertOpen, (projectId) => getProjectUsage(deps, projectId)),
    listFiles: guardAsync(deps.assertOpen, (projectId, params) =>
      listProjectFiles(deps, projectId, params),
    ),
    getBoard: guardAsync(deps.assertOpen, (projectId) => getBoard(deps, projectId)),
    sendMessage: guardAsync(deps.assertOpen, (projectId, ref, input) =>
      sendMessage(deps, projectId, ref, input),
    ),
    listEntries: guardAsync(deps.assertOpen, (projectId, ref, params = {}) =>
      listEntries(deps, projectId, ref, params),
    ),
    interrupt: guardAsync(deps.assertOpen, (projectId, ref) => interrupt(deps, projectId, ref)),
    retry: guardAsync(deps.assertOpen, (projectId, ref) => retry(deps, projectId, ref)),
    compact: guardAsync(deps.assertOpen, (projectId, ref, input) =>
      compactConversation(deps, projectId, ref, input),
    ),
    clear: guardAsync(deps.assertOpen, (projectId, ref, input) =>
      clearConversation(deps, projectId, ref, input),
    ),
    spawnWorker: guardAsync(deps.assertOpen, (projectId, input) =>
      spawnWorker(deps, projectId, input),
    ),
    updateWorker: guardAsync(deps.assertOpen, (projectId, workerId, input) =>
      updateWorker(deps, projectId, workerId, input),
    ),
    closeWorker: guardAsync(deps.assertOpen, (projectId, workerId) =>
      closeWorker(deps, projectId, workerId),
    ),
    watchConversation: guardAsync(
      deps.assertOpen,
      (projectId, ref, context = BACKGROUND_CONTEXT, window) =>
        watchConversation(deps, projectId, ref, context, window),
    ),
    answerQuestion: guardAsync(deps.assertOpen, (projectId, questionId, input) =>
      answerQuestion(deps, projectId, questionId, input),
    ),
    createTicket: guardAsync(deps.assertOpen, (projectId, input) =>
      createTicket(deps, projectId, input),
    ),
    updateTicket: guardAsync(deps.assertOpen, (projectId, ticketId, input) =>
      updateTicket(deps, projectId, ticketId, input),
    ),
    deleteTicket: guardAsync(deps.assertOpen, (projectId, ticketId) =>
      deleteTicket(deps, projectId, ticketId),
    ),
    listProjectTasks: guardAsync(deps.assertOpen, (projectId, options) =>
      listProjectTasks(deps, projectId, options),
    ),
    listWorkerTasks: guardAsync(deps.assertOpen, (projectId, workerId, options) =>
      listWorkerTasks(deps, projectId, workerId, options),
    ),
    readWorkerTask: guardAsync(deps.assertOpen, (projectId, workerId, taskId, options) =>
      readWorkerTask(deps, projectId, workerId, taskId, options),
    ),
    subscribeWorkerTaskStream: guardAsync(deps.assertOpen, (projectId, workerId, taskId, options) =>
      subscribeTaskStream(deps, projectId, workerId, taskId, options),
    ),
    killWorkerTask: guardAsync(deps.assertOpen, (projectId, workerId, taskId) =>
      killWorkerTask(deps, projectId, workerId, taskId),
    ),
  };
}
