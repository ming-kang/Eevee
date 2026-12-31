import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type {
  Conversation,
  ConversationId,
  Extension,
  Harness,
  HarnessSettings,
  Report,
  Storage,
} from "@earendil-works/pi-durable";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import type { OutputReadOptions, TasksExtensionOptions } from "@eevee/agent";
import type {
  AgentRef,
  AnswerQuestionRequest,
  BackgroundTaskId,
  FileThreadsQuery,
  LinkOrigin,
  ListTasksQuery,
  MarkRequest,
  ProjectHistoryCursor,
  ProjectId,
  ProjectState,
  QuestionId,
  RouterCalendarQuery,
  RouterMessageLookup,
  RouterTurnsQuery,
  SearchTicketsQuery,
  TicketId,
  TicketMentionsQuery,
  TicketMutationRequest,
  TreeQuery,
  WorkerId,
} from "@eevee/protocol";
import { agentOperations } from "./agents.ts";
import { createRouterCompactor } from "./compaction-placement.ts";
import { readRouterQuestion, readRouterQuestions } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { OpenInputAsset } from "./extensions/router-read.ts";
import { setMark } from "./history/marks.ts";
import type { RouterHistoryIndex } from "./history/records.ts";
import { readFileThreads } from "./history/threads.ts";
import { lookupRouterMessages, readCalendar, readTree } from "./history/tree.ts";
import { readTurns } from "./history/turns.ts";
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
import type { FileQuery } from "./router-files.ts";
import { retryRouter } from "./router-retry.ts";
import {
  dismissRouterReturn,
  listRouterReturns,
  type RouterInput,
  type RouterSendOptions,
  restoreRouterInputs,
} from "./submissions.ts";
import {
  handoffTask,
  killTask,
  listProjectTasks,
  listTasks,
  lookupTask,
  readTaskOutput,
  subscribeTaskStream,
} from "./task-ops.ts";
import { mutateTicket } from "./ticket-changes.ts";
import { listTicketMentions } from "./ticket-mentions.ts";
import { attachTicketMessages } from "./ticket-messages.ts";
import { closeWorker, listTickets, readTicket } from "./ticket-ops.ts";
import { readWorkerResult } from "./ticket-results.ts";
import { searchTickets } from "./ticket-search.ts";
import { workerTicketId } from "./ticket-store.ts";
import type { AssertReadyFn } from "./worker-launcher.ts";

export type { UserInput } from "@earendil-works/pi-durable";
export type { OutputReadOptions } from "@eevee/agent";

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
  readonly taskLogPath?: (conversationId: ConversationId, taskId: BackgroundTaskId) => string;
  readonly tasks?: TasksExtensionOptions;
  readonly assertReady?: AssertReadyFn;
  readonly contextDirs?: ProjectContextDirs;
  readonly openRouterIndex?: () => RouterHistoryIndex;
  readonly openAsset?: OpenInputAsset;
  readonly settings?: HarnessSettings;
  readonly extensions?: readonly Extension[];
  readonly imageProcessor?: ImageProcessor;
  readonly isDeletedWorkspaceFile?: (root: string, path: string) => Promise<boolean>;
  readonly onFileWritten?: (path: string) => void;
  readonly onReport?: (report: Report) => void;
  readonly onError?: (error: unknown) => void;
};

type ProjectSession = { readonly harness: Harness; readonly root: Conversation };

export type ProjectHandle = ProjectSession & ReturnType<typeof projectOperations>;

export async function openProject(storage: Storage, deps: OpenProjectDeps): Promise<ProjectHandle> {
  const runtime = new ProjectRuntime(deps);
  const session = await runtime.start(storage);
  return Object.assign(projectOperations(deps.projectId, runtime, session, storage), session);
}

function projectOperations(
  projectId: ProjectId,
  runtime: ProjectRuntime,
  { harness, root }: ProjectSession,
  storage: Storage,
) {
  const context = BACKGROUND_CONTEXT;

  const startCompaction = createRouterCompactor(
    harness,
    root,
    () => runtime.failedRouterCompaction,
  );

  function historyIndex() {
    if (!runtime.historyIndex) throw new ProjectError("not_ready", "History is unavailable.");
    return runtime.historyIndex;
  }

  const router = {
    work: runtime.work,
    calendar: async (query: RouterCalendarQuery) =>
      readCalendar(await historyIndex()(context), query),
    tree: async (query: TreeQuery = {}) =>
      readTree(await historyIndex()(context), query, runtime.readable),
    turns: async (query: RouterTurnsQuery = {}) => readTurns(await historyIndex()(context), query),
    fileThreads: async (query: FileThreadsQuery) =>
      readFileThreads(await historyIndex()(context), query),
    lookupMessages: async (input: RouterMessageLookup) =>
      lookupRouterMessages(await historyIndex()(context), input, runtime.readable),
    mark: async (input: MarkRequest) => setMark(harness, "user", input, context),
    send: (input: RouterInput, options?: RouterSendOptions) =>
      runtime.sendRouterMessage(input, options),
    restoreInputs: (id?: number) => restoreRouterInputs(harness, root, id, context),
    listReturns: () => listRouterReturns(harness, context),
    dismissReturn: (id: number) => dismissRouterReturn(harness, id, context),
    retry: () => retryRouter(harness, root, context),
    startCompaction,
    compact: async (instructions?: string) => (await startCompaction(instructions))(),
  };

  const changeTicket = (
    action: "open" | "close" | "delete",
    ticketId: TicketId,
    input: TicketMutationRequest,
  ) =>
    mutateTicket(
      harness,
      { by: "user", command: { action, ticketId, revision: input?.revision } },
      input?.requestId,
      context,
    );

  const tickets = {
    list: () => listTickets(harness, context),
    search: (query: SearchTicketsQuery) => searchTickets(harness, query, context),
    get: async (id: TicketId, request = context) => {
      const ticket = await readTicket(harness, id, request);
      if (runtime.historyIndex)
        await attachTicketMessages(ticket, harness, storage, runtime.historyIndex, request);
      return ticket;
    },
    mentions: (id: TicketId, query: TicketMentionsQuery = {}) =>
      listTicketMentions(harness, root, projectId, id, query, context),
    workerTicket: (workerId: WorkerId) => workerTicketId(harness, workerId, context),
    result: (id: TicketId, workerId: WorkerId) => readWorkerResult(harness, id, workerId, context),
    open: async (id: TicketId, input: TicketMutationRequest) => {
      await changeTicket("open", id, input);
      return readTicket(harness, id, context);
    },
    close: async (id: TicketId, input: TicketMutationRequest) => {
      await changeTicket("close", id, input);
      return readTicket(harness, id, context);
    },
    closeWorker: (id: TicketId, workerId: WorkerId, options?: { readonly stopTasks?: boolean }) =>
      closeWorker(harness, workerId, "user", context, {
        expectedTicketId: id,
        cleanupTask: runtime.workerCleanupTask,
        ...(options?.stopTasks === undefined ? {} : { stopTasks: options.stopTasks }),
      }),
    delete: async (id: TicketId, input: TicketMutationRequest) =>
      (await changeTicket("delete", id, input)).id,
  };

  const backgroundTasks = {
    listProject: (query?: ListTasksQuery) =>
      listProjectTasks(harness, query, context, runtime.taskLogPath),
    lookup: (taskId: BackgroundTaskId) => lookupTask(harness, taskId, context, runtime.taskLogPath),
    list: (owner: AgentRef, query?: ListTasksQuery) =>
      listTasks(harness, owner, query, context, runtime.taskLogPath),
    read: (owner: AgentRef, taskId: BackgroundTaskId, options?: OutputReadOptions) =>
      readTaskOutput(harness, owner, taskId, options, context, runtime.taskLogPath),
    subscribeStream: (owner: AgentRef, taskId: BackgroundTaskId, options?: OutputReadOptions) =>
      subscribeTaskStream(harness, owner, taskId, options, context, runtime.taskLogPath),
    kill: (owner: AgentRef, taskId: BackgroundTaskId) =>
      killTask(harness, owner, taskId, context, runtime.taskLogPath),
    handoff: (owner: AgentRef, taskId: BackgroundTaskId) =>
      handoffTask(harness, owner, taskId, context, runtime.taskLogPath),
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
    fileTarget: (origin: LinkOrigin, ref: FileQuery) => runtime.fileTarget(origin, ref),
    agents: agentOperations(harness, root, storage, context),
    router,
    tickets,
    backgroundTasks,
    questions,
    snapshot: () => runtime.snapshot(),
    history: (cursor: ProjectHistoryCursor) => readProjectHistory(harness, cursor, context),
    subscribe: (listener: (state: ProjectState) => void) => runtime.subscribe(listener),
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
