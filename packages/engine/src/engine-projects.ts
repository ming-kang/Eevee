import { createHash } from "node:crypto";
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
import { discoverPromptTemplates, expandPromptTemplate } from "@eevee/agent";
import {
  deduplicatedReceipt,
  type OutputReadOptions,
  type RouterSubmissionResult,
  type TaskOwner,
} from "@eevee/core";
import {
  type AnswerInboxRequest,
  type CompactConversationRequest,
  type CompactConversationResponse,
  type CreateProjectRequest,
  type CreateTicketRequest,
  type DeleteProjectResponse,
  type DeleteRequest,
  type DeleteTicketResponse,
  type EditTodayRequest,
  EntriesQuerySchema,
  type EntryModelMessagePayload,
  type EntryRecordPayload,
  type GetProjectResponse,
  type InboxId,
  type InboxItemResponse,
  type KillTaskResponse,
  type ListEntriesResponse,
  type ListInboxResponse,
  type ListProjectFilesResponse,
  type ListProjectTasksQuery,
  ListProjectTasksQuerySchema,
  type ListProjectTasksResponse,
  type ListPromptTemplatesResponse,
  type ListTasksQuery,
  ListTasksQuerySchema,
  type ListTasksResponse,
  type ListTicketsResponse,
  type ListTodayResponse,
  type OkResponse,
  type ProjectDailyUsageResponse,
  type ProjectDetail,
  type ProjectFilesQuery,
  ProjectFilesQuerySchema,
  type ProjectFileTreeQuery,
  ProjectFileTreeQuerySchema,
  type ProjectFileTreeResponse,
  type ProjectMemoryResponse,
  type ProjectState,
  type ProjectSummary,
  type ProjectTicketUsageResponse,
  type ProjectUsageResponse,
  type PutProjectMemoryRequest,
  type ReadTaskResponse,
  type RestoreRouterInputsResponse,
  type ScanOrder,
  SearchTodayQuerySchema,
  type SearchTodayResponse,
  type SendMessageRequest,
  type SendRouterMessageResponse,
  type SendTicketRequest,
  type SendTicketResponse,
  type TicketAcceptancesQuery,
  type TicketAcceptancesResponse,
  type TicketEventsQuery,
  type TicketEventsResponse,
  type TicketResponse,
  type TicketResultResponse,
  type TicketResultsQuery,
  type TicketResultsResponse,
  type TodayPageResponse,
  type UpdateProjectRequest,
  type UpdateTicketRequest,
  validateTaskReadOptions as validateProtocolTaskReadOptions,
} from "@eevee/protocol";
import { type BlobContent, ProjectBlobStore } from "./conversation-blobs.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import {
  type DataDirLayout,
  prepareProjectDirectory,
  projectPaths,
  removeTrash,
  trashProjectDirectory,
} from "./data-dir.ts";
import {
  EngineError,
  guardAsync,
  guardSync,
  parseQueryParams,
  toEngineError,
} from "./engine-error.ts";
import { getProjectMemory, putProjectMemory } from "./engine-memory.ts";
import { expandMessageSkills } from "./engine-skills.ts";
import { type OwnedTaskStream, subscribeTaskStream } from "./engine-task-stream.ts";
import { inProject, type ProjectOpsDeps } from "./project-ops-deps.ts";
import { assertWorkspacesReady } from "./readiness.ts";
import { KeyedSerialQueue } from "./serial-queue.ts";
import type { EngineStore, ProjectDeletion } from "./store.ts";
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
  get(projectId: string): ProjectDetail;
  update(projectId: string, patch: UpdateProjectRequest): Promise<GetProjectResponse>;
  delete(projectId: string): Promise<DeleteProjectResponse>;
  getState(projectId: string): Promise<ProjectState>;
  markTicketSeen(projectId: string, ticketId: string): Promise<TicketResponse>;
  listTicketEvents(
    projectId: string,
    ticketId: string,
    query?: TicketEventsQuery,
  ): Promise<TicketEventsResponse>;
  listTicketAcceptances(
    projectId: string,
    ticketId: string,
    query?: TicketAcceptancesQuery,
  ): Promise<TicketAcceptancesResponse>;
  listTicketResults(
    projectId: string,
    ticketId: string,
    query?: TicketResultsQuery,
  ): Promise<TicketResultsResponse>;
  getTicketResult(projectId: string, ticketId: string, run: number): Promise<TicketResultResponse>;
  getMemory(projectId: string): ProjectMemoryResponse;
  putMemory(projectId: string, input: PutProjectMemoryRequest): ProjectMemoryResponse;
  getUsage(projectId: string): Promise<ProjectUsageResponse>;
  getDailyUsage(projectId: string): Promise<ProjectDailyUsageResponse>;
  getTicketUsage(projectId: string): Promise<ProjectTicketUsageResponse>;
  listFiles(projectId: string, params?: ProjectFilesQuery): Promise<ListProjectFilesResponse>;
  listFileTree(projectId: string, params?: ProjectFileTreeQuery): Promise<ProjectFileTreeResponse>;

  sendRouterMessage(
    projectId: string,
    input: SendMessageRequest,
  ): Promise<SendRouterMessageResponse>;
  listPromptTemplates(projectId: string): Promise<ListPromptTemplatesResponse>;
  pauseRouter(projectId: string): Promise<OkResponse>;
  restoreRouterInputs(projectId: string, id?: number): Promise<RestoreRouterInputsResponse>;
  retryRouter(projectId: string): Promise<OkResponse>;
  compactRouter(
    projectId: string,
    input?: CompactConversationRequest,
  ): Promise<CompactConversationResponse>;
  listRouterEntries(projectId: string, params?: ListEntriesParams): Promise<ListEntriesResponse>;
  watchRouter(
    projectId: string,
    context?: Context,
    window?: ConversationWindow,
  ): Promise<ConversationWatch>;

  listToday(projectId: string): Promise<ListTodayResponse>;
  getToday(projectId: string, date: string): Promise<TodayPageResponse>;
  editToday(projectId: string, date: string, input: EditTodayRequest): Promise<TodayPageResponse>;
  searchToday(
    projectId: string,
    params: { readonly query?: string; readonly todo?: string },
  ): Promise<SearchTodayResponse>;
  listTickets(projectId: string): Promise<ListTicketsResponse>;
  getTicket(projectId: string, ticketId: string): Promise<TicketResponse>;
  createTicket(projectId: string, input: CreateTicketRequest): Promise<TicketResponse>;
  updateTicket(
    projectId: string,
    ticketId: string,
    input: UpdateTicketRequest,
  ): Promise<TicketResponse>;
  sendTicket(
    projectId: string,
    ticketId: string,
    input: SendTicketRequest,
  ): Promise<SendTicketResponse>;
  compactTicket(
    projectId: string,
    ticketId: string,
    conversationId: number,
    input?: CompactConversationRequest,
  ): Promise<CompactConversationResponse>;
  deleteTicket(
    projectId: string,
    ticketId: string,
    input?: DeleteRequest,
  ): Promise<DeleteTicketResponse>;
  conversationBlobs(projectId: string): ProjectBlobStore;
  readBlob(projectId: string, blobId: string): Promise<BlobContent>;
  listInbox(projectId: string): Promise<ListInboxResponse>;
  listTicketEntries(
    projectId: string,
    ticketId: string,
    conversationId: number,
    params?: ListEntriesParams,
  ): Promise<ListEntriesResponse>;
  watchTicket(
    projectId: string,
    ticketId: string,
    conversationId: number,
    context?: Context,
    window?: ConversationWindow,
  ): Promise<ConversationWatch>;
  listProjectTasks(
    projectId: string,
    options?: ListProjectTasksQuery,
  ): Promise<ListProjectTasksResponse>;
  listTasks(
    projectId: string,
    owner: TaskOwner,
    options?: ListTasksQuery,
  ): Promise<ListTasksResponse>;
  readTask(
    projectId: string,
    owner: TaskOwner,
    taskId: string,
    options?: OutputReadOptions,
  ): Promise<ReadTaskResponse>;
  subscribeTaskStream(
    projectId: string,
    owner: TaskOwner,
    taskId: string,
    options?: OutputReadOptions,
  ): Promise<OwnedTaskStream>;
  killTask(projectId: string, owner: TaskOwner, taskId: string): Promise<KillTaskResponse>;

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

function entriesScope(projectId: string, conversationId: "router" | number): string {
  return JSON.stringify([projectId, conversationId]);
}

function toEntriesPage(page: Page<EntryRecord, Cursor>, scope: string): ListEntriesResponse {
  return {
    entries: page.items.map(toEntryRecordPayload),
    ...(page.next === undefined ? {} : { nextCursor: encodeCursor(page.next, scope) }),
  };
}

function prepareEntriesQuery(
  params: ListEntriesParams,
  scope: string,
): {
  readonly query: Omit<EntryQuery, "conversationId">;
  readonly limit: number;
  readonly cursor: ReturnType<typeof decodeCursor> | undefined;
} {
  const validated = parseQueryParams(EntriesQuerySchema, params);
  const limit = validated.limit ?? 50;
  const cursor = validated.cursor === undefined ? undefined : decodeCursor(validated.cursor, scope);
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

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const fields = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${fields.join(",")}}`;
  }
  return JSON.stringify(value);
}

export function submissionFingerprint(input: SendMessageRequest): string {
  const payload = {
    text: input.text ?? "",
    ticket: input.ticket,
    attachments: input.attachments ?? [],
    mode: input.mode ?? "steer",
  };
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

function messageRequest(input: SendMessageRequest) {
  return input.requestId === undefined
    ? undefined
    : { requestId: input.requestId, fingerprint: submissionFingerprint(input) };
}

export function ticketSubmissionFingerprint(input: SendTicketRequest): string {
  const payload = {
    text: input.content ?? "",
    target: input.target,
    attachments: input.attachments ?? [],
    mode: input.mode ?? "steer",
  };
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

function ticketMessageRequest(input: SendTicketRequest) {
  return input.requestId === undefined
    ? undefined
    : { requestId: input.requestId, fingerprint: ticketSubmissionFingerprint(input) };
}

function submissionResponse(result: RouterSubmissionResult): SendRouterMessageResponse {
  return {
    ok: true,
    ...(result.requestId === undefined ? {} : { requestId: result.requestId }),
    submissionId: result.submissionId,
    mode: result.mode,
    ...(result.deduplicated ? { deduplicated: true } : {}),
  };
}

async function prepareMessageContent(
  deps: ProjectOpsDeps,
  projectId: string,
  input: SendMessageRequest,
) {
  const project = deps.requireProject(projectId);
  const rawText = await expandPromptTemplate(
    deps.layout.root,
    project.workspaces,
    input.text ?? "",
  );
  const expandedText =
    rawText.length > 0 ? await expandMessageSkills(deps.skills, projectId, rawText) : "";
  return buildUserMessageContent({
    text: expandedText,
    ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
    workspaces: project.workspaces,
  });
}

async function finishProjectDeletion(
  layout: DataDirLayout,
  store: EngineStore,
  deletion: ProjectDeletion,
): Promise<string | undefined> {
  const trash = await trashProjectDirectory(layout, deletion);
  store.finishProjectDeletion(deletion);
  return trash;
}

export async function sweepDeletedProjects(
  layout: DataDirLayout,
  store: EngineStore,
): Promise<void> {
  for (const deletion of store.listDeletingProjects()) {
    try {
      await finishProjectDeletion(layout, store, deletion);
    } catch (error) {
      console.warn(`Could not finish deletion of project "${deletion.id}":`, error);
    }
  }
  await removeTrash(layout.trashDir);
}

export function createProjectsHandle(deps: ProjectOpsDeps): ProjectsHandle {
  const { assertOpen } = deps;
  const inputQueue = new KeyedSerialQueue();
  const blobStores = new Map<string, { storageId: string; blobs: ProjectBlobStore }>();
  const blobsFor = (projectId: string): ProjectBlobStore => {
    deps.requireProject(projectId);
    const storageId = deps.store.getProjectStorageId(projectId);
    if (storageId === undefined) throw new Error("Missing project storage ID");
    const cached = blobStores.get(projectId);
    if (cached?.storageId === storageId) return cached.blobs;
    const blobs = new ProjectBlobStore(projectPaths(deps.layout, storageId).dir, projectId);
    blobStores.set(projectId, { storageId, blobs });
    return blobs;
  };

  return {
    create: guardAsync(assertOpen, async (input) => {
      await assertWorkspacesReady(input.workspaces);
      let created: ProjectSummary;
      try {
        created = deps.store.transaction(() => {
          const project = deps.store.createProject(input);
          const storageId = deps.store.getProjectStorageId(project.id);
          if (storageId === undefined) throw new Error("Missing project storage ID");
          prepareProjectDirectory(deps.layout, storageId, "create");
          return project;
        });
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
      let updated: ProjectDetail | undefined;
      try {
        updated = deps.store.updateProject(projectId, patch);
      } catch (error) {
        throw toEngineError(error);
      }
      if (updated === undefined) {
        throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
      }
      if (patch.workspaces !== undefined || patch.tools !== undefined || patch.env !== undefined) {
        await deps.mcp.configApplied(projectId);
      }
      return { project: updated };
    }),

    delete: guardAsync(assertOpen, async (projectId) => {
      deps.requireProject(projectId);
      const trash = await deps.pool.deleteProject(projectId, (deletion) =>
        finishProjectDeletion(deps.layout, deps.store, deletion),
      );
      blobStores.delete(projectId);
      if (trash !== undefined) await removeTrash(trash);
      return { ok: true, id: projectId };
    }),

    markTicketSeen: (projectId, ticketId) =>
      inProject(deps, projectId, async (handle) => ({
        ticket: await handle.tickets.markSeen(ticketId),
      })),

    listTicketEvents: (projectId, ticketId, query = {}) =>
      inProject(deps, projectId, (handle) => handle.tickets.events(ticketId, query)),

    listTicketAcceptances: (projectId, ticketId, query) =>
      inProject(deps, projectId, (handle) => handle.tickets.acceptances(ticketId, query)),

    listTicketResults: (projectId, ticketId, query) =>
      inProject(deps, projectId, (handle) => handle.tickets.results(ticketId, query)),

    getTicketResult: (projectId, ticketId, run) =>
      inProject(deps, projectId, async (handle) => ({
        result: await handle.tickets.result(ticketId, run),
      })),

    getState: async (projectId) => {
      const state = await inProject(deps, projectId, (handle) =>
        handle.snapshot(BACKGROUND_CONTEXT),
      );
      deps.pool.cacheState(projectId, state);
      return state;
    },

    getMemory: guardSync(assertOpen, (projectId) => getProjectMemory(deps, projectId)),
    putMemory: guardSync(assertOpen, (projectId, input) =>
      putProjectMemory(deps, projectId, input),
    ),

    getUsage: (projectId) =>
      inProject(deps, projectId, async (handle) => {
        const [report, daily] = await Promise.all([
          handle.usageReport(BACKGROUND_CONTEXT),
          handle.dailyUsage(BACKGROUND_CONTEXT),
        ]);
        return {
          projectId,
          ...report,
          ...(daily.length > 0 ? { daily } : {}),
        };
      }),

    getTicketUsage: (projectId) =>
      inProject(deps, projectId, async (handle) => ({
        projectId,
        tickets: await handle.ticketUsage(BACKGROUND_CONTEXT),
      })),

    getDailyUsage: (projectId) =>
      inProject(deps, projectId, async (handle) => ({
        projectId,
        daily: await handle.dailyUsage(BACKGROUND_CONTEXT),
      })),

    listFiles: guardAsync(assertOpen, async (projectId, params = {}) => {
      const project = deps.requireProject(projectId);
      const validated = parseQueryParams(ProjectFilesQuerySchema, params);
      const { workspace } = validated;
      const root = workspace === undefined ? undefined : project.workspaces[workspace];
      if (workspace !== undefined && root === undefined) {
        throw new EngineError(400, "invalid_workspace", `Unknown workspace index ${workspace}`);
      }
      const files = await deps.workspaceIndex.search(
        root === undefined ? project.workspaces : [root],
        validated.q ?? "",
        validated.limit,
      );
      return {
        files: workspace === undefined ? files : files.map((file) => ({ ...file, workspace })),
      };
    }),

    listFileTree: guardAsync(assertOpen, async (projectId, params = {}) => {
      const project = deps.requireProject(projectId);
      const validated = parseQueryParams(ProjectFileTreeQuerySchema, params);
      return deps.workspaceIndex.listTree(project.workspaces, validated);
    }),

    sendRouterMessage: guardAsync(assertOpen, async (projectId, input) => {
      const mode = input.mode ?? "steer";
      const request = messageRequest(input);
      if (request !== undefined) {
        const receipt = await inProject(deps, projectId, (handle) =>
          handle.router.submission(request.requestId, BACKGROUND_CONTEXT),
        );
        if (receipt !== undefined) {
          return submissionResponse(deduplicatedReceipt(receipt, request.fingerprint));
        }
      }
      const content = await prepareMessageContent(deps, projectId, input);
      const result = await inputQueue.enqueue(projectId, () =>
        inProject(deps, projectId, (handle) =>
          handle.router.send(content, BACKGROUND_CONTEXT, {
            mode,
            ...(input.ticket && { ticket: input.ticket }),
            ...(request === undefined ? {} : { request }),
          }),
        ),
      );
      return request === undefined ? { ok: true } : submissionResponse(result);
    }),

    listPromptTemplates: guardAsync(assertOpen, async (projectId) => {
      const project = deps.requireProject(projectId);
      const templates = await discoverPromptTemplates(deps.layout.root, project.workspaces);
      return {
        templates: templates.map(({ name, description, argumentHint }) => ({
          name,
          description,
          ...(argumentHint === undefined ? {} : { argumentHint }),
        })),
      };
    }),

    pauseRouter: async (projectId) => {
      await inputQueue.enqueue(projectId, () =>
        inProject(deps, projectId, (handle) => handle.router.pause(BACKGROUND_CONTEXT)),
      );
      return { ok: true };
    },

    restoreRouterInputs: (projectId, id) =>
      inputQueue.enqueue(projectId, () =>
        inProject(deps, projectId, (handle) => handle.router.restoreInputs(id, BACKGROUND_CONTEXT)),
      ),

    retryRouter: async (projectId) => {
      await inputQueue.enqueue(projectId, () =>
        inProject(deps, projectId, (handle) => handle.router.retry(BACKGROUND_CONTEXT)),
      );
      return { ok: true };
    },

    compactRouter: async (projectId, input) => {
      const instructions = input?.instructions?.trim() || undefined;
      return inProject(deps, projectId, (handle) =>
        handle.router.compact(instructions, BACKGROUND_CONTEXT),
      );
    },

    listRouterEntries: guardAsync(assertOpen, async (projectId, params = {}) => {
      const scope = entriesScope(projectId, "router");
      const { query, limit, cursor } = prepareEntriesQuery(params, scope);
      return inProject(deps, projectId, async (handle) =>
        blobsFor(projectId).project(
          toEntriesPage(
            await handle.router.entries(query, limit, cursor, BACKGROUND_CONTEXT),
            scope,
          ),
        ),
      );
    }),

    watchRouter: (projectId, context = BACKGROUND_CONTEXT, window) =>
      inProject(deps, projectId, (handle) => handle.router.watch(context, window)),

    listToday: (projectId) =>
      inProject(deps, projectId, async (handle) => ({ pages: await handle.today.list() })),
    getToday: (projectId, date) =>
      inProject(deps, projectId, async (handle) => ({ page: await handle.today.get(date) })),
    editToday: (projectId, date, input) =>
      inProject(deps, projectId, async (handle) => ({
        page: await handle.today.edit(date, input),
      })),
    searchToday: guardAsync(assertOpen, async (projectId, params) => {
      const validated = parseQueryParams(SearchTodayQuerySchema, params);
      return inProject(deps, projectId, async (handle) => ({
        matches: await handle.today.search({
          ...(validated.query === undefined ? {} : { query: validated.query }),
          ...(validated.todo === undefined ? {} : { todo: validated.todo }),
        }),
      }));
    }),
    listTickets: (projectId) =>
      inProject(deps, projectId, async (handle) => ({ tickets: await handle.tickets.list() })),
    getTicket: (projectId, id) =>
      inProject(deps, projectId, async (handle) => ({ ticket: await handle.tickets.get(id) })),
    createTicket: (projectId, input) =>
      inProject(deps, projectId, async (handle) => ({
        ticket: await handle.tickets.create(input),
      })),
    updateTicket: (projectId, id, input) =>
      inProject(deps, projectId, async (handle) => ({
        ticket: await handle.tickets.update(id, input),
      })),
    sendTicket: (projectId, id, input) =>
      inputQueue.enqueue(`${projectId}:${id}`, () =>
        inProject(deps, projectId, async (handle) => {
          const { content = "", target, ...options } = input;
          const request = ticketMessageRequest(input);
          if (request) {
            const receipt = await handle.tickets.submitted(id, target, request);
            if (receipt) return receipt;
          }
          const prepared = await prepareMessageContent(deps, projectId, {
            text: content,
            ...options,
          });
          return handle.tickets.send(id, target, prepared, BACKGROUND_CONTEXT, {
            mode: input.mode ?? "steer",
            ...(request ? { request } : {}),
          });
        }),
      ),
    compactTicket: (projectId, id, conversationId, input) =>
      inProject(deps, projectId, (handle) =>
        handle.tickets.compact(
          id,
          conversationId,
          input?.instructions?.trim() || undefined,
          BACKGROUND_CONTEXT,
        ),
      ),
    deleteTicket: (projectId, id, input) =>
      inProject(deps, projectId, async (handle) => ({
        ok: true,
        id: await handle.tickets.delete(id, BACKGROUND_CONTEXT, input),
      })),
    conversationBlobs: guardSync(assertOpen, (projectId) => blobsFor(projectId)),
    readBlob: guardAsync(assertOpen, (projectId, blobId) => blobsFor(projectId).read(blobId)),
    listInbox: (projectId) =>
      inProject(deps, projectId, async (handle) => ({ inbox: await handle.inbox.list() })),

    listTicketEntries: guardAsync(
      assertOpen,
      async (projectId, ticketId, conversationId, params = {}) => {
        const scope = entriesScope(projectId, conversationId);
        const { query, limit, cursor } = prepareEntriesQuery(params, scope);
        return inProject(deps, projectId, async (handle) =>
          blobsFor(projectId).project(
            toEntriesPage(
              await handle.tickets.entries(
                ticketId,
                conversationId,
                query,
                limit,
                cursor,
                BACKGROUND_CONTEXT,
              ),
              scope,
            ),
          ),
        );
      },
    ),

    watchTicket: (projectId, ticketId, conversationId, context = BACKGROUND_CONTEXT, window) =>
      inProject(deps, projectId, (handle) =>
        handle.tickets.watch(ticketId, conversationId, context, window),
      ),

    listProjectTasks: guardAsync(assertOpen, async (projectId, options) => {
      const validated =
        options === undefined ? undefined : parseQueryParams(ListProjectTasksQuerySchema, options);
      return inProject(deps, projectId, async (handle) => ({
        tasks: [...(await handle.backgroundTasks.listProject(validated, BACKGROUND_CONTEXT))],
      }));
    }),

    listTasks: guardAsync(assertOpen, async (projectId, owner, options) => {
      const validated =
        options === undefined ? undefined : parseQueryParams(ListTasksQuerySchema, options);
      return inProject(deps, projectId, async (handle) => ({
        tasks: [...(await handle.backgroundTasks.list(owner, validated, BACKGROUND_CONTEXT))],
      }));
    }),

    readTask: guardAsync(assertOpen, async (projectId, owner, taskId, options) => {
      validateTaskReadOptions(options);
      return inProject(deps, projectId, (handle) =>
        handle.backgroundTasks.read(owner, taskId, options, BACKGROUND_CONTEXT),
      );
    }),

    subscribeTaskStream: guardAsync(assertOpen, async (projectId, owner, taskId, options) => {
      validateTaskReadOptions(options);
      return inProject(deps, projectId, (handle) =>
        subscribeTaskStream(handle, owner, taskId, options),
      );
    }),

    killTask: (projectId, owner, taskId) =>
      inProject(deps, projectId, async (handle) => ({
        task: await handle.backgroundTasks.kill(owner, taskId, BACKGROUND_CONTEXT),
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
