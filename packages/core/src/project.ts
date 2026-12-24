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
  FileThreadsQuery,
  FileThreadsResponse,
  ListProjectTasksQuery,
  ListTasksQuery,
  MarkRequest,
  ProjectHistoryCursor,
  ProjectHistoryPage,
  ProjectId,
  ProjectState,
  ProjectTaskItem,
  QuestionId,
  QuestionLocation,
  RestoreRouterInputsResponse,
  RouterQuestion,
  SearchTicketsQuery,
  SearchTicketsResponse,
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
  TreePage,
  TreeQuery,
  WorkerId,
} from "@eevee/protocol";
import { readRouterQuestion, readRouterQuestions } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { ProjectEventListener } from "./event-feed.ts";
import { readTicketEvents } from "./events.ts";
import { setMark } from "./history/marks.ts";
import type { RouterHistoryIndex } from "./history/records.ts";
import { readFileThreads } from "./history/threads.ts";
import { readTree } from "./history/tree.ts";
import type { McpToolSource } from "./mcp-source.ts";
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
import {
  type RouterDraft,
  type RouterInput,
  type RouterSendOptions,
  readRouterMessage,
  restoreRouterInputs,
} from "./submissions.ts";
import {
  killTask,
  listProjectTasks,
  listTasks,
  readTaskOutput,
  subscribeTaskStream,
  type TaskOwner,
} from "./task-ops.ts";
import { listTicketMentions } from "./ticket-mentions.ts";
import {
  deleteTicket,
  listTickets,
  markTicketSeen,
  readTicket,
  updateTicketAside,
} from "./ticket-ops.ts";
import { listTicketAcceptances, listTicketResults, readTicketResult } from "./ticket-results.ts";
import { searchTickets } from "./ticket-search.ts";
import { workerTicketId } from "./ticket-store.ts";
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
  tree(query?: TreeQuery, context?: Context): Promise<TreePage>;
  fileThreads(query: FileThreadsQuery, context?: Context): Promise<FileThreadsResponse>;
  mark(input: MarkRequest, context?: Context): Promise<void>;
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
  restoreInputs(id?: number, context?: Context): Promise<RestoreRouterInputsResponse>;
  message(entryId: number, context?: Context): Promise<RouterDraft>;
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

type ProjectTicketsHandle = {
  list(context?: Context): Promise<Ticket[]>;
  search(query: SearchTicketsQuery, context?: Context): Promise<SearchTicketsResponse>;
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
  setAside(ticketId: TicketId, aside: boolean, context?: Context): Promise<Ticket>;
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
  readonly tickets: ProjectTicketsHandle;
  readonly backgroundTasks: ProjectTasksHandle;
  readonly questions: ProjectQuestionsHandle;
  snapshot(context?: Context): Promise<ProjectState>;
  history(cursor: ProjectHistoryCursor, context?: Context): Promise<ProjectHistoryPage>;
  subscribeEvents(listener: ProjectEventListener): () => void;
  settled(): Promise<void>;
  readonly busy: boolean;
  needsRecovery(context?: Context): Promise<boolean>;
  canEvict(context?: Context): Promise<boolean>;
  usageReport(context?: Context): ReturnType<ProjectRuntime["usageReport"]>;
  ticketUsage(context?: Context): ReturnType<ProjectRuntime["ticketUsage"]>;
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
        return {
          ok: true,
          compacted: false,
          reason: outcome.status === "aborted" ? "stopped" : "failed",
          ...("error" in outcome && outcome.error && { detail: outcome.error.message }),
        };
      }
      if (outcome.result.entryId === undefined && outcome.result.submissionId === undefined) {
        return { ok: true, compacted: false, reason: "too_short" };
      }
      return { ok: true, compacted: true };
    };
  }

  function historyAccess() {
    if (!runtime.historyIndex) throw new ProjectError("not_ready", "History is unavailable.");
    return runtime.historyIndex;
  }

  const router: ProjectRouterHandle = {
    work: runtime.work,
    tree: async (query = {}, context = BACKGROUND_CONTEXT) =>
      readTree(await historyAccess()(context), query, runtime.readable),
    fileThreads: async (query, context = BACKGROUND_CONTEXT) =>
      readFileThreads(await historyAccess()(context), query),
    mark: async (input, context = BACKGROUND_CONTEXT) =>
      setMark(harness, historyAccess(), "user", input, context),
    send: (input, context = BACKGROUND_CONTEXT, options) =>
      runtime.sendRouterMessage(input, context, options),
    fileTarget: (entryId, ref, context = BACKGROUND_CONTEXT) =>
      runtime.routerFileTarget(entryId, ref, context),
    restoreInputs: (id, context = BACKGROUND_CONTEXT) =>
      restoreRouterInputs(harness, root, id, context),
    message: (entryId, context = BACKGROUND_CONTEXT) =>
      readRouterMessage(harness, root, entryId, context),
    retry: (context = BACKGROUND_CONTEXT) => retryRouter(harness, root, context),
    startCompaction,
    compact: async (instructions, context) => (await startCompaction(instructions, context))(),
    entries: (query, limit, cursor, context = BACKGROUND_CONTEXT) =>
      root.entries(query, limit, cursor, context),
    watch: (context = BACKGROUND_CONTEXT, window) => root.watch(context, window),
    observe: (observer, context = BACKGROUND_CONTEXT, window) =>
      harness.observeConversation(root.id, observer, context, window),
  };

  const tickets: ProjectTicketsHandle = {
    list: (context = BACKGROUND_CONTEXT) => listTickets(harness, context),
    search: (query, context = BACKGROUND_CONTEXT) => searchTickets(harness, query, context),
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
    setAside: (ticketId, aside, context = BACKGROUND_CONTEXT) =>
      updateTicketAside(harness, ticketId, aside, context),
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
    tickets,
    backgroundTasks,
    questions,
    snapshot: (context = BACKGROUND_CONTEXT) => runtime.snapshot(context),
    history: (cursor, context = BACKGROUND_CONTEXT) => readProjectHistory(harness, cursor, context),
    subscribeEvents: (listener) => runtime.subscribeEvents(listener),
    settled: () => runtime.settled(),
    get busy() {
      return runtime.busy;
    },
    needsRecovery: (context = BACKGROUND_CONTEXT) => runtime.needsRecovery(context),
    canEvict: (context = BACKGROUND_CONTEXT) => runtime.canEvict(context),
    usageReport: (context = BACKGROUND_CONTEXT) => runtime.usageReport(context),
    ticketUsage: (context = BACKGROUND_CONTEXT) => runtime.ticketUsage(context),
    get configStatus() {
      return runtime.configStatus;
    },
    configApplied: (context = BACKGROUND_CONTEXT) => runtime.configApplied(context),
    close: () => runtime.close(),
  };
}
