import { rm } from "node:fs/promises";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type {
  ConversationWatch,
  ConversationWindow,
  EntryId,
  EntryQuery,
} from "@earendil-works/pi-durable";
import type { ListTicketTasksOptions, OutputReadOptions, ProjectHandle } from "@eevee/core";
import {
  type AnswerInboxRequest,
  type CloseTicketRequest,
  type CompactConversationRequest,
  type CreateProjectRequest,
  type CreateTicketRequest,
  type DeleteProjectResponse,
  type DeleteTicketResponse,
  type EditTicketRequest,
  EntriesQuerySchema,
  type EntryRecordPayload,
  type GetProjectResponse,
  type InboxId,
  type InboxItemResponse,
  type KillTicketTaskResponse,
  type ListEntriesResponse,
  type ListProjectFilesResponse,
  type ListProjectTasksResponse,
  ListTasksQuerySchema,
  type ListTicketTasksResponse,
  type MemoryForestResponse,
  type MemorySearchResponse,
  type MemorySpanZoomResponse,
  type OkResponse,
  type ProjectFilesQuery,
  ProjectFilesQuerySchema,
  type ProjectMemoryResponse,
  type ProjectState,
  type ProjectSummary,
  type ProjectUsageResponse,
  type PutProjectMemoryRequest,
  type ReadTicketTaskResponse,
  type ScanOrder,
  type SendMessageRequest,
  type SendTicketMessageRequest,
  type StartTicketRequest,
  type TicketViewResponse,
  type UpdateProjectRequest,
  validateTaskReadOptions as validateProtocolTaskReadOptions,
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
import {
  getProjectMemory,
  getProjectMemoryForest,
  getProjectMemorySpan,
  putProjectMemory,
  searchProjectMemory,
} from "./engine-memory.ts";
import { expandMessageSkills, type SkillsDeps } from "./engine-skills.ts";
import {
  subscribeTicketTaskStream as subscribeCoreTicketTaskStream,
  type TicketTaskStream,
} from "./engine-task-stream.ts";
import type { ProjectPool } from "./project-pool.ts";
import { assertWorkspacesReady } from "./readiness.ts";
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
  create(input: CreateProjectRequest): Promise<ProjectSummary>;
  list(): ProjectSummary[];
  get(projectId: string): ProjectSummary;
  update(projectId: string, patch: UpdateProjectRequest): Promise<GetProjectResponse>;
  delete(projectId: string): Promise<DeleteProjectResponse>;
  getState(projectId: string): Promise<ProjectState>;
  getMemory(projectId: string): ProjectMemoryResponse;
  putMemory(projectId: string, input: PutProjectMemoryRequest): ProjectMemoryResponse;
  getMemoryForest(projectId: string): Promise<MemoryForestResponse>;
  getMemorySpan(projectId: string, span: string): Promise<MemorySpanZoomResponse>;
  searchMemory(
    projectId: string,
    query: string,
    options?: { readonly before?: number; readonly limit?: number },
  ): Promise<MemorySearchResponse>;
  getUsage(projectId: string): Promise<ProjectUsageResponse>;
  listFiles(projectId: string, params?: ProjectFilesQuery): Promise<ListProjectFilesResponse>;

  sendRouterMessage(projectId: string, input: SendMessageRequest): Promise<OkResponse>;
  pauseRouter(projectId: string): Promise<OkResponse>;
  retryRouter(projectId: string): Promise<OkResponse>;
  compactRouter(projectId: string, input?: CompactConversationRequest): Promise<OkResponse>;
  listRouterEntries(projectId: string, params?: ListEntriesParams): Promise<ListEntriesResponse>;
  watchRouter(
    projectId: string,
    context?: Context,
    window?: ConversationWindow,
  ): Promise<ConversationWatch>;

  createTicket(projectId: string, input: CreateTicketRequest): Promise<TicketViewResponse>;
  editTicket(
    projectId: string,
    ticketId: string,
    input: EditTicketRequest,
  ): Promise<TicketViewResponse>;
  deleteTicket(projectId: string, ticketId: string): Promise<DeleteTicketResponse>;
  startTicket(
    projectId: string,
    ticketId: string,
    input?: StartTicketRequest,
  ): Promise<TicketViewResponse>;
  sendTicketMessage(
    projectId: string,
    ticketId: string,
    input: SendTicketMessageRequest,
  ): Promise<TicketViewResponse>;
  pauseTicket(projectId: string, ticketId: string): Promise<TicketViewResponse>;
  retryTicket(projectId: string, ticketId: string): Promise<TicketViewResponse>;
  acceptTicket(
    projectId: string,
    ticketId: string,
    input?: CloseTicketRequest,
  ): Promise<TicketViewResponse>;
  cancelTicket(
    projectId: string,
    ticketId: string,
    input?: CloseTicketRequest,
  ): Promise<TicketViewResponse>;
  forkTicket(projectId: string, ticketId: string): Promise<TicketViewResponse>;
  compactTicket(
    projectId: string,
    ticketId: string,
    input?: CompactConversationRequest,
  ): Promise<OkResponse>;
  listTicketEntries(
    projectId: string,
    ticketId: string,
    params?: ListEntriesParams,
  ): Promise<ListEntriesResponse>;
  watchTicket(
    projectId: string,
    ticketId: string,
    context?: Context,
    window?: ConversationWindow,
  ): Promise<ConversationWatch>;
  listProjectTasks(
    projectId: string,
    options?: ListTicketTasksOptions,
  ): Promise<ListProjectTasksResponse>;
  listTicketTasks(
    projectId: string,
    ticketId: string,
    options?: ListTicketTasksOptions,
  ): Promise<ListTicketTasksResponse>;
  readTicketTask(
    projectId: string,
    ticketId: string,
    taskId: string,
    options?: OutputReadOptions,
  ): Promise<ReadTicketTaskResponse>;
  subscribeTicketTaskStream(
    projectId: string,
    ticketId: string,
    taskId: string,
    options?: OutputReadOptions,
  ): Promise<TicketTaskStream>;
  killTicketTask(
    projectId: string,
    ticketId: string,
    taskId: string,
  ): Promise<KillTicketTaskResponse>;

  answerInbox(
    projectId: string,
    inboxId: InboxId,
    input: AnswerInboxRequest,
  ): Promise<InboxItemResponse>;
  dismissInbox(projectId: string, inboxId: InboxId): Promise<InboxItemResponse>;
};

export async function inProject<T>(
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

export async function createProject(
  deps: ProjectOpsDeps,
  input: CreateProjectRequest,
): Promise<ProjectSummary> {
  await assertWorkspacesReady(input.workspaces);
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
  if (patch.workspaces !== undefined) {
    await assertWorkspacesReady(patch.workspaces);
  }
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
    if (patch.env !== undefined) {
      await deps.pool.syncProjectMcp(projectId, true);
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

export async function getProjectState(
  deps: ProjectOpsDeps,
  projectId: string,
): Promise<ProjectState> {
  const state = await inProject(deps, projectId, (handle) => handle.state(BACKGROUND_CONTEXT));
  deps.pool.cacheState(projectId, state);
  return state;
}

export {
  getProjectMemory,
  getProjectMemoryForest,
  getProjectMemorySpan,
  putProjectMemory,
  searchProjectMemory,
} from "./engine-memory.ts";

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

async function prepareMessageContent(
  deps: ProjectOpsDeps,
  projectId: string,
  input: SendMessageRequest,
) {
  const project = deps.requireProject(projectId);
  const rawText = input.text ?? "";
  const expandedText =
    rawText.length > 0 ? await expandMessageSkills(deps.skills, projectId, rawText) : "";
  return buildUserMessageContent({
    text: expandedText,
    ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
    workspaces: project.workspaces,
  });
}

function prepareEntriesQuery(params: ListEntriesParams): {
  readonly query: Omit<EntryQuery, "conversationId">;
  readonly limit: number;
  readonly cursor: ReturnType<typeof decodeCursor> | undefined;
} {
  const validated = parseQueryParams(EntriesQuerySchema, params);
  const limit = validated.limit ?? 50;
  const cursor = validated.cursor === undefined ? undefined : decodeCursor(validated.cursor);
  const query: Omit<EntryQuery, "conversationId"> = {
    ...(validated.order === undefined ? {} : { order: validated.order }),
    ...(validated.minEntryId === undefined ? {} : { minEntryId: validated.minEntryId as EntryId }),
    ...(validated.maxEntryId === undefined ? {} : { maxEntryId: validated.maxEntryId as EntryId }),
  };
  return { query, limit, cursor };
}

export async function sendRouterMessage(
  deps: ProjectOpsDeps,
  projectId: string,
  input: SendMessageRequest,
): Promise<OkResponse> {
  const content = await prepareMessageContent(deps, projectId, input);
  await inProject(deps, projectId, (handle) => handle.router.send(content, BACKGROUND_CONTEXT));
  return { ok: true };
}

export async function pauseRouter(deps: ProjectOpsDeps, projectId: string): Promise<OkResponse> {
  await inProject(deps, projectId, (handle) => handle.router.pause(BACKGROUND_CONTEXT));
  return { ok: true };
}

export async function retryRouter(deps: ProjectOpsDeps, projectId: string): Promise<OkResponse> {
  await inProject(deps, projectId, (handle) => handle.router.retry(BACKGROUND_CONTEXT));
  return { ok: true };
}

export async function compactRouter(
  deps: ProjectOpsDeps,
  projectId: string,
  input?: CompactConversationRequest,
): Promise<OkResponse> {
  const instructions = input?.instructions?.trim() || undefined;
  await inProject(deps, projectId, (handle) =>
    handle.router.compact(instructions, BACKGROUND_CONTEXT),
  );
  return { ok: true };
}

export async function listRouterEntries(
  deps: ProjectOpsDeps,
  projectId: string,
  params: ListEntriesParams = {},
): Promise<ListEntriesResponse> {
  const { query, limit, cursor } = prepareEntriesQuery(params);
  return inProject(deps, projectId, async (handle) => {
    const page = await handle.router.entries(query, limit, cursor, BACKGROUND_CONTEXT);
    return {
      entries: page.items as unknown as EntryRecordPayload[],
      ...(page.next === undefined ? {} : { nextCursor: encodeCursor(page.next) }),
    };
  });
}

export async function watchRouter(
  deps: ProjectOpsDeps,
  projectId: string,
  context: Context = BACKGROUND_CONTEXT,
  window?: ConversationWindow,
): Promise<ConversationWatch> {
  return inProject(deps, projectId, (handle) => handle.router.watch(context, window));
}

export async function createTicket(
  deps: ProjectOpsDeps,
  projectId: string,
  input: CreateTicketRequest,
): Promise<TicketViewResponse> {
  return inProject(deps, projectId, async (handle) => ({
    ticket: await handle.tickets.create(input, BACKGROUND_CONTEXT),
  }));
}

export async function editTicket(
  deps: ProjectOpsDeps,
  projectId: string,
  ticketId: string,
  input: EditTicketRequest,
): Promise<TicketViewResponse> {
  return inProject(deps, projectId, async (handle) => ({
    ticket: await handle.tickets.edit(ticketId, input, BACKGROUND_CONTEXT),
  }));
}

export async function deleteTicket(
  deps: ProjectOpsDeps,
  projectId: string,
  ticketId: string,
): Promise<DeleteTicketResponse> {
  return inProject(deps, projectId, async (handle) => ({
    ok: true,
    id: await handle.tickets.delete(ticketId, BACKGROUND_CONTEXT),
  }));
}

export async function startTicket(
  deps: ProjectOpsDeps,
  projectId: string,
  ticketId: string,
  input?: StartTicketRequest,
): Promise<TicketViewResponse> {
  return inProject(deps, projectId, async (handle) => ({
    ticket: await handle.tickets.start(ticketId, input, BACKGROUND_CONTEXT),
  }));
}

export async function sendTicketMessage(
  deps: ProjectOpsDeps,
  projectId: string,
  ticketId: string,
  input: SendTicketMessageRequest,
): Promise<TicketViewResponse> {
  const content = await prepareMessageContent(deps, projectId, input);
  return inProject(deps, projectId, async (handle) => ({
    ticket: await handle.tickets.send(
      ticketId,
      {
        content,
        ...(input.profile === undefined ? {} : { profile: input.profile }),
        ...(input.model === undefined ? {} : { model: input.model }),
      },
      BACKGROUND_CONTEXT,
    ),
  }));
}

export async function pauseTicket(
  deps: ProjectOpsDeps,
  projectId: string,
  ticketId: string,
): Promise<TicketViewResponse> {
  return inProject(deps, projectId, async (handle) => ({
    ticket: await handle.tickets.pause(ticketId, BACKGROUND_CONTEXT),
  }));
}

export async function retryTicket(
  deps: ProjectOpsDeps,
  projectId: string,
  ticketId: string,
): Promise<TicketViewResponse> {
  return inProject(deps, projectId, async (handle) => ({
    ticket: await handle.tickets.retry(ticketId, BACKGROUND_CONTEXT),
  }));
}

export async function acceptTicket(
  deps: ProjectOpsDeps,
  projectId: string,
  ticketId: string,
  input?: CloseTicketRequest,
): Promise<TicketViewResponse> {
  return inProject(deps, projectId, async (handle) => ({
    ticket: await handle.tickets.accept(ticketId, input, BACKGROUND_CONTEXT),
  }));
}

export async function cancelTicket(
  deps: ProjectOpsDeps,
  projectId: string,
  ticketId: string,
  input?: CloseTicketRequest,
): Promise<TicketViewResponse> {
  return inProject(deps, projectId, async (handle) => ({
    ticket: await handle.tickets.cancel(ticketId, input, BACKGROUND_CONTEXT),
  }));
}

export async function forkTicket(
  deps: ProjectOpsDeps,
  projectId: string,
  ticketId: string,
): Promise<TicketViewResponse> {
  return inProject(deps, projectId, async (handle) => ({
    ticket: await handle.tickets.fork(ticketId, BACKGROUND_CONTEXT),
  }));
}

export async function compactTicket(
  deps: ProjectOpsDeps,
  projectId: string,
  ticketId: string,
  input?: CompactConversationRequest,
): Promise<OkResponse> {
  const instructions = input?.instructions?.trim() || undefined;
  await inProject(deps, projectId, (handle) =>
    handle.tickets.compact(ticketId, instructions, BACKGROUND_CONTEXT),
  );
  return { ok: true };
}

export async function listTicketEntries(
  deps: ProjectOpsDeps,
  projectId: string,
  ticketId: string,
  params: ListEntriesParams = {},
): Promise<ListEntriesResponse> {
  const { query, limit, cursor } = prepareEntriesQuery(params);
  return inProject(deps, projectId, async (handle) => {
    const page = await handle.tickets.entries(ticketId, query, limit, cursor, BACKGROUND_CONTEXT);
    return {
      entries: page.items as unknown as EntryRecordPayload[],
      ...(page.next === undefined ? {} : { nextCursor: encodeCursor(page.next) }),
    };
  });
}

export async function watchTicket(
  deps: ProjectOpsDeps,
  projectId: string,
  ticketId: string,
  context: Context = BACKGROUND_CONTEXT,
  window?: ConversationWindow,
): Promise<ConversationWatch> {
  return inProject(deps, projectId, (handle) => handle.tickets.watch(ticketId, context, window));
}

export async function listProjectTasks(
  deps: ProjectOpsDeps,
  projectId: string,
  options?: ListTicketTasksOptions,
): Promise<ListProjectTasksResponse> {
  const validated =
    options === undefined ? undefined : parseQueryParams(ListTasksQuerySchema, options);
  return inProject(deps, projectId, async (handle) => ({
    tasks: [...(await handle.tickets.listProjectTasks(validated, BACKGROUND_CONTEXT))],
  }));
}

export async function listTicketTasks(
  deps: ProjectOpsDeps,
  projectId: string,
  ticketId: string,
  options?: ListTicketTasksOptions,
): Promise<ListTicketTasksResponse> {
  const validated =
    options === undefined ? undefined : parseQueryParams(ListTasksQuerySchema, options);
  return inProject(deps, projectId, async (handle) => ({
    tasks: [...(await handle.tickets.listTasks(ticketId, validated, BACKGROUND_CONTEXT))],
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

export async function readTicketTask(
  deps: ProjectOpsDeps,
  projectId: string,
  ticketId: string,
  taskId: string,
  options?: OutputReadOptions,
): Promise<ReadTicketTaskResponse> {
  validateTaskReadOptions(options);
  return inProject(deps, projectId, (handle) =>
    handle.tickets.readTask(ticketId, taskId, options, BACKGROUND_CONTEXT),
  );
}

export async function subscribeTicketTaskStream(
  deps: ProjectOpsDeps,
  projectId: string,
  ticketId: string,
  taskId: string,
  options?: OutputReadOptions,
): Promise<TicketTaskStream> {
  validateTaskReadOptions(options);
  return inProject(deps, projectId, (handle) =>
    subscribeCoreTicketTaskStream(handle, ticketId, taskId, options),
  );
}

export async function killTicketTask(
  deps: ProjectOpsDeps,
  projectId: string,
  ticketId: string,
  taskId: string,
): Promise<KillTicketTaskResponse> {
  return inProject(deps, projectId, async (handle) => ({
    task: await handle.tickets.killTask(ticketId, taskId, BACKGROUND_CONTEXT),
  }));
}

export async function answerInbox(
  deps: ProjectOpsDeps,
  projectId: string,
  inboxId: InboxId,
  input: AnswerInboxRequest,
): Promise<InboxItemResponse> {
  return inProject(deps, projectId, async (handle) => ({
    item: await handle.inbox.answer(inboxId, input, BACKGROUND_CONTEXT),
  }));
}

export async function dismissInbox(
  deps: ProjectOpsDeps,
  projectId: string,
  inboxId: InboxId,
): Promise<InboxItemResponse> {
  return inProject(deps, projectId, async (handle) => ({
    item: await handle.inbox.dismiss(inboxId, BACKGROUND_CONTEXT),
  }));
}

export function createProjectsHandle(deps: ProjectOpsDeps): ProjectsHandle {
  return {
    create: guardAsync(deps.assertOpen, (input) => createProject(deps, input)),
    list: guardSync(deps.assertOpen, () => listProjects(deps)),
    get: guardSync(deps.assertOpen, (projectId) => getProject(deps, projectId)),
    update: guardAsync(deps.assertOpen, (projectId, patch) =>
      updateProject(deps, projectId, patch),
    ),
    delete: guardAsync(deps.assertOpen, (projectId) => deleteProject(deps, projectId)),
    getState: guardAsync(deps.assertOpen, (projectId) => getProjectState(deps, projectId)),
    getMemory: guardSync(deps.assertOpen, (projectId) => getProjectMemory(deps, projectId)),
    putMemory: guardSync(deps.assertOpen, (projectId, input) =>
      putProjectMemory(deps, projectId, input),
    ),
    getMemoryForest: guardAsync(deps.assertOpen, (projectId) =>
      getProjectMemoryForest(deps, projectId),
    ),
    getMemorySpan: guardAsync(deps.assertOpen, (projectId, span) =>
      getProjectMemorySpan(deps, projectId, span),
    ),
    searchMemory: guardAsync(deps.assertOpen, (projectId, query, options) =>
      searchProjectMemory(deps, projectId, query, options),
    ),
    getUsage: guardAsync(deps.assertOpen, (projectId) => getProjectUsage(deps, projectId)),
    listFiles: guardAsync(deps.assertOpen, (projectId, params) =>
      listProjectFiles(deps, projectId, params),
    ),

    sendRouterMessage: guardAsync(deps.assertOpen, (projectId, input) =>
      sendRouterMessage(deps, projectId, input),
    ),
    pauseRouter: guardAsync(deps.assertOpen, (projectId) => pauseRouter(deps, projectId)),
    retryRouter: guardAsync(deps.assertOpen, (projectId) => retryRouter(deps, projectId)),
    compactRouter: guardAsync(deps.assertOpen, (projectId, input) =>
      compactRouter(deps, projectId, input),
    ),
    listRouterEntries: guardAsync(deps.assertOpen, (projectId, params = {}) =>
      listRouterEntries(deps, projectId, params),
    ),
    watchRouter: guardAsync(deps.assertOpen, (projectId, context = BACKGROUND_CONTEXT, window) =>
      watchRouter(deps, projectId, context, window),
    ),

    createTicket: guardAsync(deps.assertOpen, (projectId, input) =>
      createTicket(deps, projectId, input),
    ),
    editTicket: guardAsync(deps.assertOpen, (projectId, ticketId, input) =>
      editTicket(deps, projectId, ticketId, input),
    ),
    deleteTicket: guardAsync(deps.assertOpen, (projectId, ticketId) =>
      deleteTicket(deps, projectId, ticketId),
    ),
    startTicket: guardAsync(deps.assertOpen, (projectId, ticketId, input) =>
      startTicket(deps, projectId, ticketId, input),
    ),
    sendTicketMessage: guardAsync(deps.assertOpen, (projectId, ticketId, input) =>
      sendTicketMessage(deps, projectId, ticketId, input),
    ),
    pauseTicket: guardAsync(deps.assertOpen, (projectId, ticketId) =>
      pauseTicket(deps, projectId, ticketId),
    ),
    retryTicket: guardAsync(deps.assertOpen, (projectId, ticketId) =>
      retryTicket(deps, projectId, ticketId),
    ),
    acceptTicket: guardAsync(deps.assertOpen, (projectId, ticketId, input) =>
      acceptTicket(deps, projectId, ticketId, input),
    ),
    cancelTicket: guardAsync(deps.assertOpen, (projectId, ticketId, input) =>
      cancelTicket(deps, projectId, ticketId, input),
    ),
    forkTicket: guardAsync(deps.assertOpen, (projectId, ticketId) =>
      forkTicket(deps, projectId, ticketId),
    ),
    compactTicket: guardAsync(deps.assertOpen, (projectId, ticketId, input) =>
      compactTicket(deps, projectId, ticketId, input),
    ),
    listTicketEntries: guardAsync(deps.assertOpen, (projectId, ticketId, params = {}) =>
      listTicketEntries(deps, projectId, ticketId, params),
    ),
    watchTicket: guardAsync(
      deps.assertOpen,
      (projectId, ticketId, context = BACKGROUND_CONTEXT, window) =>
        watchTicket(deps, projectId, ticketId, context, window),
    ),
    listProjectTasks: guardAsync(deps.assertOpen, (projectId, options) =>
      listProjectTasks(deps, projectId, options),
    ),
    listTicketTasks: guardAsync(deps.assertOpen, (projectId, ticketId, options) =>
      listTicketTasks(deps, projectId, ticketId, options),
    ),
    readTicketTask: guardAsync(deps.assertOpen, (projectId, ticketId, taskId, options) =>
      readTicketTask(deps, projectId, ticketId, taskId, options),
    ),
    subscribeTicketTaskStream: guardAsync(deps.assertOpen, (projectId, ticketId, taskId, options) =>
      subscribeTicketTaskStream(deps, projectId, ticketId, taskId, options),
    ),
    killTicketTask: guardAsync(deps.assertOpen, (projectId, ticketId, taskId) =>
      killTicketTask(deps, projectId, ticketId, taskId),
    ),

    answerInbox: guardAsync(deps.assertOpen, (projectId, inboxId, input) =>
      answerInbox(deps, projectId, inboxId, input),
    ),
    dismissInbox: guardAsync(deps.assertOpen, (projectId, inboxId) =>
      dismissInbox(deps, projectId, inboxId),
    ),
  };
}
