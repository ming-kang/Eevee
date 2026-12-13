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
  MemoryLeafStore,
  MemorySearchInput,
  MemorySearchResult,
  MemoryZoomInput,
  MemoryZoomResult,
} from "@eevee/memory";
import type {
  AnswerInboxRequest,
  CompactConversationResponse,
  CreateTicketRequest,
  DeleteRequest,
  EditTodayRequest,
  InboxId,
  InboxItem,
  ProjectId,
  ProjectState,
  ProjectTaskItem,
  RestoreRouterInputsResponse,
  RouterSummary,
  Ticket,
  TicketEventsResponse,
  TodayPage,
  TodaySearchMatch,
  TodaySummary,
  TodayTodoState,
  UpdateTicketRequest,
} from "@eevee/protocol";
import { type RouterSubmissionReceipt, readInboxItems, TicketRunDoc } from "./docs.ts";
import type { ProjectEventListener } from "./event-feed.ts";
import {
  answerInboxItem,
  type CreateInboxItemInput,
  createInboxItem,
  dismissInboxItem,
} from "./inbox-ops.ts";
import type { McpToolSource } from "./mcp-source.ts";
import type {
  MemoryReportReply,
  RouterMemoryOverview,
  RouterMemoryStatus,
} from "./memory-runtime.ts";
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
import { type MessageSendOptions, type SubmissionRequest, wasSubmitted } from "./submissions.ts";
import {
  killTask,
  type ListTasksOptions,
  listProjectTasks,
  listTasks,
  readTaskOutput,
  subscribeTaskStream,
  type TaskOwner,
} from "./task-ops.ts";
import { deleteTicket, listTickets, markTicketSeen, readTicket } from "./ticket-ops.ts";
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
  ListTasksOptions,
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
  readonly settings?: HarnessSettings;
  readonly extensions?: readonly Extension[];
  readonly memoryLeafStore?: () => MemoryLeafStore;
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

export type ProjectMemoryHandle = {
  status(): RouterMemoryStatus;
  search(input: MemorySearchInput, context?: Context): Promise<MemorySearchResult>;
  zoom(input: MemoryZoomInput, context?: Context): Promise<MemoryZoomResult>;
  overview(context?: Context): Promise<RouterMemoryOverview>;
  reportReply(leafId: number, context?: Context): Promise<MemoryReportReply>;
  subscribe(listener: () => void): () => void;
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
  create(input: CreateTicketRequest, context?: Context): Promise<Ticket>;
  update(ticketId: string, input: UpdateTicketRequest, context?: Context): Promise<Ticket>;
  send(
    ticketId: string,
    content: UserInput,
    context?: Context,
    options?: MessageSendOptions,
  ): Promise<Ticket>;
  submitted(ticketId: string, request: SubmissionRequest, context?: Context): Promise<boolean>;
  compact(
    ticketId: string,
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
    query: Omit<EntryQuery, "conversationId">,
    limit: number,
    cursor?: Cursor,
    context?: Context,
  ): Promise<Page<EntryRecord, Cursor>>;
  watch(
    ticketId: string,
    context?: Context,
    window?: ConversationWindow,
  ): Promise<ConversationWatch>;
  observe(
    ticketId: string,
    observer: Observer<ConversationView>,
    context?: Context,
    window?: ConversationWindow,
  ): Promise<Observation<ConversationView>>;
};

export type ProjectTasksHandle = {
  list(
    owner: TaskOwner,
    options?: ListTasksOptions,
    context?: Context,
  ): Promise<readonly BackgroundTaskRecord[]>;
  listProject(options?: ListTasksOptions, context?: Context): Promise<readonly ProjectTaskItem[]>;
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
  readonly memory: ProjectMemoryHandle;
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
    create: (input, context = BACKGROUND_CONTEXT) => runtime.createTicket(input, context),
    update: (ticketId, input, context = BACKGROUND_CONTEXT) =>
      runtime.updateTicket(ticketId, input, context, { by: "user" }),
    send: (ticketId, content, context = BACKGROUND_CONTEXT, options) =>
      runtime.sendTicket(ticketId, content, context, { ...options, by: "user" }),
    submitted: async (ticketId, request, context = BACKGROUND_CONTEXT) =>
      wasSubmitted((await harness.snapshot(TicketRunDoc, ticketId, context))?.receipts, request),
    compact: async (ticketId, instructions, context = BACKGROUND_CONTEXT) =>
      compact(await runtime.resolveTicketConversation(ticketId, context), instructions, context),
    delete: (ticketId, context = BACKGROUND_CONTEXT, input) =>
      deleteTicket(harness, ticketId, context, input),
    markSeen: (ticketId, context = BACKGROUND_CONTEXT) =>
      markTicketSeen(harness, ticketId, context),
    events: (ticketId, options = {}, context = BACKGROUND_CONTEXT) =>
      readTicketEvents(harness, ticketId, options, context),
    entries: async (ticketId, query, limit, cursor, context = BACKGROUND_CONTEXT) =>
      (await runtime.resolveTicketConversation(ticketId, context)).entries(
        query,
        limit,
        cursor,
        context,
      ),
    watch: async (ticketId, context = BACKGROUND_CONTEXT, window) =>
      (await runtime.resolveTicketConversation(ticketId, context)).watch(context, window),
    observe: async (ticketId, observer, context = BACKGROUND_CONTEXT, window) => {
      const conversation = await runtime.resolveTicketConversation(ticketId, context);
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
      answerInboxItem(harness, inboxId, input, context),
    dismiss: (inboxId, context = BACKGROUND_CONTEXT) => dismissInboxItem(harness, inboxId, context),
  };

  const memory: ProjectMemoryHandle = {
    status: () => runtime.memory.status(),
    search: (input, context = BACKGROUND_CONTEXT) => runtime.memory.search(input, context),
    zoom: (input, context = BACKGROUND_CONTEXT) => runtime.memory.zoom(input, context),
    overview: (context = BACKGROUND_CONTEXT) => runtime.memory.overview(context),
    reportReply: (leafId, context = BACKGROUND_CONTEXT) =>
      runtime.memory.reportReply(leafId, context),
    subscribe: (listener) => runtime.memory.subscribe(listener),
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
    memory,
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
