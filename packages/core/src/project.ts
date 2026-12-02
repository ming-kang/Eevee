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
  BaseExtensionOptions,
  CodemodeHandle,
  CodemodeHandleOptions,
  McpHub,
  ModelChoice,
  OutputReadOptions,
  OutputSlice,
  TaskManager,
  TaskStream,
} from "@eevee/agent";
import type { Dreamer, MemoryStore, RecallBudget, Summarize } from "@eevee/memory";
import type {
  AnswerInboxRequest,
  CloseTicketRequest,
  CreateTicketRequest,
  EditTicketRequest,
  InboxId,
  InboxItem,
  ProjectId,
  ProjectState,
  ProjectTaskItem,
  RouterSummary,
  StartTicketRequest,
  TicketId,
  TicketView,
} from "@eevee/protocol";
import { readInboxItems } from "./docs.ts";
import type { RouterProjectInfo } from "./extensions/router.ts";
import {
  answerInboxItem,
  type CreateInboxItemInput,
  createInboxItem,
  dismissInboxItem,
} from "./inbox-ops.ts";
import {
  DEFAULT_ROUTER_CONTEXT_TOKENS,
  DEFAULT_WORKER_CONTEXT_TOKENS,
  ProjectRuntime,
} from "./project-runtime.ts";
import type { ModelProfileEntry, ModelSlots, ToolPolicy } from "./roles.ts";
import {
  killTicketTask,
  type ListTicketTasksOptions,
  listProjectTasks,
  listTicketTasks,
  readTicketTaskOutput,
  subscribeTicketTaskStream,
} from "./task-ops.ts";
import { type AssertReadyFn, pauseProjectTicket, retryProjectTicket } from "./ticket-execution.ts";
import {
  createProjectTicket,
  deleteProjectTicket,
  editProjectTicket,
  forkProjectTicket,
  readTicketViewByRawId,
} from "./ticket-ops.ts";
import type { DailyUsageBucket } from "./usage.ts";
import { readProjectState } from "./views.ts";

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
export type { ListTicketTasksOptions, ResolvedTicketTask } from "./task-ops.ts";
export type { AssertReadyFn, SendTicketInput } from "./ticket-execution.ts";
export { DEFAULT_ROUTER_CONTEXT_TOKENS, DEFAULT_WORKER_CONTEXT_TOKENS };

export type OpenProjectDeps = {
  readonly projectId?: ProjectId;
  readonly cwd: string;
  readonly title?: string;
  readonly workspaces?: readonly string[];
  readonly models: Models | (() => Models);
  readonly modelSlots?: ModelSlots | (() => ModelSlots);
  readonly settings?: HarnessSettings;
  readonly extensions?: readonly Extension[];
  readonly baseExtensionOptions?: BaseExtensionOptions;
  readonly maxActiveWorkers?: number | (() => number);
  readonly backgroundAfterMs?: number | (() => number);
  readonly routerContextTokens?: number | (() => number);
  readonly routerMemoryViewRatio?: number | (() => number);
  readonly workerContextTokens?: number | (() => number);
  readonly workerKeepRecentRatio?: number | (() => number);
  readonly toolPolicy?: ToolPolicy | (() => ToolPolicy | undefined);
  readonly projectMeta?: () => RouterProjectInfo;
  readonly projectMemory?: () => string | undefined;
  readonly modelProfiles?: () => string | undefined | Promise<string | undefined>;
  readonly modelProfileList?: () =>
    | readonly ModelProfileEntry[]
    | Promise<readonly ModelProfileEntry[]>;
  readonly resolveModelProfile?: (
    profileId: string,
  ) => ModelChoice | undefined | Promise<ModelChoice | undefined>;
  readonly assertReady?: AssertReadyFn;
  readonly memorySummarizer?: () => Summarize | undefined;
  readonly memoryBudget?: () => RecallBudget;
  readonly codemode?: CodemodeHandleOptions | CodemodeHandle | false;
  readonly mcpHub?: McpHub;
  readonly taskManager?: TaskManager;
  readonly taskLogPath?: (conversationId: ConversationId, taskId: string) => string;
  readonly routerInstructions?: string | (() => string | undefined);
  readonly workerInstructions?: string;
  readonly projectEnv?: () => Record<string, string> | undefined;
  readonly onReport?: (report: Report) => void;
  readonly onPumpError?: (error: unknown) => void;
};

export type ProjectMemoryHandle = {
  readonly store: MemoryStore;
  readonly dreamer: Dreamer;
};

export type ProjectRouterHandle = {
  send(content: UserInput, context?: Context): Promise<RouterSummary>;
  pause(context?: Context): Promise<RouterSummary>;
  retry(context?: Context): Promise<RouterSummary>;
  compact(instructions?: string, context?: Context): Promise<void>;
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

export type ProjectTicketsHandle = {
  create(input: CreateTicketRequest, context?: Context): Promise<TicketView>;
  edit(ticketId: string, input: EditTicketRequest, context?: Context): Promise<TicketView>;
  delete(ticketId: string, context?: Context): Promise<TicketId>;
  start(ticketId: string, input?: StartTicketRequest, context?: Context): Promise<TicketView>;
  send(
    ticketId: string,
    input: { readonly content: UserInput; readonly profile?: string; readonly model?: ModelChoice },
    context?: Context,
  ): Promise<TicketView>;
  pause(ticketId: string, context?: Context): Promise<TicketView>;
  retry(ticketId: string, context?: Context): Promise<TicketView>;
  accept(ticketId: string, input?: CloseTicketRequest, context?: Context): Promise<TicketView>;
  cancel(ticketId: string, input?: CloseTicketRequest, context?: Context): Promise<TicketView>;
  fork(ticketId: string, context?: Context): Promise<TicketView>;
  compact(ticketId: string, instructions?: string, context?: Context): Promise<void>;
  get(ticketId: string, context?: Context): Promise<TicketView>;
  list(context?: Context): Promise<TicketView[]>;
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
  listTasks(
    ticketId: string,
    options?: ListTicketTasksOptions,
    context?: Context,
  ): Promise<readonly BackgroundTaskRecord[]>;
  listProjectTasks(
    options?: ListTicketTasksOptions,
    context?: Context,
  ): Promise<readonly ProjectTaskItem[]>;
  readTask(
    ticketId: string,
    taskId: string,
    options?: OutputReadOptions,
    context?: Context,
  ): Promise<{ readonly task: BackgroundTaskRecord; readonly output: OutputSlice }>;
  subscribeTaskStream(
    ticketId: string,
    taskId: string,
    options?: OutputReadOptions,
    context?: Context,
  ): Promise<TaskStream>;
  killTask(ticketId: string, taskId: string, context?: Context): Promise<BackgroundTaskRecord>;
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
  readonly memory: ProjectMemoryHandle;
  readonly router: ProjectRouterHandle;
  readonly tickets: ProjectTicketsHandle;
  readonly inbox: ProjectInboxHandle;
  state(context?: Context): Promise<ProjectState>;
  subscribeState(listener: (state: ProjectState) => void): () => void;
  usage(context?: Context): Promise<UsageState>;
  dailyUsage(context?: Context): Promise<DailyUsageBucket[]>;
  syncMcpExtensions(context?: Context): Promise<void>;
  rebindMcpHub(mcpHub: McpHub | undefined, context?: Context): Promise<void>;
  reconfigureTools(context?: Context): Promise<void>;
  reconfigureRouterModel(model: ModelChoice | undefined, context?: Context): Promise<void>;
  reconfigureWorkspaces(workspaces: readonly string[], context?: Context): Promise<void>;
  requestPump(): void;
  close(): Promise<void>;
};

export async function openProject(storage: Storage, deps: OpenProjectDeps): Promise<ProjectHandle> {
  const runtime = new ProjectRuntime(deps);
  const { harness, root, memory } = await runtime.start(storage);

  const router: ProjectRouterHandle = {
    send: (content, context = BACKGROUND_CONTEXT) => runtime.sendRouterMessage(content, context),
    pause: (context = BACKGROUND_CONTEXT) => runtime.pauseRouter(context),
    retry: (context = BACKGROUND_CONTEXT) => runtime.retryRouter(context),
    compact: async (instructions, context = BACKGROUND_CONTEXT) => {
      await root.compact(instructions, context);
    },
    entries: (query, limit, cursor, context = BACKGROUND_CONTEXT) =>
      root.entries(query, limit, cursor, context),
    watch: (context = BACKGROUND_CONTEXT, window) => root.watch(context, window),
    observe: (observer, context = BACKGROUND_CONTEXT, window) =>
      harness.observeConversation(root.id, observer, context, window),
  };

  const tickets: ProjectTicketsHandle = {
    create: (input, context = BACKGROUND_CONTEXT) => createProjectTicket(harness, input, context),
    edit: (ticketId, input, context = BACKGROUND_CONTEXT) =>
      editProjectTicket(harness, ticketId, input, context),
    delete: (ticketId, context = BACKGROUND_CONTEXT) =>
      deleteProjectTicket(harness, ticketId, context),
    start: (ticketId, input, context = BACKGROUND_CONTEXT) =>
      runtime.startTicket(ticketId, input, context),
    send: (ticketId, input, context = BACKGROUND_CONTEXT) =>
      runtime.sendTicketMessage(ticketId, input, context),
    pause: (ticketId, context = BACKGROUND_CONTEXT) =>
      pauseProjectTicket(harness, ticketId, context),
    retry: (ticketId, context = BACKGROUND_CONTEXT) =>
      retryProjectTicket(harness, ticketId, context),
    accept: (ticketId, input, context = BACKGROUND_CONTEXT) =>
      runtime.acceptTicket(ticketId, input, context),
    cancel: (ticketId, input, context = BACKGROUND_CONTEXT) =>
      runtime.cancelTicket(ticketId, input, context),
    fork: (ticketId, context = BACKGROUND_CONTEXT) => forkProjectTicket(harness, ticketId, context),
    compact: (ticketId, instructions, context = BACKGROUND_CONTEXT) =>
      runtime.compactTicket(ticketId, instructions, context),
    get: (ticketId, context = BACKGROUND_CONTEXT) =>
      readTicketViewByRawId(harness, ticketId, context, runtime.tasks),
    list: async (context = BACKGROUND_CONTEXT) =>
      (await readProjectState(harness, runtime.projectId, 0, context, runtime.tasks)).tickets,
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
    listTasks: (ticketId, options, context = BACKGROUND_CONTEXT) =>
      listTicketTasks(harness, ticketId, options, context, runtime.tasks),
    listProjectTasks: (options, context = BACKGROUND_CONTEXT) =>
      listProjectTasks(harness, options, context, runtime.tasks),
    readTask: (ticketId, taskId, options, context = BACKGROUND_CONTEXT) =>
      readTicketTaskOutput(harness, runtime.tasks, ticketId, taskId, options, context),
    subscribeTaskStream: (ticketId, taskId, options, context = BACKGROUND_CONTEXT) =>
      subscribeTicketTaskStream(harness, runtime.tasks, ticketId, taskId, options, context),
    killTask: (ticketId, taskId, context = BACKGROUND_CONTEXT) =>
      killTicketTask(harness, runtime.tasks, ticketId, taskId, context),
  };

  const inbox: ProjectInboxHandle = {
    list: (context = BACKGROUND_CONTEXT) => readInboxItems(harness, context),
    create: (input, context = BACKGROUND_CONTEXT) => createInboxItem(harness, input, context),
    answer: (inboxId, input, context = BACKGROUND_CONTEXT) =>
      answerInboxItem(harness, inboxId, input, context),
    dismiss: (inboxId, context = BACKGROUND_CONTEXT) => dismissInboxItem(harness, inboxId, context),
  };

  return {
    harness,
    root,
    tasks: runtime.tasks,
    memory,
    router,
    tickets,
    inbox,
    state: (context = BACKGROUND_CONTEXT) => runtime.state(context),
    subscribeState: (listener) => runtime.subscribeState(listener),
    usage: (context = BACKGROUND_CONTEXT) => runtime.usage(context),
    dailyUsage: (context = BACKGROUND_CONTEXT) => runtime.dailyUsage(context),
    syncMcpExtensions: (context = BACKGROUND_CONTEXT) => runtime.syncMcpExtensions(context),
    rebindMcpHub: (nextHub, context = BACKGROUND_CONTEXT) => runtime.rebindMcpHub(nextHub, context),
    reconfigureTools: (context = BACKGROUND_CONTEXT) => runtime.reconfigureTools(context),
    reconfigureRouterModel: (model, context = BACKGROUND_CONTEXT) =>
      runtime.reconfigureRouterModel(model, context),
    reconfigureWorkspaces: (workspaces, context = BACKGROUND_CONTEXT) =>
      runtime.reconfigureWorkspaces(workspaces, context),
    requestPump: () => runtime.requestPump(),
    close: () => runtime.close(),
  };
}
