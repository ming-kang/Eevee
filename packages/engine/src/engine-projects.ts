import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type {
  ContextEdit,
  Cursor,
  EntryId,
  EntryQuery,
  EntryRecord,
  Page,
} from "@earendil-works/pi-durable";
import {
  canonicalJson,
  discoverPromptTemplates,
  errorMessage,
  expandPromptTemplate,
} from "@eevee/agent";
import type { OutputReadOptions, TaskOwner } from "@eevee/core";
import {
  type AnswerQuestionRequest,
  annotationBlock,
  type BackgroundTaskId,
  type CompactConversationRequest,
  type CompactConversationResponse,
  type CreateProjectRequest,
  type DeleteProjectResponse,
  type DeleteRequest,
  type DeleteTicketResponse,
  type EditNoteRequest,
  type EditNoteResponse,
  EntriesQuerySchema,
  type EntryModelMessagePayload,
  type EntryRecordPayload,
  type GetProjectResponse,
  isNoteDate,
  type ListEntriesResponse,
  type ListProjectFilesResponse,
  type ListProjectTasksQuery,
  ListProjectTasksQuerySchema,
  type ListProjectTasksResponse,
  type ListPromptTemplatesResponse,
  type ListTasksQuery,
  ListTasksQuerySchema,
  type ListTasksResponse,
  type ListTicketsResponse,
  type NoteBacklinks,
  type NoteDates,
  NoteId,
  type NoteOutline,
  type NoteResponse,
  type OkResponse,
  type ProjectDailyUsageResponse,
  type ProjectDetail,
  type ProjectFilesQuery,
  ProjectFilesQuerySchema,
  type ProjectFileTreeQuery,
  ProjectFileTreeQuerySchema,
  type ProjectFileTreeResponse,
  type ProjectHistoryCursors,
  ProjectHistoryCursorsSchema,
  type ProjectHistoryPage,
  type ProjectId,
  type ProjectState,
  type ProjectSummary,
  type ProjectTicketUsageResponse,
  type ProjectUsageResponse,
  type QuestionId,
  type QuestionLocation,
  type ReadTaskResponse,
  type ResolveProjectFileQuery,
  ResolveProjectFileQuerySchema,
  type ResolveProjectFileResponse,
  type RestoreRouterInputsResponse,
  type RouterQuestionResponse,
  type ScanOrder,
  type SearchNotesQuery,
  SearchNotesQuerySchema,
  type SearchNotesResponse,
  type SendMessageRequest,
  type SendRouterMessageResponse,
  type StopTicketRequest,
  splitAnnotations,
  type TaskResponse,
  type TicketAcceptancesQuery,
  type TicketAcceptancesResponse,
  type TicketEventsQuery,
  type TicketEventsResponse,
  type TicketId,
  type TicketMentionsQuery,
  type TicketMentionsResponse,
  type TicketResponse,
  type TicketResultResponse,
  type TicketResultsQuery,
  type TicketResultsResponse,
  type UpdateProjectRequest,
  validateTaskReadOptions as validateProtocolTaskReadOptions,
  type WorkerId,
  type WorkerTicketResponse,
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
import { commitConfig } from "./engine-config.ts";
import {
  EngineError,
  guardAsync,
  guardSync,
  parseQueryParams,
  toEngineError,
} from "./engine-error.ts";
import { expandMessageSkills } from "./engine-skills.ts";
import { inProject, type ProjectOpsDeps } from "./project-ops-deps.ts";
import { assertWorkspacesReady } from "./readiness.ts";
import { KeyedSerialQueue } from "./serial-queue.ts";
import type { EngineStore, ProjectDeletion } from "./store.ts";
import { buildUserMessageContent } from "./workspace-attachments.ts";
import { resolveWorkspaceFileRef } from "./workspace-files.ts";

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
  get(projectId: ProjectId): ProjectDetail;
  update(projectId: ProjectId, patch: UpdateProjectRequest): Promise<GetProjectResponse>;
  delete(projectId: ProjectId): Promise<DeleteProjectResponse>;
  getState(projectId: ProjectId): Promise<ProjectState>;
  getHistory(projectId: ProjectId, cursors: ProjectHistoryCursors): Promise<ProjectHistoryPage>;
  markTicketSeen(projectId: ProjectId, ticketId: TicketId): Promise<TicketResponse>;
  listTicketEvents(
    projectId: ProjectId,
    ticketId: TicketId,
    query?: TicketEventsQuery,
  ): Promise<TicketEventsResponse>;
  listTicketAcceptances(
    projectId: ProjectId,
    ticketId: TicketId,
    query?: TicketAcceptancesQuery,
  ): Promise<TicketAcceptancesResponse>;
  listTicketMentions(
    projectId: ProjectId,
    ticketId: TicketId,
    query?: TicketMentionsQuery,
  ): Promise<TicketMentionsResponse>;
  listTicketResults(
    projectId: ProjectId,
    ticketId: TicketId,
    query?: TicketResultsQuery,
  ): Promise<TicketResultsResponse>;
  getWorkerTicket(projectId: ProjectId, workerId: WorkerId): Promise<WorkerTicketResponse>;
  getTicketResult(
    projectId: ProjectId,
    ticketId: TicketId,
    workerId: WorkerId,
  ): Promise<TicketResultResponse>;
  getUsage(projectId: ProjectId): Promise<ProjectUsageResponse>;
  getDailyUsage(projectId: ProjectId): Promise<ProjectDailyUsageResponse>;
  getTicketUsage(projectId: ProjectId): Promise<ProjectTicketUsageResponse>;
  listFiles(projectId: ProjectId, params?: ProjectFilesQuery): Promise<ListProjectFilesResponse>;
  listFileTree(
    projectId: ProjectId,
    params?: ProjectFileTreeQuery,
  ): Promise<ProjectFileTreeResponse>;
  resolveFile(
    projectId: ProjectId,
    ref: ResolveProjectFileQuery,
  ): Promise<ResolveProjectFileResponse>;

  sendRouterMessage(
    projectId: ProjectId,
    input: SendMessageRequest,
  ): Promise<SendRouterMessageResponse>;
  listPromptTemplates(projectId: ProjectId): Promise<ListPromptTemplatesResponse>;
  pauseRouter(projectId: ProjectId): Promise<OkResponse>;
  restoreRouterInputs(projectId: ProjectId, id?: number): Promise<RestoreRouterInputsResponse>;
  retryRouter(projectId: ProjectId): Promise<OkResponse>;
  compactRouter(
    projectId: ProjectId,
    input?: CompactConversationRequest,
  ): Promise<CompactConversationResponse>;
  listRouterEntries(projectId: ProjectId, params?: ListEntriesParams): Promise<ListEntriesResponse>;

  listNoteDates(projectId: ProjectId): Promise<NoteDates>;
  getNotes(projectId: ProjectId, root: string | null): Promise<NoteOutline>;
  getNote(projectId: ProjectId, id: NoteId): Promise<NoteResponse>;
  getNoteBacklinks(projectId: ProjectId, id: NoteId): Promise<NoteBacklinks>;
  editNote(projectId: ProjectId, input: EditNoteRequest): Promise<EditNoteResponse>;
  searchNotes(projectId: ProjectId, params?: SearchNotesQuery): Promise<SearchNotesResponse>;
  listTickets(projectId: ProjectId): Promise<ListTicketsResponse>;
  getTicket(projectId: ProjectId, ticketId: TicketId): Promise<TicketResponse>;
  stopTicket(
    projectId: ProjectId,
    ticketId: TicketId,
    input: StopTicketRequest,
  ): Promise<TicketResponse>;
  deleteTicket(
    projectId: ProjectId,
    ticketId: TicketId,
    input?: DeleteRequest,
  ): Promise<DeleteTicketResponse>;
  conversationBlobs(projectId: ProjectId): ProjectBlobStore;
  readBlob(projectId: ProjectId, blobId: string): Promise<BlobContent>;
  listWorkerEntries(
    projectId: ProjectId,
    ticketId: TicketId,
    workerId: WorkerId,
    params?: ListEntriesParams,
  ): Promise<ListEntriesResponse>;
  listProjectTasks(
    projectId: ProjectId,
    options?: ListProjectTasksQuery,
  ): Promise<ListProjectTasksResponse>;
  listTasks(
    projectId: ProjectId,
    owner: TaskOwner,
    options?: ListTasksQuery,
  ): Promise<ListTasksResponse>;
  readTask(
    projectId: ProjectId,
    owner: TaskOwner,
    taskId: BackgroundTaskId,
    options?: OutputReadOptions,
  ): Promise<ReadTaskResponse>;
  killTask(projectId: ProjectId, owner: TaskOwner, taskId: BackgroundTaskId): Promise<TaskResponse>;

  getQuestion(projectId: ProjectId, questionId: QuestionId): Promise<RouterQuestionResponse>;
  locateQuestion(projectId: ProjectId, questionId: QuestionId): Promise<QuestionLocation>;
  answerQuestion(
    projectId: ProjectId,
    questionId: QuestionId,
    input: AnswerQuestionRequest,
  ): Promise<RouterQuestionResponse>;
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

function entriesScope(projectId: ProjectId, owner: "router" | WorkerId): string {
  return JSON.stringify([projectId, owner]);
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

function validateProjectHistoryCursors(cursors: ProjectHistoryCursors): ProjectHistoryCursors {
  const validated = parseQueryParams(ProjectHistoryCursorsSchema, cursors);
  if (validated.tickets === undefined && validated.questions === undefined) {
    throw new EngineError(400, "invalid_query", "History requires at least one cursor");
  }
  return validated;
}

function validateTaskReadOptions(options?: OutputReadOptions): void {
  if (options === undefined) return;
  try {
    validateProtocolTaskReadOptions(options);
  } catch (error) {
    throw new EngineError(400, "invalid_query", errorMessage(error));
  }
}

function routerSendOptions(input: SendMessageRequest) {
  const { text = "", attachments = [], mode = "steer", requestId } = input;
  const original = { text, ...(attachments.length && { attachments }) };
  if (requestId === undefined) return { mode, original };
  const fingerprint = createHash("sha256")
    .update(canonicalJson({ text, attachments, mode }))
    .digest("hex");
  return { mode, original, request: { requestId, fingerprint } };
}

async function prepareMessageContent(
  deps: ProjectOpsDeps,
  projectId: ProjectId,
  input: SendMessageRequest,
) {
  const project = deps.requireProject(projectId);
  const { annotations, body } = splitAnnotations(input.text ?? "");
  const rawText = await expandPromptTemplate(deps.layout.root, project.workspaces, body);
  const expandedText =
    rawText.length > 0 ? await expandMessageSkills(deps.skills, projectId, rawText) : "";
  const content = await buildUserMessageContent({
    annotations: annotationBlock(annotations),
    text: expandedText,
    ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
    workspaces: project.workspaces,
  });
  deps.requireProject(projectId);
  return content;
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
  const blobStores = new Map<ProjectId, ProjectBlobStore>();
  const blobsFor = (projectId: ProjectId): ProjectBlobStore => {
    deps.requireProject(projectId);
    const cached = blobStores.get(projectId);
    if (cached) return cached;
    const blobs = new ProjectBlobStore(projectPaths(deps.layout, projectId).dir, projectId);
    blobStores.set(projectId, blobs);
    return blobs;
  };

  return {
    create: guardAsync(assertOpen, async (input) => {
      await assertWorkspacesReady(input.workspaces);
      let created: ProjectSummary;
      try {
        created = deps.store.transaction(() => {
          const project = deps.store.createProject(input);
          prepareProjectDirectory(deps.layout, project.id, "create");
          return project;
        });
      } catch (error) {
        throw toEngineError(error);
      }
      deps.pool.notifyProjectCreated(created.id);
      return created;
    }),

    list: guardSync(assertOpen, () => deps.store.listProjects()),

    get: deps.requireProject,

    update: guardAsync(assertOpen, async (projectId, patch) => {
      deps.requireProject(projectId);
      if (patch.workspaces !== undefined) {
        await assertWorkspacesReady(patch.workspaces);
      }
      return commitConfig(deps, projectId, () => {
        let updated: ProjectDetail | undefined;
        try {
          updated = deps.store.updateProject(projectId, patch);
        } catch (error) {
          throw toEngineError(error);
        }
        if (updated === undefined) {
          throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
        }
        return { project: updated };
      });
    }),

    delete: guardAsync(assertOpen, async (projectId) => {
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

    listTicketMentions: (projectId, ticketId, query) =>
      inProject(deps, projectId, (handle) => handle.tickets.mentions(ticketId, query)),

    listTicketResults: (projectId, ticketId, query) =>
      inProject(deps, projectId, (handle) => handle.tickets.results(ticketId, query)),

    getWorkerTicket: (projectId, workerId) =>
      inProject(deps, projectId, async (handle) => ({
        ticketId: await handle.tickets.workerTicket(workerId),
      })),
    getTicketResult: (projectId, ticketId, workerId) =>
      inProject(deps, projectId, async (handle) => ({
        result: await handle.tickets.result(ticketId, workerId),
      })),

    getState: (projectId) =>
      inProject(deps, projectId, (handle) => handle.snapshot(BACKGROUND_CONTEXT)),

    getHistory: guardAsync(assertOpen, async (projectId, cursors) => {
      const validated = validateProjectHistoryCursors(cursors);
      return inProject(deps, projectId, (handle) => handle.history(validated, BACKGROUND_CONTEXT));
    }),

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

    resolveFile: guardAsync(assertOpen, async (projectId, ref) => {
      const { routerEntryId, ...source } = parseQueryParams(ResolveProjectFileQuerySchema, ref);
      const target =
        routerEntryId === undefined
          ? source
          : await inProject(deps, projectId, (handle) =>
              handle.router.fileTarget(routerEntryId, source),
            );
      if (!target)
        throw new EngineError(404, "file_not_found", `Workspace file not found: ${ref.path}`);
      const { workspaces } = deps.requireProject(projectId);
      return { file: await resolveWorkspaceFileRef(workspaces, target) };
    }),

    listFileTree: guardAsync(assertOpen, async (projectId, params = {}) => {
      const project = deps.requireProject(projectId);
      const validated = parseQueryParams(ProjectFileTreeQuerySchema, params);
      return deps.workspaceIndex.listTree(project.workspaces, validated);
    }),

    sendRouterMessage: (projectId, input) =>
      inputQueue.enqueue(projectId, () =>
        inProject(deps, projectId, (handle) =>
          handle.router.send(
            () => prepareMessageContent(deps, projectId, input),
            BACKGROUND_CONTEXT,
            routerSendOptions(input),
          ),
        ),
      ),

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
      using leases = new DisposableStack();
      try {
        const wait = await inputQueue.enqueue(projectId, async () => {
          const project = leases.use(await deps.pool.acquireProject(projectId));
          return project.handle.router.startCompaction(instructions);
        });
        return await wait();
      } catch (error) {
        throw toEngineError(error);
      }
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

    listNoteDates: (projectId) => inProject(deps, projectId, (handle) => handle.notes.dates()),
    getNotes: guardAsync(assertOpen, async (projectId, root) => {
      if (root !== null && !isNoteDate(root)) {
        throw new EngineError(400, "invalid_query", "Expected a valid YYYY-MM-DD date");
      }
      return inProject(deps, projectId, (handle) => handle.notes.outline(root));
    }),
    getNote: (projectId, id) => inProject(deps, projectId, (handle) => handle.notes.get(id)),
    getNoteBacklinks: (projectId, id) =>
      inProject(deps, projectId, (handle) => handle.notes.backlinks(id)),
    editNote: guardAsync(assertOpen, async (projectId, input) => {
      if (input.in != null && !NoteId.is(input.in) && !isNoteDate(input.in)) {
        throw new EngineError(400, "invalid_request", "Expected a valid date or note ID");
      }
      if (input.expectedRevision !== undefined && !Number.isSafeInteger(input.expectedRevision)) {
        throw new EngineError(400, "invalid_request", "Expected a safe integer revision");
      }
      return inProject(deps, projectId, (handle) => handle.notes.edit(input));
    }),
    searchNotes: guardAsync(assertOpen, async (projectId, params = {}) => {
      const validated = parseQueryParams(SearchNotesQuerySchema, params);
      return inProject(deps, projectId, (handle) => handle.notes.search(validated));
    }),
    listTickets: (projectId) =>
      inProject(deps, projectId, async (handle) => ({ tickets: await handle.tickets.list() })),
    getTicket: (projectId, id) =>
      inProject(deps, projectId, async (handle) => ({ ticket: await handle.tickets.get(id) })),
    stopTicket: (projectId, id, input) =>
      inProject(deps, projectId, async (handle) => ({
        ticket: await handle.tickets.stop(id, input),
      })),
    deleteTicket: (projectId, id, input) =>
      inProject(deps, projectId, async (handle) => ({
        ok: true,
        id: await handle.tickets.delete(id, BACKGROUND_CONTEXT, input),
      })),
    conversationBlobs: guardSync(assertOpen, (projectId) => blobsFor(projectId)),
    readBlob: guardAsync(assertOpen, (projectId, blobId) => blobsFor(projectId).read(blobId)),
    listWorkerEntries: guardAsync(
      assertOpen,
      async (projectId, ticketId, workerId, params = {}) => {
        const scope = entriesScope(projectId, workerId);
        const { query, limit, cursor } = prepareEntriesQuery(params, scope);
        return inProject(deps, projectId, async (handle) =>
          blobsFor(projectId).project(
            toEntriesPage(
              await handle.tickets.entries(
                ticketId,
                workerId,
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

    killTask: (projectId, owner, taskId) =>
      inProject(deps, projectId, async (handle) => ({
        task: await handle.backgroundTasks.kill(owner, taskId, BACKGROUND_CONTEXT),
      })),

    getQuestion: (projectId, questionId) =>
      inProject(deps, projectId, async (handle) => ({
        item: await handle.questions.get(questionId, BACKGROUND_CONTEXT),
      })),

    locateQuestion: (projectId, questionId) =>
      inProject(deps, projectId, (handle) =>
        handle.questions.locate(questionId, BACKGROUND_CONTEXT),
      ),

    answerQuestion: (projectId, questionId, input) =>
      inProject(deps, projectId, async (handle) => ({
        item: await handle.questions.answer(questionId, input, BACKGROUND_CONTEXT),
      })),
  };
}
