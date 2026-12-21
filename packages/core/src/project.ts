import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type {
  Conversation,
  ConversationId,
  ConversationView,
  ConversationWatch,
  ConversationWindow,
  Cursor,
  EntryQuery,
  EntryRecord,
  Extension,
  Harness,
  HarnessSettings,
  Observation,
  Observer,
  Page,
  Report,
  Storage,
  UsageState,
} from "@earendil-works/pi-durable";
import type {
  BackgroundTaskRecord,
  OutputReadOptions,
  OutputSlice,
  TaskManager,
  TaskStream,
} from "@eevee/agent";
import type {
  AnswerQuestionRequest,
  BackgroundTaskId,
  CompactConversationResponse,
  DeleteRequest,
  EditNoteRequest,
  EditNoteResponse,
  ListProjectTasksQuery,
  ListTasksQuery,
  NoteBacklinks,
  NoteDates,
  NoteId,
  NoteOutline,
  NoteResponse,
  ProjectHistoryCursors,
  ProjectHistoryPage,
  ProjectId,
  ProjectState,
  ProjectTaskItem,
  QuestionId,
  QuestionLocation,
  RestoreRouterInputsResponse,
  RouterQuestion,
  SearchNotesQuery,
  SearchNotesResponse,
  SendRouterMessageResponse,
  StopTicketRequest,
  Ticket,
  TicketAcceptancesQuery,
  TicketAcceptancesResponse,
  TicketEventsResponse,
  TicketId,
  TicketMentionsQuery,
  TicketMentionsResponse,
  TicketResult,
  TicketResultsQuery,
  TicketResultsResponse,
  WorkerId,
} from "@eevee/protocol";
import { readRouterQuestion, readRouterQuestions } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { ProjectEventListener } from "./event-feed.ts";
import { readTicketEvents } from "./events.ts";
import type { RouterHistoryIndex } from "./history/records.ts";
import type { McpToolSource } from "./mcp-source.ts";
import { noteBacklinks } from "./note-backlinks.ts";
import { editNote, getNote, noteDates, noteOutline, searchNotes } from "./notes.ts";
import type { ProjectConfigSource } from "./project-config.ts";
import { readProjectHistory } from "./project-history.ts";
import { ProjectRuntime } from "./project-runtime.ts";
import { locateQuestion } from "./question-location.ts";
import {
  answerRouterQuestion,
  type CreateRouterQuestionInput,
  createRouterQuestion,
} from "./question-ops.ts";
import { retryRouter } from "./router-retry.ts";
import { type RouterInput, type RouterSendOptions, restoreRouterInputs } from "./submissions.ts";
import {
  killTask,
  listProjectTasks,
  listTasks,
  readTaskOutput,
  subscribeTaskStream,
  type TaskOwner,
} from "./task-ops.ts";
import { listTicketMentions } from "./ticket-mentions.ts";
import { deleteTicket, listTickets, markTicketSeen, readTicket } from "./ticket-ops.ts";
import { listTicketAcceptances, listTicketResults, readTicketResult } from "./ticket-results.ts";
import { workerTicketId } from "./ticket-store.ts";
import type { DailyUsageBucket, TicketUsageTotals } from "./usage.ts";
import type { AssertReadyFn } from "./worker-launcher.ts";
import type { WorkspaceFileRef, WorkspacePath } from "./workspace-paths.ts";

export type { UserInput } from "@earendil-works/pi-durable";
export type { OutputReadOptions } from "@eevee/agent";
export type { TaskOwner } from "./task-ops.ts";

type ProjectContextDirs = {
  readonly globalDir?: string;
  readonly userHomeDir?: string | null;
};

export type OpenProjectDeps = {
  readonly projectId: ProjectId;
  readonly allowSessionCreation?: boolean;
  readonly onSessionVerified?: () => void | Promise<void>;
  readonly config: ProjectConfigSource;
  readonly models: () => Models;
  readonly mcp?: McpToolSource;
  readonly taskManager?: TaskManager;
  readonly taskLogPath?: (conversationId: ConversationId, taskId: BackgroundTaskId) => string;
  readonly assertReady?: AssertReadyFn;
  readonly contextDirs?: ProjectContextDirs;
  readonly openRouterIndex?: () => RouterHistoryIndex;
  readonly settings?: HarnessSettings;
  readonly extensions?: readonly Extension[];
  readonly onReport?: (report: Report) => void;
  readonly onError?: (error: unknown) => void;
};

type ProjectRouterHandle = {
  readonly work: ProjectRuntime["work"];
  send(
    input: RouterInput,
    context?: Context,
    options?: RouterSendOptions,
  ): Promise<SendRouterMessageResponse>;
  fileTarget(
    entryId: number,
    ref: WorkspaceFileRef,
    context?: Context,
  ): Promise<WorkspacePath | undefined>;
  pause(context?: Context): Promise<void>;
  restoreInputs(id?: number, context?: Context): Promise<RestoreRouterInputsResponse>;
  retry(context?: Context): Promise<void>;
  startCompaction(
    instructions?: string,
    context?: Context,
  ): Promise<() => Promise<CompactConversationResponse>>;
  compact(instructions?: string, context?: Context): Promise<CompactConversationResponse>;
  entries(
    query: Omit<EntryQuery, "conversationId">,
    limit: number,
    cursor?: Cursor,
    context?: Context,
  ): Promise<Page<EntryRecord, Cursor>>;
  watch(context?: Context, window?: ConversationWindow): Promise<ConversationWatch>;
  observe(
    observer: Observer<ConversationView>,
    context?: Context,
    window?: ConversationWindow,
  ): Promise<Observation<ConversationView>>;
};

type ProjectNotesHandle = {
  dates(context?: Context): Promise<NoteDates>;
  outline(root: string | null, context?: Context): Promise<NoteOutline>;
  get(id: NoteId, context?: Context): Promise<NoteResponse>;
  edit(input: EditNoteRequest, context?: Context): Promise<EditNoteResponse>;
  search(input: SearchNotesQuery, context?: Context): Promise<SearchNotesResponse>;
  backlinks(id: NoteId, context?: Context): Promise<NoteBacklinks>;
};

type ProjectTicketsHandle = {
  list(context?: Context): Promise<Ticket[]>;
  get(ticketId: TicketId, context?: Context): Promise<Ticket>;
  results(
    ticketId: TicketId,
    options?: TicketResultsQuery,
    context?: Context,
  ): Promise<TicketResultsResponse>;
  acceptances(
    ticketId: TicketId,
    options?: TicketAcceptancesQuery,
    context?: Context,
  ): Promise<TicketAcceptancesResponse>;
  mentions(
    ticketId: TicketId,
    options?: TicketMentionsQuery,
    context?: Context,
  ): Promise<TicketMentionsResponse>;
  workerTicket(workerId: WorkerId, context?: Context): Promise<TicketId>;
  result(ticketId: TicketId, workerId: WorkerId, context?: Context): Promise<TicketResult>;
  stop(ticketId: TicketId, input: StopTicketRequest, context?: Context): Promise<Ticket>;
  delete(ticketId: TicketId, context?: Context, input?: DeleteRequest): Promise<TicketId>;
  markSeen(ticketId: TicketId, context?: Context): Promise<Ticket>;
  events(
    ticketId: TicketId,
    options?: { readonly before?: number; readonly limit?: number },
    context?: Context,
  ): Promise<TicketEventsResponse>;
  entries(
    ticketId: TicketId,
    workerId: WorkerId,
    query: Omit<EntryQuery, "conversationId">,
    limit: number,
    cursor?: Cursor,
    context?: Context,
  ): Promise<Page<EntryRecord, Cursor>>;
  watch(
    ticketId: TicketId,
    workerId: WorkerId,
    context?: Context,
    window?: ConversationWindow,
  ): Promise<ConversationWatch>;
  observe(
    ticketId: TicketId,
    workerId: WorkerId,
    observer: Observer<ConversationView>,
    context?: Context,
    window?: ConversationWindow,
  ): Promise<Observation<ConversationView>>;
};

type ProjectTasksHandle = {
  list(
    owner: TaskOwner,
    options?: ListTasksQuery,
    context?: Context,
  ): Promise<readonly BackgroundTaskRecord[]>;
  listProject(
    options?: ListProjectTasksQuery,
    context?: Context,
  ): Promise<readonly ProjectTaskItem[]>;
  read(
    owner: TaskOwner,
    taskId: BackgroundTaskId,
    options?: OutputReadOptions,
    context?: Context,
  ): Promise<{ readonly task: BackgroundTaskRecord; readonly output: OutputSlice }>;
  subscribeStream(
    owner: TaskOwner,
    taskId: BackgroundTaskId,
    options?: OutputReadOptions,
    context?: Context,
  ): Promise<TaskStream>;
  kill(
    owner: TaskOwner,
    taskId: BackgroundTaskId,
    context?: Context,
  ): Promise<BackgroundTaskRecord>;
};

type ProjectQuestionsHandle = {
  get(id: QuestionId, context?: Context): Promise<RouterQuestion>;
  locate(id: QuestionId, context?: Context): Promise<QuestionLocation>;
  list(context?: Context): Promise<RouterQuestion[]>;
  create(input: CreateRouterQuestionInput, context?: Context): Promise<RouterQuestion>;
  answer(
    questionId: QuestionId,
    input: AnswerQuestionRequest,
    context?: Context,
  ): Promise<RouterQuestion>;
};

export type ProjectHandle = {
  readonly harness: Harness;
  readonly root: Conversation;
  readonly tasks: TaskManager;
  readonly router: ProjectRouterHandle;
  readonly notes: ProjectNotesHandle;
  readonly tickets: ProjectTicketsHandle;
  readonly backgroundTasks: ProjectTasksHandle;
  readonly questions: ProjectQuestionsHandle;
  snapshot(context?: Context): Promise<ProjectState>;
  history(cursors: ProjectHistoryCursors, context?: Context): Promise<ProjectHistoryPage>;
  subscribeEvents(listener: ProjectEventListener): () => void;
  settled(): Promise<void>;
  readonly busy: boolean;
  needsRecovery(context?: Context): Promise<boolean>;
  canEvict(context?: Context): Promise<boolean>;
  usage(context?: Context): Promise<UsageState>;
  usageReport(context?: Context): ReturnType<ProjectRuntime["usageReport"]>;
  dailyUsage(context?: Context): Promise<DailyUsageBucket[]>;
  ticketUsage(context?: Context): Promise<Record<string, TicketUsageTotals>>;
  readonly configStatus: ProjectRuntime["configStatus"];
  configApplied(context?: Context): Promise<void>;
  close(): Promise<void>;
};

export async function openProject(storage: Storage, deps: OpenProjectDeps): Promise<ProjectHandle> {
  const runtime = new ProjectRuntime(deps);
  const { harness, root } = await runtime.start(storage);

  async function startCompaction(instructions?: string, context = BACKGROUND_CONTEXT) {
    const task = await root.compact(instructions, context);
    return async (): Promise<CompactConversationResponse> => {
      const {
        state: { outcome },
      } = await harness.waitForTask(task, context);
      if (outcome.status !== "completed") {
        return { ok: true, compacted: false, reason: `Compaction ${outcome.status}.` };
      }
      if (outcome.result.entryId === undefined && outcome.result.submissionId === undefined) {
        return {
          ok: true,
          compacted: false,
          reason: "Not enough conversation history to compact.",
        };
      }
      return { ok: true, compacted: true };
    };
  }

  const router: ProjectRouterHandle = {
    work: runtime.work,
    send: (input, context = BACKGROUND_CONTEXT, options) =>
      runtime.sendRouterMessage(input, context, options),
    fileTarget: (entryId, ref, context = BACKGROUND_CONTEXT) =>
      runtime.routerFileTarget(entryId, ref, context),
    pause: (context = BACKGROUND_CONTEXT) => root.abort(context),
    restoreInputs: (id, context = BACKGROUND_CONTEXT) =>
      restoreRouterInputs(harness, root, id, context),
    retry: (context = BACKGROUND_CONTEXT) => retryRouter(harness, root, context),
    startCompaction,
    compact: async (instructions, context) => (await startCompaction(instructions, context))(),
    entries: (query, limit, cursor, context = BACKGROUND_CONTEXT) =>
      root.entries(query, limit, cursor, context),
    watch: (context = BACKGROUND_CONTEXT, window) => root.watch(context, window),
    observe: (observer, context = BACKGROUND_CONTEXT, window) =>
      harness.observeConversation(root.id, observer, context, window),
  };

  const notes: ProjectNotesHandle = {
    dates: (context = BACKGROUND_CONTEXT) => noteDates(harness, context),
    outline: (root, context = BACKGROUND_CONTEXT) => noteOutline(harness, root, context),
    get: (id, context = BACKGROUND_CONTEXT) => getNote(harness, id, context),
    edit: (input, context = BACKGROUND_CONTEXT) => editNote(harness, input, context),
    search: (input, context = BACKGROUND_CONTEXT) => searchNotes(harness, input, context),
    backlinks: (id, context = BACKGROUND_CONTEXT) =>
      noteBacklinks(harness, root, id, context, runtime.historyIndex),
  };

  const tickets: ProjectTicketsHandle = {
    list: (context = BACKGROUND_CONTEXT) => listTickets(harness, context),
    get: (ticketId, context = BACKGROUND_CONTEXT) => readTicket(harness, ticketId, context),
    results: (id, options = {}, context = BACKGROUND_CONTEXT) =>
      listTicketResults(harness, id, options, context),
    acceptances: (id, options = {}, context = BACKGROUND_CONTEXT) =>
      listTicketAcceptances(harness, id, options, context),
    mentions: (id, options = {}, context = BACKGROUND_CONTEXT) =>
      listTicketMentions(harness, root, deps.projectId, id, options, context),
    workerTicket: (workerId, context = BACKGROUND_CONTEXT) =>
      workerTicketId(harness, workerId, context),
    result: (id, workerId, context = BACKGROUND_CONTEXT) =>
      readTicketResult(harness, id, workerId, context),
    stop: (id, input, context = BACKGROUND_CONTEXT) => runtime.stopTicket(id, input, context),
    delete: (ticketId, context = BACKGROUND_CONTEXT, input) =>
      deleteTicket(harness, ticketId, context, input),
    markSeen: (ticketId, context = BACKGROUND_CONTEXT) =>
      markTicketSeen(harness, ticketId, context),
    events: (ticketId, options = {}, context = BACKGROUND_CONTEXT) =>
      readTicketEvents(harness, ticketId, options, context),
    entries: async (ticketId, workerId, query, limit, cursor, context = BACKGROUND_CONTEXT) =>
      (await runtime.resolveTicketConversation(ticketId, workerId, context)).entries(
        query,
        limit,
        cursor,
        context,
      ),
    watch: async (ticketId, workerId, context = BACKGROUND_CONTEXT, window) =>
      (await runtime.resolveTicketConversation(ticketId, workerId, context)).watch(context, window),
    observe: async (ticketId, workerId, observer, context = BACKGROUND_CONTEXT, window) => {
      const conversation = await runtime.resolveTicketConversation(ticketId, workerId, context);
      return harness.observeConversation(conversation.id, observer, context, window);
    },
  };

  const backgroundTasks: ProjectTasksHandle = {
    list: (owner, options, context = BACKGROUND_CONTEXT) =>
      listTasks(harness, owner, options, context, runtime.tasks),
    listProject: (options, context = BACKGROUND_CONTEXT) =>
      listProjectTasks(harness, options, context, runtime.tasks),
    read: (owner, taskId, options, context = BACKGROUND_CONTEXT) =>
      readTaskOutput(harness, runtime.tasks, owner, taskId, options, context),
    subscribeStream: (owner, taskId, options, context = BACKGROUND_CONTEXT) =>
      subscribeTaskStream(harness, runtime.tasks, owner, taskId, options, context),
    kill: (owner, taskId, context = BACKGROUND_CONTEXT) =>
      killTask(harness, runtime.tasks, owner, taskId, context),
  };

  const questions: ProjectQuestionsHandle = {
    get: async (id, context = BACKGROUND_CONTEXT) => {
      const question = await readRouterQuestion(harness, id, context);
      if (!question) throw new ProjectError("question_not_found", `Unknown question ${id}`);
      return question;
    },
    locate: (id, context = BACKGROUND_CONTEXT) => locateQuestion(harness, root, id, context),
    list: (context = BACKGROUND_CONTEXT) => readRouterQuestions(harness, context),
    create: (input, context = BACKGROUND_CONTEXT) => createRouterQuestion(harness, input, context),
    answer: (questionId, input, context = BACKGROUND_CONTEXT) =>
      answerRouterQuestion(harness, questionId, input, context),
  };

  return {
    harness,
    root,
    tasks: runtime.tasks,
    router,
    notes,
    tickets,
    backgroundTasks,
    questions,
    snapshot: (context = BACKGROUND_CONTEXT) => runtime.snapshot(context),
    history: (cursors, context = BACKGROUND_CONTEXT) =>
      readProjectHistory(harness, cursors, context),
    subscribeEvents: (listener) => runtime.subscribeEvents(listener),
    settled: () => runtime.settled(),
    get busy() {
      return runtime.busy;
    },
    needsRecovery: (context = BACKGROUND_CONTEXT) => runtime.needsRecovery(context),
    canEvict: (context = BACKGROUND_CONTEXT) => runtime.canEvict(context),
    usage: async (context = BACKGROUND_CONTEXT) => (await runtime.usageReport(context)).usage,
    usageReport: (context = BACKGROUND_CONTEXT) => runtime.usageReport(context),
    dailyUsage: (context = BACKGROUND_CONTEXT) => runtime.dailyUsage(context),
    ticketUsage: (context = BACKGROUND_CONTEXT) => runtime.ticketUsage(context),
    get configStatus() {
      return runtime.configStatus;
    },
    configApplied: (context = BACKGROUND_CONTEXT) => runtime.configApplied(context),
    close: () => runtime.close(),
  };
}
