import { rm } from "node:fs/promises";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type {
  ContextEdit,
  ConversationWatch,
  ConversationWindow,
  Cursor,
  EntryId,
  EntryQuery,
  EntryRecord,
  Page,
} from "@earendil-works/pi-durable";
import type { ListTicketTasksOptions, OutputReadOptions } from "@eevee/core";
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
  type EntryModelMessagePayload,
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
import { projectPaths } from "./data-dir.ts";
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
import { expandMessageSkills } from "./engine-skills.ts";
import {
  subscribeTicketTaskStream as subscribeCoreTicketTaskStream,
  type TicketTaskStream,
} from "./engine-task-stream.ts";
import { inProject, type ProjectOpsDeps } from "./project-ops-deps.ts";
import { assertWorkspacesReady } from "./readiness.ts";
import { buildUserMessageContent } from "./workspace-attachments.ts";

export type ListEntriesParams = {
  readonly order?: ScanOrder;
  readonly limit?: number;
  readonly minEntryId?: number;
  readonly maxEntryId?: number;
  readonly cursor?: string;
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

function toEntryModelMessage(message: Message): EntryModelMessagePayload {
  return { ...message };
}

function toEntryEdit(edit: ContextEdit): Record<string, unknown> {
  return { ...edit };
}

function toEntryRecordPayload(entry: EntryRecord): EntryRecordPayload {
  return {
    id: entry.id,
    conversationId: entry.conversationId,
    kind: entry.kind,
    ...(entry.model === undefined ? {} : { model: entry.model.map(toEntryModelMessage) }),
    ...(entry.data === undefined ? {} : { data: entry.data }),
    ...(entry.head === undefined ? {} : { head: entry.head }),
    ...(entry.edits === undefined ? {} : { edits: entry.edits.map(toEntryEdit) }),
    ...(entry.byTaskId === undefined ? {} : { byTaskId: entry.byTaskId }),
  };
}

function toEntriesPage(page: Page<EntryRecord, Cursor>): ListEntriesResponse {
  return {
    entries: page.items.map(toEntryRecordPayload),
    ...(page.next === undefined ? {} : { nextCursor: encodeCursor(page.next) }),
  };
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

export function createProjectsHandle(deps: ProjectOpsDeps): ProjectsHandle {
  const { assertOpen } = deps;

  return {
    create: guardAsync(assertOpen, async (input) => {
      await assertWorkspacesReady(input.workspaces);
      let created: ProjectSummary;
      try {
        created = deps.store.createProject(input);
      } catch (error) {
        throw toEngineError(error);
      }
      deps.pool.notifyProjectCreated(created.id);
      return created;
    }),

    list: guardSync(assertOpen, () => deps.store.listProjects()),

    get: guardSync(assertOpen, (projectId) => deps.requireProject(projectId)),

    update: guardAsync(assertOpen, async (projectId, patch) => {
      deps.requireProject(projectId);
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
          await deps.mcp.updateProjectRoots(projectId, updated.workspaces);
        }
        if (patch.tools !== undefined) {
          await openHandle.reconfigureTools();
        }
        if (patch.env !== undefined) {
          await deps.mcp.syncProject(projectId, true);
        }
      }
      return { project: updated };
    }),

    delete: guardAsync(assertOpen, async (projectId) => {
      deps.requireProject(projectId);
      await deps.pool.deleteOpenProject(
        projectId,
        async () => {
          deps.store.deleteProject(projectId);
          const paths = projectPaths(deps.layout, projectId);
          await rm(paths.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        },
        () => deps.mcp.cancelProjectOAuth(projectId),
      );
      return { ok: true, id: projectId };
    }),

    getState: async (projectId) => {
      const state = await inProject(deps, projectId, (handle) => handle.state(BACKGROUND_CONTEXT));
      deps.pool.cacheState(projectId, state);
      return state;
    },

    getMemory: guardSync(assertOpen, (projectId) => getProjectMemory(deps, projectId)),
    putMemory: guardSync(assertOpen, (projectId, input) =>
      putProjectMemory(deps, projectId, input),
    ),
    getMemoryForest: guardAsync(assertOpen, (projectId) => getProjectMemoryForest(deps, projectId)),
    getMemorySpan: guardAsync(assertOpen, (projectId, span) =>
      getProjectMemorySpan(deps, projectId, span),
    ),
    searchMemory: guardAsync(assertOpen, (projectId, query, options) =>
      searchProjectMemory(deps, projectId, query, options),
    ),

    getUsage: (projectId) =>
      inProject(deps, projectId, async (handle) => {
        const [usage, daily] = await Promise.all([
          handle.usage(BACKGROUND_CONTEXT),
          handle.dailyUsage(BACKGROUND_CONTEXT),
        ]);
        return {
          projectId,
          usage,
          ...(daily.length > 0 ? { daily } : {}),
        };
      }),

    listFiles: guardAsync(assertOpen, async (projectId, params = {}) => {
      const project = deps.requireProject(projectId);
      const validated = parseQueryParams(ProjectFilesQuerySchema, params);
      const files = await deps.workspaceIndex.search(
        project.workspaces,
        validated.q ?? "",
        validated.limit,
      );
      return { files };
    }),

    sendRouterMessage: guardAsync(assertOpen, async (projectId, input) => {
      const content = await prepareMessageContent(deps, projectId, input);
      await inProject(deps, projectId, (handle) => handle.router.send(content, BACKGROUND_CONTEXT));
      return { ok: true };
    }),

    pauseRouter: async (projectId) => {
      await inProject(deps, projectId, (handle) => handle.router.pause(BACKGROUND_CONTEXT));
      return { ok: true };
    },

    retryRouter: async (projectId) => {
      await inProject(deps, projectId, (handle) => handle.router.retry(BACKGROUND_CONTEXT));
      return { ok: true };
    },

    compactRouter: async (projectId, input) => {
      const instructions = input?.instructions?.trim() || undefined;
      await inProject(deps, projectId, (handle) =>
        handle.router.compact(instructions, BACKGROUND_CONTEXT),
      );
      return { ok: true };
    },

    listRouterEntries: guardAsync(assertOpen, async (projectId, params = {}) => {
      const { query, limit, cursor } = prepareEntriesQuery(params);
      return inProject(deps, projectId, async (handle) =>
        toEntriesPage(await handle.router.entries(query, limit, cursor, BACKGROUND_CONTEXT)),
      );
    }),

    watchRouter: (projectId, context = BACKGROUND_CONTEXT, window) =>
      inProject(deps, projectId, (handle) => handle.router.watch(context, window)),

    createTicket: (projectId, input) =>
      inProject(deps, projectId, async (handle) => ({
        ticket: await handle.tickets.create(input, BACKGROUND_CONTEXT),
      })),

    editTicket: (projectId, ticketId, input) =>
      inProject(deps, projectId, async (handle) => ({
        ticket: await handle.tickets.edit(ticketId, input, BACKGROUND_CONTEXT),
      })),

    deleteTicket: (projectId, ticketId) =>
      inProject(deps, projectId, async (handle) => ({
        ok: true,
        id: await handle.tickets.delete(ticketId, BACKGROUND_CONTEXT),
      })),

    startTicket: (projectId, ticketId, input) =>
      inProject(deps, projectId, async (handle) => ({
        ticket: await handle.tickets.start(ticketId, input, BACKGROUND_CONTEXT),
      })),

    sendTicketMessage: guardAsync(assertOpen, async (projectId, ticketId, input) => {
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
    }),

    pauseTicket: (projectId, ticketId) =>
      inProject(deps, projectId, async (handle) => ({
        ticket: await handle.tickets.pause(ticketId, BACKGROUND_CONTEXT),
      })),

    retryTicket: (projectId, ticketId) =>
      inProject(deps, projectId, async (handle) => ({
        ticket: await handle.tickets.retry(ticketId, BACKGROUND_CONTEXT),
      })),

    acceptTicket: (projectId, ticketId, input) =>
      inProject(deps, projectId, async (handle) => ({
        ticket: await handle.tickets.accept(ticketId, input, BACKGROUND_CONTEXT),
      })),

    cancelTicket: (projectId, ticketId, input) =>
      inProject(deps, projectId, async (handle) => ({
        ticket: await handle.tickets.cancel(ticketId, input, BACKGROUND_CONTEXT),
      })),

    forkTicket: (projectId, ticketId) =>
      inProject(deps, projectId, async (handle) => ({
        ticket: await handle.tickets.fork(ticketId, BACKGROUND_CONTEXT),
      })),

    compactTicket: async (projectId, ticketId, input) => {
      const instructions = input?.instructions?.trim() || undefined;
      await inProject(deps, projectId, (handle) =>
        handle.tickets.compact(ticketId, instructions, BACKGROUND_CONTEXT),
      );
      return { ok: true };
    },

    listTicketEntries: guardAsync(assertOpen, async (projectId, ticketId, params = {}) => {
      const { query, limit, cursor } = prepareEntriesQuery(params);
      return inProject(deps, projectId, async (handle) =>
        toEntriesPage(
          await handle.tickets.entries(ticketId, query, limit, cursor, BACKGROUND_CONTEXT),
        ),
      );
    }),

    watchTicket: (projectId, ticketId, context = BACKGROUND_CONTEXT, window) =>
      inProject(deps, projectId, (handle) => handle.tickets.watch(ticketId, context, window)),

    listProjectTasks: guardAsync(assertOpen, async (projectId, options) => {
      const validated =
        options === undefined ? undefined : parseQueryParams(ListTasksQuerySchema, options);
      return inProject(deps, projectId, async (handle) => ({
        tasks: [...(await handle.tickets.listProjectTasks(validated, BACKGROUND_CONTEXT))],
      }));
    }),

    listTicketTasks: guardAsync(assertOpen, async (projectId, ticketId, options) => {
      const validated =
        options === undefined ? undefined : parseQueryParams(ListTasksQuerySchema, options);
      return inProject(deps, projectId, async (handle) => ({
        tasks: [...(await handle.tickets.listTasks(ticketId, validated, BACKGROUND_CONTEXT))],
      }));
    }),

    readTicketTask: guardAsync(assertOpen, async (projectId, ticketId, taskId, options) => {
      validateTaskReadOptions(options);
      return inProject(deps, projectId, (handle) =>
        handle.tickets.readTask(ticketId, taskId, options, BACKGROUND_CONTEXT),
      );
    }),

    subscribeTicketTaskStream: guardAsync(
      assertOpen,
      async (projectId, ticketId, taskId, options) => {
        validateTaskReadOptions(options);
        return inProject(deps, projectId, (handle) =>
          subscribeCoreTicketTaskStream(handle, ticketId, taskId, options),
        );
      },
    ),

    killTicketTask: (projectId, ticketId, taskId) =>
      inProject(deps, projectId, async (handle) => ({
        task: await handle.tickets.killTask(ticketId, taskId, BACKGROUND_CONTEXT),
      })),

    answerInbox: (projectId, inboxId, input) =>
      inProject(deps, projectId, async (handle) => ({
        item: await handle.inbox.answer(inboxId, input, BACKGROUND_CONTEXT),
      })),

    dismissInbox: (projectId, inboxId) =>
      inProject(deps, projectId, async (handle) => ({
        item: await handle.inbox.dismiss(inboxId, BACKGROUND_CONTEXT),
      })),
  };
}
