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
import type { Dreamer, MemoryStore, RecallBudget, Summarize } from "@eevee/memory";
import type {
  AnswerInboxRequest,
  CompactConversationResponse,
  CreateNoteRequest,
  CreateTicketRequest,
  DeleteRequest,
  DispatchWorkerRequest,
  InboxId,
  InboxItem,
  Note,
  ProjectId,
  ProjectState,
  ProjectTaskItem,
  RestoreRouterInputsResponse,
  RouterSummary,
  Ticket,
  UpdateNoteRequest,
  UpdateTicketRequest,
  Worker,
} from "@eevee/protocol";
import { type RouterSubmissionReceipt, readInboxItems } from "./docs.ts";
import {
  answerInboxItem,
  type CreateInboxItemInput,
  createInboxItem,
  dismissInboxItem,
} from "./inbox-ops.ts";
import type { McpToolSource } from "./mcp-source.ts";
import { createNote, deleteNote, listNotes, readNote, updateNote } from "./note-ops.ts";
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

import {
  killWorkerTask,
  type ListWorkerTasksOptions,
  listProjectTasks,
  listWorkerTasks,
  readWorkerTaskOutput,
  subscribeWorkerTaskStream,
} from "./task-ops.ts";
import { createTicket, deleteTicket, listTickets, readTicket, updateTicket } from "./ticket-ops.ts";
import type { DailyUsageBucket } from "./usage.ts";
import type { AssertReadyFn } from "./worker-launcher.ts";
import { listWorkers, readWorker, stopWorker } from "./worker-ops.ts";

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
export type { ListWorkerTasksOptions, ResolvedWorkerTask } from "./task-ops.ts";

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
  readonly memorySummarizer?: () => Summarize | undefined;
  readonly memoryBudget?: () => RecallBudget;
  readonly extensions?: readonly Extension[];
  readonly onReport?: (report: Report) => void;
  readonly onError?: (error: unknown) => void;
};

export type ProjectMemoryHandle = {
  readonly store: MemoryStore;
  readonly dreamer: Dreamer;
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

export type ProjectNotesHandle = {
  list(context?: Context): Promise<Note[]>;
  get(reference: string, context?: Context): Promise<Note>;
  create(input: CreateNoteRequest, context?: Context): Promise<Note>;
  update(reference: string, input: UpdateNoteRequest, context?: Context): Promise<Note>;
  delete(reference: string, context?: Context, input?: DeleteRequest): Promise<string>;
};

export type ProjectTicketsHandle = {
  list(context?: Context): Promise<Ticket[]>;
  get(ticketId: string, context?: Context): Promise<Ticket>;
  create(input: CreateTicketRequest, context?: Context): Promise<Ticket>;
  update(ticketId: string, input: UpdateTicketRequest, context?: Context): Promise<Ticket>;
  delete(ticketId: string, context?: Context, input?: DeleteRequest): Promise<string>;
};

export type ProjectWorkersHandle = {
  dispatch(input: DispatchWorkerRequest, context?: Context): Promise<Worker>;
  message(workerId: string, content: string, context?: Context): Promise<Worker>;
  stop(workerId: string, context?: Context): Promise<Worker>;
  get(workerId: string, context?: Context): Promise<Worker>;
  list(context?: Context): Promise<Worker[]>;
  entries(
    workerId: string,
    query: Omit<EntryQuery, "conversationId">,
    limit: number,
    cursor?: Cursor,
    context?: Context,
  ): Promise<Page<EntryRecord, Cursor>>;
  watch(
    workerId: string,
    context?: Context,
    window?: ConversationWindow,
  ): Promise<ConversationWatch>;
  observe(
    workerId: string,
    observer: Observer<ConversationView>,
    context?: Context,
    window?: ConversationWindow,
  ): Promise<Observation<ConversationView>>;
  listTasks(
    workerId: string,
    options?: ListWorkerTasksOptions,
    context?: Context,
  ): Promise<readonly BackgroundTaskRecord[]>;
  listProjectTasks(
    options?: ListWorkerTasksOptions,
    context?: Context,
  ): Promise<readonly ProjectTaskItem[]>;
  readTask(
    workerId: string,
    taskId: string,
    options?: OutputReadOptions,
    context?: Context,
  ): Promise<{ readonly task: BackgroundTaskRecord; readonly output: OutputSlice }>;
  subscribeTaskStream(
    workerId: string,
    taskId: string,
    options?: OutputReadOptions,
    context?: Context,
  ): Promise<TaskStream>;
  killTask(workerId: string, taskId: string, context?: Context): Promise<BackgroundTaskRecord>;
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
  readonly notes: ProjectNotesHandle;
  readonly tickets: ProjectTicketsHandle;
  readonly workers: ProjectWorkersHandle;
  readonly inbox: ProjectInboxHandle;
  state(context?: Context): Promise<ProjectState>;
  subscribeState(listener: (state: ProjectState) => void): () => void;
  usage(context?: Context): Promise<UsageState>;
  usageReport(context?: Context): ReturnType<ProjectRuntime["usageReport"]>;
  dailyUsage(context?: Context): Promise<DailyUsageBucket[]>;
  configApplied(context?: Context): Promise<void>;
  close(): Promise<void>;
};

export async function openProject(storage: Storage, deps: OpenProjectDeps): Promise<ProjectHandle> {
  const runtime = new ProjectRuntime(deps);
  const { harness, root, memory } = await runtime.start(storage);

  const router: ProjectRouterHandle = {
    send: (content, context = BACKGROUND_CONTEXT, options) =>
      runtime.sendRouterMessage(content, context, options),
    submission: (requestId, context = BACKGROUND_CONTEXT) =>
      runtime.findRouterSubmission(requestId, context),
    pause: (context = BACKGROUND_CONTEXT) => runtime.pauseRouter(context),
    restoreInputs: (id, context = BACKGROUND_CONTEXT) => runtime.restoreRouterInputs(id, context),
    retry: (context = BACKGROUND_CONTEXT) => runtime.retryRouter(context),
    compact: async (instructions, context = BACKGROUND_CONTEXT) => {
      const task = await root.compact(instructions, context);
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
    },
    entries: (query, limit, cursor, context = BACKGROUND_CONTEXT) =>
      root.entries(query, limit, cursor, context),
    watch: (context = BACKGROUND_CONTEXT, window) => root.watch(context, window),
    observe: (observer, context = BACKGROUND_CONTEXT, window) =>
      harness.observeConversation(root.id, observer, context, window),
  };

  const notes: ProjectNotesHandle = {
    list: (context = BACKGROUND_CONTEXT) => listNotes(harness, context),
    get: (reference, context = BACKGROUND_CONTEXT) => readNote(harness, reference, context),
    create: (input, context = BACKGROUND_CONTEXT) => createNote(harness, input, context),
    update: (reference, input, context = BACKGROUND_CONTEXT) =>
      updateNote(harness, reference, input, context),
    delete: (reference, context = BACKGROUND_CONTEXT, input) =>
      deleteNote(harness, reference, context, input),
  };

  const tickets: ProjectTicketsHandle = {
    list: (context = BACKGROUND_CONTEXT) => listTickets(harness, context),
    get: (ticketId, context = BACKGROUND_CONTEXT) => readTicket(harness, ticketId, context),
    create: (input, context = BACKGROUND_CONTEXT) => createTicket(harness, input, context),
    update: (ticketId, input, context = BACKGROUND_CONTEXT) =>
      updateTicket(harness, ticketId, input, context),
    delete: (ticketId, context = BACKGROUND_CONTEXT, input) =>
      deleteTicket(harness, ticketId, context, input),
  };

  const workers: ProjectWorkersHandle = {
    dispatch: (input, context = BACKGROUND_CONTEXT) => runtime.dispatch(input, context),
    message: (id, content, context = BACKGROUND_CONTEXT) =>
      runtime.messageWorker(id, content, context),
    stop: (id, context = BACKGROUND_CONTEXT) => stopWorker(harness, id, context),
    get: (id, context = BACKGROUND_CONTEXT) => readWorker(harness, id, context),
    list: (context = BACKGROUND_CONTEXT) => listWorkers(harness, context),
    entries: async (workerId, query, limit, cursor, context = BACKGROUND_CONTEXT) =>
      (await runtime.resolveWorkerConversation(workerId, context)).entries(
        query,
        limit,
        cursor,
        context,
      ),
    watch: async (workerId, context = BACKGROUND_CONTEXT, window) =>
      (await runtime.resolveWorkerConversation(workerId, context)).watch(context, window),
    observe: async (workerId, observer, context = BACKGROUND_CONTEXT, window) => {
      const conversation = await runtime.resolveWorkerConversation(workerId, context);
      return harness.observeConversation(conversation.id, observer, context, window);
    },
    listTasks: (workerId, options, context = BACKGROUND_CONTEXT) =>
      listWorkerTasks(harness, workerId, options, context, runtime.tasks),
    listProjectTasks: (options, context = BACKGROUND_CONTEXT) =>
      listProjectTasks(harness, options, context, runtime.tasks),
    readTask: (workerId, taskId, options, context = BACKGROUND_CONTEXT) =>
      readWorkerTaskOutput(harness, runtime.tasks, workerId, taskId, options, context),
    subscribeTaskStream: (workerId, taskId, options, context = BACKGROUND_CONTEXT) =>
      subscribeWorkerTaskStream(harness, runtime.tasks, workerId, taskId, options, context),
    killTask: (workerId, taskId, context = BACKGROUND_CONTEXT) =>
      killWorkerTask(harness, runtime.tasks, workerId, taskId, context),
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
    notes,
    tickets,
    workers,
    inbox,
    state: (context = BACKGROUND_CONTEXT) => runtime.state(context),
    subscribeState: (listener) => runtime.subscribeState(listener),
    usage: async (context = BACKGROUND_CONTEXT) => (await runtime.usageReport(context)).usage,
    usageReport: (context = BACKGROUND_CONTEXT) => runtime.usageReport(context),
    dailyUsage: (context = BACKGROUND_CONTEXT) => runtime.dailyUsage(context),
    configApplied: (context = BACKGROUND_CONTEXT) => runtime.configApplied(context),
    close: () => runtime.close(),
  };
}
