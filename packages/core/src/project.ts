import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type {
  Conversation,
  ConversationId,
  ConversationWindow,
  Cursor,
  EntryQuery,
  Extension,
  Harness,
  HarnessSettings,
  Report,
  Storage,
} from "@earendil-works/pi-durable";
import type { OutputReadOptions, TaskManager } from "@eevee/agent";
import type {
  AnswerQuestionRequest,
  BackgroundTaskId,
  CompactConversationResponse,
  FileThreadsQuery,
  ListProjectTasksQuery,
  ListTasksQuery,
  MarkRequest,
  ProjectHistoryCursor,
  ProjectId,
  QuestionId,
  SearchTicketsQuery,
  TicketEventsQuery,
  TicketId,
  TicketMentionsQuery,
  TicketTextEditRequest,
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
  closeTicket,
  closeTicketCascade,
  closeWorker,
  deleteTicket,
  editTicket,
  listTickets,
  openTicket,
  readTicket,
} from "./ticket-ops.ts";
import { readWorkerResult } from "./ticket-results.ts";
import { searchTickets } from "./ticket-search.ts";
import { workerTicketId } from "./ticket-store.ts";
import type { AssertReadyFn } from "./worker-launcher.ts";
import type { WorkspaceFileRef } from "./workspace-paths.ts";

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

type ProjectSession = { readonly harness: Harness; readonly root: Conversation };

export type ProjectHandle = ProjectSession & ReturnType<typeof projectOperations>;

export async function openProject(storage: Storage, deps: OpenProjectDeps): Promise<ProjectHandle> {
  const runtime = new ProjectRuntime(deps);
  const session = await runtime.start(storage);
  return Object.assign(projectOperations(deps.projectId, runtime, session), session);
}

function projectOperations(
  projectId: ProjectId,
  runtime: ProjectRuntime,
  { harness, root }: ProjectSession,
) {
  const context = BACKGROUND_CONTEXT;

  async function startCompaction(instructions?: string) {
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

  function historyIndex() {
    if (!runtime.historyIndex) throw new ProjectError("not_ready", "History is unavailable.");
    return runtime.historyIndex;
  }

  const router = {
    work: runtime.work,
    tree: async (query: TreeQuery = {}) =>
      readTree(await historyIndex()(context), query, runtime.readable),
    fileThreads: async (query: FileThreadsQuery) =>
      readFileThreads(await historyIndex()(context), query),
    mark: async (input: MarkRequest) => setMark(harness, historyIndex(), "user", input, context),
    send: (input: RouterInput, options?: RouterSendOptions) =>
      runtime.sendRouterMessage(input, options),
    fileTarget: (entryId: number, ref: WorkspaceFileRef) => runtime.routerFileTarget(entryId, ref),
    restoreInputs: (id?: number) => restoreRouterInputs(harness, root, id, context),
    message: (entryId: number) => readRouterMessage(harness, root, entryId, context),
    retry: () => retryRouter(harness, root, context),
    startCompaction,
    compact: async (instructions?: string) => (await startCompaction(instructions))(),
    entries: (query: Omit<EntryQuery, "conversationId">, limit: number, cursor?: Cursor) =>
      root.entries(query, limit, cursor, context),
    watch: (window?: ConversationWindow) => root.watch(context, window),
  };

  const tickets = {
    list: () => listTickets(harness, context),
    search: (query: SearchTicketsQuery) => searchTickets(harness, query, context),
    get: (id: TicketId) => readTicket(harness, id, context),
    mentions: (id: TicketId, query: TicketMentionsQuery = {}) =>
      listTicketMentions(harness, root, projectId, id, query, context),
    workerTicket: (workerId: WorkerId) => workerTicketId(harness, workerId, context),
    result: (id: TicketId, workerId: WorkerId) => readWorkerResult(harness, id, workerId, context),
    open: (id: TicketId) => openTicket(harness, id, "user", context),
    close: (id: TicketId) => closeTicket(harness, id, "user", context),
    edit: (id: TicketId, input: TicketTextEditRequest) =>
      editTicket(harness, id, input, "user", context),
    closeCascade: (id: TicketId, options?: { readonly stopTasks?: boolean }) =>
      closeTicketCascade(harness, id, "user", context, options),
    closeWorker: (id: TicketId, workerId: WorkerId, options?: { readonly stopTasks?: boolean }) =>
      closeWorker(harness, workerId, "user", context, {
        expectedTicketId: id,
        ...(options?.stopTasks === undefined ? {} : { stopTasks: options.stopTasks }),
      }),
    delete: (id: TicketId) => deleteTicket(harness, id, context),
    events: (id: TicketId, query: TicketEventsQuery = {}) =>
      readTicketEvents(harness, id, query, context),
    entries: async (
      id: TicketId,
      workerId: WorkerId,
      query: Omit<EntryQuery, "conversationId">,
      limit: number,
      cursor?: Cursor,
    ) => (await runtime.workerConversation(id, workerId)).entries(query, limit, cursor, context),
    watch: async (id: TicketId, workerId: WorkerId, window?: ConversationWindow) =>
      (await runtime.workerConversation(id, workerId)).watch(context, window),
  };

  const backgroundTasks = {
    list: (owner: TaskOwner, query?: ListTasksQuery) =>
      listTasks(harness, owner, query, context, runtime.tasks),
    listProject: (query?: ListProjectTasksQuery) =>
      listProjectTasks(harness, query, context, runtime.tasks),
    read: (owner: TaskOwner, taskId: BackgroundTaskId, options?: OutputReadOptions) =>
      readTaskOutput(harness, runtime.tasks, owner, taskId, options, context),
    subscribeStream: (owner: TaskOwner, taskId: BackgroundTaskId, options?: OutputReadOptions) =>
      subscribeTaskStream(harness, runtime.tasks, owner, taskId, options, context),
    kill: (owner: TaskOwner, taskId: BackgroundTaskId) =>
      killTask(harness, runtime.tasks, owner, taskId, context),
  };

  const questions = {
    get: async (id: QuestionId) => {
      const question = await readRouterQuestion(harness, id, context);
      if (!question) throw new ProjectError("question_not_found", `Unknown question ${id}`);
      return question;
    },
    locate: (id: QuestionId) => locateQuestion(harness, root, id, context),
    list: () => readRouterQuestions(harness, context),
    create: (input: CreateRouterQuestionInput) => createRouterQuestion(harness, input, context),
    answer: (id: QuestionId, input: AnswerQuestionRequest) =>
      answerRouterQuestion(harness, id, input, context),
  };

  return {
    tasks: runtime.tasks,
    router,
    tickets,
    backgroundTasks,
    questions,
    snapshot: () => runtime.snapshot(),
    history: (cursor: ProjectHistoryCursor) => readProjectHistory(harness, cursor, context),
    subscribeEvents: (listener: ProjectEventListener) => runtime.subscribeEvents(listener),
    settled: () => runtime.settled(),
    get busy() {
      return runtime.busy;
    },
    needsRecovery: () => runtime.needsRecovery(),
    canEvict: () => runtime.canEvict(),
    usageReport: () => runtime.usageReport(),
    ticketUsage: () => runtime.ticketUsage(),
    get configStatus() {
      return runtime.configStatus;
    },
    configApplied: () => runtime.configApplied(),
    close: () => runtime.close(),
  };
}
