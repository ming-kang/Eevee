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
  UserInput,
} from "@earendil-works/pi-durable";
import type {
  BackgroundTaskRecord,
  OutputReadOptions,
  OutputSlice,
  TaskManager,
  TaskStream,
} from "@eevee/agent";
import type {
  AnswerInboxRequest,
  CompactConversationResponse,
  CreateTicketRequest,
  DeleteRequest,
  EditTodayRequest,
  InboxId,
  InboxItem,
  ListProjectTasksQuery,
  ListTasksQuery,
  ProjectId,
  ProjectState,
  ProjectTaskItem,
  RestoreRouterInputsResponse,
  RouterSummary,
  SendTicketResponse,
  Ticket,
  TicketAcceptancesQuery,
  TicketAcceptancesResponse,
  TicketEventsResponse,
  TicketResult,
  TicketResultsQuery,
  TicketResultsResponse,
  TodayPage,
  TodaySearchMatch,
  TodaySummary,
  TodayTodoState,
  UpdateTicketRequest,
  WorkerTarget,
} from "@eevee/protocol";
import { type RouterSubmissionReceipt, readInboxItems } from "./docs.ts";
import type { ProjectEventListener } from "./event-feed.ts";
import { type CreateInboxItemInput, createInboxItem, resolveInboxItem } from "./inbox-ops.ts";
import type { McpToolSource } from "./mcp-source.ts";
import type { ProjectConfigSource } from "./project-config.ts";
import {
  ProjectRuntime,
  type RouterSendOptions,
  type RouterSendResult,
} from "./project-runtime.ts";

export {
  deduplicatedReceipt,
  type RouterSendOptions,
  type RouterSendResult,
  type RouterSubmissionResult,
} from "./project-runtime.ts";

import { readTicketEvents } from "./events.ts";
import type { MemoryIndex } from "./memory/records.ts";
import type { MessageSendOptions, SubmissionRequest } from "./submissions.ts";
import {
  killTask,
  listProjectTasks,
  listTasks,
  readTaskOutput,
  subscribeTaskStream,
  type TaskOwner,
} from "./task-ops.ts";
import { submittedTicket } from "./ticket-dispatch.ts";
import { deleteTicket, listTickets, markTicketSeen, readTicket } from "./ticket-ops.ts";
import { listTicketAcceptances, listTicketResults, readTicketResult } from "./ticket-results.ts";
import { editToday, listTodaySummaries, readTodayPage, searchToday } from "./today-ops.ts";
import type { DailyUsageBucket, TicketUsageTotals } from "./usage.ts";
import type { AssertReadyFn } from "./worker-launcher.ts";

export type {
  Cursor,
  EntryQuery,
  EntryRecord,
  Page,
  ScanOrder,
  UserInput,
} from "@earendil-works/pi-durable";
export type {
  BackgroundTaskRecord,
  BackgroundTaskStatus,
  OutputReadOptions,
  OutputSlice,
  TaskStream,
  TaskStreamCallbacks,
  TaskStreamSnapshot,
} from "@eevee/agent";
export type { CreateInboxItemInput } from "./inbox-ops.ts";
export type {
  ResolvedTask,
  TaskOwner,
} from "./task-ops.ts";

export type ProjectContextDirs = {
  readonly globalDir?: string;
  readonly userHomeDir?: string | null;
};

export type OpenProjectDeps = {
  readonly projectId: ProjectId;
  readonly config: ProjectConfigSource;
  readonly models: () => Models;
  readonly mcp?: McpToolSource;
  readonly taskManager?: TaskManager;
  readonly taskLogPath?: (conversationId: ConversationId, taskId: string) => string;
  readonly assertReady?: AssertReadyFn;
  readonly contextDirs?: ProjectContextDirs;
  readonly openMemoryIndex?: () => MemoryIndex;
  readonly settings?: HarnessSettings;
  readonly extensions?: readonly Extension[];
  readonly onReport?: (report: Report) => void;
  readonly onError?: (error: unknown) => void;
};

export type ProjectRouterHandle = {
  send(
    content: UserInput,
    context?: Context,
    options?: RouterSendOptions,
  ): Promise<RouterSendResult>;
  submission(requestId: string, context?: Context): Promise<RouterSubmissionReceipt | undefined>;
  pause(context?: Context): Promise<RouterSummary>;
  restoreInputs(id?: number, context?: Context): Promise<RestoreRouterInputsResponse>;
  retry(context?: Context): Promise<RouterSummary>;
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

export type ProjectTodayHandle = {
  list(context?: Context): Promise<TodaySummary[]>;
  get(date?: string, context?: Context): Promise<TodayPage>;
  edit(date: string | undefined, input: EditTodayRequest, context?: Context): Promise<TodayPage>;
  search(
    input: { readonly query?: string; readonly todo?: TodayTodoState },
    context?: Context,
  ): Promise<TodaySearchMatch[]>;
};

export type ProjectTicketsHandle = {
  list(context?: Context): Promise<Ticket[]>;
  get(ticketId: string, context?: Context): Promise<Ticket>;
  results(
    ticketId: string,
    options?: TicketResultsQuery,
    context?: Context,
  ): Promise<TicketResultsResponse>;
  acceptances(
    ticketId: string,
    options?: TicketAcceptancesQuery,
    context?: Context,
  ): Promise<TicketAcceptancesResponse>;
  result(ticketId: string, run: number, context?: Context): Promise<TicketResult>;
  create(input: CreateTicketRequest, context?: Context): Promise<Ticket>;
  update(ticketId: string, input: UpdateTicketRequest, context?: Context): Promise<Ticket>;
  send(
    ticketId: string,
    target: WorkerTarget,
    content: UserInput,
    context?: Context,
    options?: MessageSendOptions,
  ): Promise<SendTicketResponse>;
  submitted(
    ticketId: string,
    target: WorkerTarget,
    request: SubmissionRequest,
    context?: Context,
  ): Promise<SendTicketResponse | undefined>;
  compact(
    ticketId: string,
    conversationId: number,
    instructions?: string,
    context?: Context,
  ): Promise<CompactConversationResponse>;
  delete(ticketId: string, context?: Context, input?: DeleteRequest): Promise<string>;
  markSeen(ticketId: string, context?: Context): Promise<Ticket>;
  events(
    ticketId: string,
    options?: { readonly before?: number; readonly limit?: number },
    context?: Context,
  ): Promise<TicketEventsResponse>;
  entries(
    ticketId: string,
    conversationId: number,
    query: Omit<EntryQuery, "conversationId">,
    limit: number,
    cursor?: Cursor,
    context?: Context,
  ): Promise<Page<EntryRecord, Cursor>>;
  watch(
    ticketId: string,
    conversationId: number,
    context?: Context,
    window?: ConversationWindow,
  ): Promise<ConversationWatch>;
  observe(
    ticketId: string,
    conversationId: number,
    observer: Observer<ConversationView>,
    context?: Context,
    window?: ConversationWindow,
  ): Promise<Observation<ConversationView>>;
};

export type ProjectTasksHandle = {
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
    taskId: string,
    options?: OutputReadOptions,
    context?: Context,
  ): Promise<{ readonly task: BackgroundTaskRecord; readonly output: OutputSlice }>;
  subscribeStream(
    owner: TaskOwner,
    taskId: string,
    options?: OutputReadOptions,
    context?: Context,
  ): Promise<TaskStream>;
  kill(owner: TaskOwner, taskId: string, context?: Context): Promise<BackgroundTaskRecord>;
};

export type ProjectInboxHandle = {
  list(context?: Context): Promise<InboxItem[]>;
  create(input: CreateInboxItemInput, context?: Context): Promise<InboxItem>;
  answer(inboxId: InboxId, input: AnswerInboxRequest, context?: Context): Promise<InboxItem>;
  dismiss(inboxId: InboxId, context?: Context): Promise<InboxItem>;
};

export type ProjectHandle = {
  readonly harness: Harness;
  readonly root: Conversation;
  readonly tasks: TaskManager;
  readonly router: ProjectRouterHandle;
  readonly today: ProjectTodayHandle;
  readonly tickets: ProjectTicketsHandle;
  readonly backgroundTasks: ProjectTasksHandle;
  readonly inbox: ProjectInboxHandle;
  snapshot(context?: Context): Promise<ProjectState>;
  subscribeEvents(listener: ProjectEventListener): () => void;
  readonly eventSeq: number;
  settled(): Promise<void>;
  readonly busy: boolean;
  usage(context?: Context): Promise<UsageState>;
  usageReport(context?: Context): ReturnType<ProjectRuntime["usageReport"]>;
  dailyUsage(context?: Context): Promise<DailyUsageBucket[]>;
  ticketUsage(context?: Context): Promise<Record<string, TicketUsageTotals>>;
  configApplied(context?: Context): Promise<void>;
  close(): Promise<void>;
};

export async function openProject(storage: Storage, deps: OpenProjectDeps): Promise<ProjectHandle> {
  const runtime = new ProjectRuntime(deps);
  const { harness, root } = await runtime.start(storage);

  async function compact(
    conversation: Conversation,
    instructions: string | undefined,
    context: Context,
  ): Promise<CompactConversationResponse> {
    const task = await conversation.compact(instructions, context);
    const {
      state: { outcome },
    } = await harness.waitForTask(task, context);
    if (outcome.status !== "completed") {
      return { ok: true, compacted: false, reason: `Compaction ${outcome.status}.` };
    }
    if (outcome.result.entryId === undefined && outcome.result.submissionId === undefined) {
      return { ok: true, compacted: false, reason: "Not enough conversation history to compact." };
    }
    return { ok: true, compacted: true };
  }

  const router: ProjectRouterHandle = {
    send: (content, context = BACKGROUND_CONTEXT, options) =>
      runtime.sendRouterMessage(content, context, options),
    submission: (requestId, context = BACKGROUND_CONTEXT) =>
      runtime.findRouterSubmission(requestId, context),
    pause: (context = BACKGROUND_CONTEXT) => runtime.pauseRouter(context),
    restoreInputs: (id, context = BACKGROUND_CONTEXT) => runtime.restoreRouterInputs(id, context),
    retry: (context = BACKGROUND_CONTEXT) => runtime.retryRouter(context),
    compact: (instructions, context = BACKGROUND_CONTEXT) => compact(root, instructions, context),
    entries: (query, limit, cursor, context = BACKGROUND_CONTEXT) =>
      root.entries(query, limit, cursor, context),
    watch: (context = BACKGROUND_CONTEXT, window) => root.watch(context, window),
    observe: (observer, context = BACKGROUND_CONTEXT, window) =>
      harness.observeConversation(root.id, observer, context, window),
  };

  const today: ProjectTodayHandle = {
    list: (context = BACKGROUND_CONTEXT) => listTodaySummaries(harness, context),
    get: (date, context = BACKGROUND_CONTEXT) => readTodayPage(harness, date, context),
    edit: async (date, input, context = BACKGROUND_CONTEXT) =>
      (await editToday(harness, date, input, context)).page,
    search: (input, context = BACKGROUND_CONTEXT) => searchToday(harness, input, context),
  };

  const tickets: ProjectTicketsHandle = {
    list: (context = BACKGROUND_CONTEXT) => listTickets(harness, context),
    get: (ticketId, context = BACKGROUND_CONTEXT) => readTicket(harness, ticketId, context),
    results: (id, options = {}, context = BACKGROUND_CONTEXT) =>
      listTicketResults(harness, id, options, context),
    acceptances: (id, options = {}, context = BACKGROUND_CONTEXT) =>
      listTicketAcceptances(harness, id, options, context),
    result: (id, run, context = BACKGROUND_CONTEXT) => readTicketResult(harness, id, run, context),
    create: (input, context = BACKGROUND_CONTEXT) => runtime.createTicket(input, context),
    update: (ticketId, input, context = BACKGROUND_CONTEXT) =>
      runtime.updateTicket(ticketId, input, context, { by: "user" }),
    send: (ticketId, target, content, context = BACKGROUND_CONTEXT, options) =>
      runtime.sendTicket(ticketId, target, content, context, { ...options, by: "user" }),
    submitted: (ticketId, target, request, context = BACKGROUND_CONTEXT) =>
      submittedTicket(harness, ticketId, target, request, context),
    compact: async (ticketId, conversationId, instructions, context = BACKGROUND_CONTEXT) =>
      compact(
        await runtime.resolveTicketConversation(ticketId, conversationId, context, "compact"),
        instructions,
        context,
      ),
    delete: (ticketId, context = BACKGROUND_CONTEXT, input) =>
      deleteTicket(harness, ticketId, context, input),
    markSeen: (ticketId, context = BACKGROUND_CONTEXT) =>
      markTicketSeen(harness, ticketId, context),
    events: (ticketId, options = {}, context = BACKGROUND_CONTEXT) =>
      readTicketEvents(harness, ticketId, options, context),
    entries: async (ticketId, conversationId, query, limit, cursor, context = BACKGROUND_CONTEXT) =>
      (await runtime.resolveTicketConversation(ticketId, conversationId, context)).entries(
        query,
        limit,
        cursor,
        context,
      ),
    watch: async (ticketId, conversationId, context = BACKGROUND_CONTEXT, window) =>
      (await runtime.resolveTicketConversation(ticketId, conversationId, context)).watch(
        context,
        window,
      ),
    observe: async (ticketId, conversationId, observer, context = BACKGROUND_CONTEXT, window) => {
      const conversation = await runtime.resolveTicketConversation(
        ticketId,
        conversationId,
        context,
      );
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

  const inbox: ProjectInboxHandle = {
    list: (context = BACKGROUND_CONTEXT) => readInboxItems(harness, context),
    create: (input, context = BACKGROUND_CONTEXT) => createInboxItem(harness, input, context),
    answer: (inboxId, input, context = BACKGROUND_CONTEXT) =>
      resolveInboxItem(harness, inboxId, { ...input, action: "answer" }, context),
    dismiss: (inboxId, context = BACKGROUND_CONTEXT) =>
      resolveInboxItem(harness, inboxId, { action: "dismiss" }, context),
  };

  return {
    harness,
    root,
    tasks: runtime.tasks,
    router,
    today,
    tickets,
    backgroundTasks,
    inbox,
    snapshot: (context = BACKGROUND_CONTEXT) => runtime.snapshot(context),
    subscribeEvents: (listener) => runtime.subscribeEvents(listener),
    get eventSeq() {
      return runtime.eventSeq;
    },
    settled: () => runtime.settled(),
    get busy() {
      return runtime.busy;
    },
    usage: async (context = BACKGROUND_CONTEXT) => (await runtime.usageReport(context)).usage,
    usageReport: (context = BACKGROUND_CONTEXT) => runtime.usageReport(context),
    dailyUsage: (context = BACKGROUND_CONTEXT) => runtime.dailyUsage(context),
    ticketUsage: (context = BACKGROUND_CONTEXT) => runtime.ticketUsage(context),
    configApplied: (context = BACKGROUND_CONTEXT) => runtime.configApplied(context),
    close: () => runtime.close(),
  };
}
