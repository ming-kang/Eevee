import { resolve } from "node:path";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import {
  type AgentChange,
  AssistantEntry,
  type CommitObservation,
  CompactionEntry,
  type CompactionSettings,
  type ContextEdit,
  type Conversation,
  ConversationBusy,
  type ConversationId,
  type Cursor,
  createRegistry,
  type DocumentReader,
  type EntryId,
  Harness,
  type HarnessSettings,
  InboxDoc,
  LiveDoc,
  type Registry,
  ResetEntry,
  ROOT_CONVERSATION_ID,
  type Storage,
  type Tx,
  UserEntry,
  type UserInput,
} from "@earendil-works/pi-durable";
import type { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createManagedExecutionEnv, TaskManager } from "@eevee/agent";
import {
  createSummarizer,
  Dreamer,
  ENTRY_PAGE,
  type EntryPager,
  type MemoryBinding,
  MemoryStore,
} from "@eevee/memory";
import {
  type CreateTicketRequest,
  deepEqualJson,
  extractContentText,
  type MemoryPulse,
  type ProjectId,
  type ProjectState,
  type RestoreRouterInputsResponse,
  type RouterSummary,
  type Ticket,
  type TicketId,
  type UpdateTicketRequest,
} from "@eevee/protocol";
import { localCalendarDate } from "./date-anchor.ts";
import {
  DATE_ANCHOR_ENTRY_KIND,
  ProjectIndexDoc,
  ROUTER_SUBMISSION_RECEIPT_LIMIT,
  ROUTER_SUBMISSION_RECEIPT_TTL_MS,
  type RouterSubmissionMode,
  type RouterSubmissionReceipt,
  RouterSubmissionsDoc,
  readInboxItems,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { ProjectEventFeed, type ProjectEventListener } from "./event-feed.ts";
import { readLatestSeq } from "./events.ts";
import { routerToolFacts } from "./extensions/router.ts";
import { MemoryPulseFeed, type MemoryPulseListener, readMemoryPulse } from "./memory-pulse.ts";
import { logOperation, observeProjectOperations } from "./operational-log.ts";
import type { OpenProjectDeps, ProjectMemoryHandle } from "./project.ts";
import { defaultWorkerModel, type ProjectConfig } from "./project-config.ts";
import {
  type CompactionUsageTracker,
  createCompactionUsageTracker,
  installProjectExtensions,
} from "./project-extensions.ts";
import {
  openRootConversation,
  reconfigureRoles,
  reconfigureWorkerCompactions,
  resolveRouterCompactionSettings,
  resolveRouterMemoryBudget,
} from "./role-config.ts";
import { RouterFeed } from "./router-feed.ts";
import { RunScheduler } from "./run-scheduler.ts";
import { SerialPass } from "./serial-pass.ts";
import { recordTaskTransition } from "./task-events.ts";
import { killConversationTasks } from "./task-ops.ts";
import {
  createTicket,
  listStoredTickets,
  readStoredTicket,
  sendTicket,
  type TicketUpdateOptions,
  ticketForConversation,
  updateTicket,
} from "./ticket-ops.ts";
import {
  type DailyUsageBucket,
  projectDailyUsage,
  projectUsage,
  type TicketUsageTotals,
  ticketUsage,
} from "./usage.ts";
import { readProjectSnapshot, readRouterSummary } from "./views.ts";
import { WorkerLauncher } from "./worker-launcher.ts";

async function compactedRouterPrompt(tx: Tx, conversationId: ConversationId, firstKept: EntryId) {
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(
      { conversationId, maxEntryId: firstKept },
      ENTRY_PAGE,
      cursor,
    );
    for (const entry of page.items) {
      if (entry.id === firstKept) continue;
      if (ResetEntry.is(entry)) return undefined;
      if (entry.head !== undefined || entry.kind === DATE_ANCHOR_ENTRY_KIND) continue;
      const messages = entry.model?.filter((message) => message.role === "user") ?? [];
      if (messages.length > 0) return UserEntry.is(entry) ? messages : undefined;
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return undefined;
}

export async function routerOpening(reader: DocumentReader, context: Context): Promise<string> {
  const [tickets, inbox] = await Promise.all([
    listStoredTickets(reader, context),
    readInboxItems(reader, context),
  ]);
  const active = tickets
    .filter(
      (ticket) =>
        ticket.status === "running" ||
        ticket.status === "stopping" ||
        ticket.status === "review" ||
        ticket.status === "blocked",
    )
    .map((ticket) => `${ticket.id} (${ticket.status})`);
  const pending = inbox
    .filter((item) => item.status === "pending")
    .map((item) => `${item.id} (${item.kind})`);
  const brief = (items: string[]) =>
    items.length === 0
      ? "none"
      : items.slice(0, 6).join(", ") + (items.length > 6 ? ` (+${items.length - 6} more)` : "");
  return `Open Tickets: ${brief(active)}\nPending Inbox: ${brief(pending)}`;
}

function routerModelChanged(previous: ProjectConfig, next: ProjectConfig): boolean {
  return (
    !deepEqualJson(previous.modelSlots?.router, next.modelSlots?.router) ||
    previous.limits.routerContextTokens !== next.limits.routerContextTokens ||
    previous.limits.routerMemoryViewRatio !== next.limits.routerMemoryViewRatio
  );
}

function workerCompactionChanged(previous: ProjectConfig, next: ProjectConfig): boolean {
  return (
    !deepEqualJson(defaultWorkerModel(previous), defaultWorkerModel(next)) ||
    previous.limits.workerContextTokens !== next.limits.workerContextTokens ||
    previous.limits.workerKeepRecentRatio !== next.limits.workerKeepRecentRatio
  );
}

export type RouterSendOptions = {
  readonly mode?: RouterSubmissionMode;
  readonly request?: { readonly requestId: string; readonly fingerprint: string };
};

export type RouterSubmissionResult = {
  readonly submissionId: number;
  readonly mode: RouterSubmissionMode;
  readonly requestId?: string;
  readonly deduplicated: boolean;
};

export type RouterSendResult = RouterSubmissionResult & { readonly summary: RouterSummary };

export function deduplicatedReceipt(
  receipt: RouterSubmissionReceipt,
  fingerprint: string,
): RouterSubmissionResult {
  if (receipt.fingerprint !== fingerprint) {
    throw new ProjectError(
      "idempotency_mismatch",
      `Request ID ${receipt.requestId} was already used for a different message.`,
    );
  }
  return {
    requestId: receipt.requestId,
    submissionId: receipt.submissionId,
    mode: receipt.mode,
    deduplicated: true,
  };
}

export class ProjectRuntime {
  readonly tasks: TaskManager;
  readonly projectId: ProjectId;
  readonly #deps: OpenProjectDeps;
  readonly #living = new AbortController();
  readonly #livingContext: Context;
  readonly #registry: Registry;
  readonly #launcher: WorkerLauncher;
  readonly #ownsTaskManager: boolean;
  readonly #environments = new Map<string, NodeExecutionEnv>();
  readonly #compactionUsage: CompactionUsageTracker;

  #applied: ProjectConfig | undefined;
  #configError: unknown;
  #configPass: SerialPass | undefined;
  #unsubscribeConfig: (() => void) | undefined;
  #harness: Harness | undefined;
  #operations: CommitObservation | undefined;
  #root: Conversation | undefined;
  #memoryBinding: MemoryBinding | undefined;
  #unbindMcp: (() => void) | undefined;
  #unsubscribeMcp: (() => void) | undefined;
  #events: ProjectEventFeed | undefined;
  #scheduler: RunScheduler | undefined;
  #routerFeed: RouterFeed | undefined;
  #dreamer: Dreamer | undefined;
  #memoryStore: MemoryStore | undefined;
  #memoryPulse: MemoryPulseFeed | undefined;
  #mcpSyncPass: SerialPass | undefined;
  #closePromise: Promise<void> | undefined;

  constructor(deps: OpenProjectDeps) {
    this.#deps = deps;
    this.projectId = deps.projectId;
    this.#livingContext = withAbortSignal(this.#living.signal, BACKGROUND_CONTEXT);
    this.#registry = createRegistry();
    this.#launcher = new WorkerLauncher({
      models: deps.models,
      registry: this.#registry,
      ...(deps.mcp === undefined ? {} : { mcp: deps.mcp }),
      config: () => this.#config(),
      ...(deps.settings?.compaction === undefined
        ? {}
        : { settingsCompaction: deps.settings.compaction }),
      ...(deps.assertReady === undefined ? {} : { assertReady: deps.assertReady }),
    });
    this.#ownsTaskManager = deps.taskManager === undefined;
    this.tasks =
      deps.taskManager ??
      new TaskManager(deps.taskLogPath === undefined ? {} : { logPath: deps.taskLogPath });
    this.#compactionUsage = createCompactionUsageTracker(
      () => this.#requireHarness(),
      this.#living.signal,
      deps.onError,
    );
  }

  async start(storage: Storage): Promise<{
    readonly harness: Harness;
    readonly root: Conversation;
    readonly memory: ProjectMemoryHandle;
  }> {
    try {
      const config = this.#config();
      installProjectExtensions({
        registry: this.#registry,
        config: () => this.#config(),
        createTicket: (input, context) => this.createTicket(input, context),
        updateTicket: (id, input, context) =>
          this.updateTicket(id, input, context, { by: "router" }),
        sendTicket: (id, content, context) =>
          this.sendTicket(id, content, context, { by: "router" }),
        contextDirs: this.#deps.contextDirs,
        extensions: this.#deps.extensions,
        taskManager: this.tasks,
        onCompact: this.#compactionUsage.record,
        getMemoryBinding: () => this.#memoryBinding,
        getHarness: () => this.#requireHarness(),
      });
      this.#unbindMcp = this.#deps.mcp?.bindRegistry(this.#registry);

      const settings: HarnessSettings = {
        ...(this.#deps.settings ?? {}),
        steeringMode: this.#deps.settings?.steeringMode ?? "all",
      };
      const harness = await Harness.open(
        storage,
        {
          models: this.#deps.models,
          registry: this.#registry,
          settings,
          onReport: (report) => {
            logOperation("project.runtime_error", { reason: report.kind });
            this.#deps.onReport?.(report);
          },
          env: (target) => this.#envForTarget(target.cwd),
        },
        BACKGROUND_CONTEXT,
      );
      this.#harness = harness;
      this.#operations = observeProjectOperations(
        harness,
        await readLatestSeq(harness, BACKGROUND_CONTEXT),
      );
      this.tasks.setTransitionHook(recordTaskTransition);
      if (this.#ownsTaskManager)
        this.tasks.setConversationLabeler((conversationId) =>
          this.#labelConversation(harness, conversationId),
        );

      const root = await openRootConversation({
        harness,
        registry: this.#registry,
        cwd: config.workspaces[0],
        hasModelSlots: config.modelSlots !== undefined,
        routerModel: config.modelSlots?.router,
        compaction: this.#routerCompaction(config),
        toolPolicy: config.toolPolicy,
        mcp: this.#deps.mcp,
        context: BACKGROUND_CONTEXT,
      });
      this.#root = root;

      const memoryStore = await MemoryStore.open(
        harness,
        root.id,
        this.#livingContext,
        this.#deps.memoryLeafStorage,
        routerToolFacts,
      );
      this.#memoryStore = memoryStore;
      const history: EntryPager = (minEntryId, cursor, context) =>
        root.entries(
          { ...(minEntryId === undefined ? {} : { minEntryId }), order: "ascending" },
          ENTRY_PAGE,
          cursor,
          context,
        );
      const dreamer = new Dreamer({
        store: memoryStore,
        pager: history,
        summarizer: () => {
          const choice = this.#config().modelSlots?.dreamer;
          const summarize =
            this.#deps.memorySummarizer !== undefined
              ? this.#deps.memorySummarizer()
              : choice === undefined
                ? undefined
                : createSummarizer(this.#deps.models(), choice);
          if (summarize === undefined) return undefined;
          return async (task, signal) => {
            logOperation("dreamer.run", { conversationId: root.id });
            const result = await summarize(task, signal);
            logOperation("dreamer.completed", { conversationId: root.id });
            return result;
          };
        },
        harness,
        context: this.#livingContext,
        onChange: () => this.#memoryPulse?.changed(),
        onError: (error, info) => {
          logOperation("dreamer.failed", { conversationId: root.id, reason: info.phase });
          this.#deps.onError?.(error);
        },
      });
      this.#dreamer = dreamer;
      this.#memoryPulse = new MemoryPulseFeed(() => readMemoryPulse(memoryStore, dreamer));
      this.#memoryBinding = {
        store: memoryStore,
        budget: () => {
          const current = this.#config();
          return resolveRouterMemoryBudget({
            models: this.#deps.models(),
            model: current.modelSlots?.router,
            routerContextTokens: current.limits.routerContextTokens,
            routerMemoryViewRatio: current.limits.routerMemoryViewRatio,
            ...(this.#deps.memoryBudget === undefined
              ? {}
              : { memoryBudget: this.#deps.memoryBudget }),
          });
        },
        readable: () => dreamer.readable(),
        sync: (context) => dreamer.sync(context),
        history,
        opening: routerOpening,
      };

      const onError = this.#reportUnlessClosed();
      const reportError = this.#deps.onError === undefined ? {} : { onError: this.#deps.onError };
      this.#events = await ProjectEventFeed.open(harness, {
        context: this.#livingContext,
        ...reportError,
      });
      this.#scheduler = new RunScheduler(harness, {
        context: this.#livingContext,
        maxActiveWorkers: () => this.#config().limits.maxActiveWorkers,
        onTicketStopped: (ticketId) => this.#killTicketTasks(ticketId),
        ...reportError,
      });
      this.#routerFeed = new RouterFeed(harness, { context: this.#livingContext, ...reportError });

      this.#mcpSyncPass = new SerialPass(async () => {
        if (!this.#living.signal.aborted) await this.#reconfigureTools(this.#livingContext);
      }, onError);
      if (this.#deps.mcp !== undefined) {
        this.#unsubscribeMcp = this.#deps.mcp.subscribe(() => {
          this.#mcpSyncPass?.request();
        });
      }

      this.#applied = config;
      this.#configPass = new SerialPass(() => this.#applyConfigChanges(), onError);
      this.#unsubscribeConfig = this.#deps.config.subscribe(() => {
        this.#configPass?.request();
      });

      await Promise.all([
        this.#reconfigureTools(this.#livingContext),
        reconfigureWorkerCompactions(harness, this.#launcher, this.#livingContext),
        dreamer.sync(this.#livingContext),
      ]);
      this.#scheduler.request();
      this.#routerFeed.request();
      harness.resume();
      this.#configPass.request();
      return { harness, root, memory: { store: memoryStore, dreamer } };
    } catch (error) {
      await this.close().catch(() => undefined);
      throw error;
    }
  }

  snapshot(context: Context): Promise<ProjectState> {
    return readProjectSnapshot(this.#requireHarness(), this.projectId, context);
  }

  subscribeEvents(listener: ProjectEventListener): () => void {
    if (this.#events === undefined) throw new Error("Project event feed is not open");
    return this.#events.subscribe(listener);
  }

  subscribeMemory(listener: MemoryPulseListener): () => void {
    if (this.#memoryPulse === undefined) throw new Error("Project memory is not open");
    return this.#memoryPulse.subscribe(listener);
  }

  memoryPulse(): MemoryPulse | undefined {
    return this.#memoryPulse?.current;
  }

  get eventSeq(): number {
    return this.#events?.seq ?? 0;
  }

  async settled(): Promise<void> {
    await Promise.all([this.#scheduler?.idle(), this.#routerFeed?.idle(), this.#events?.idle()]);
  }

  get busy(): boolean {
    return (this.#scheduler?.active ?? false) || (this.#routerFeed?.active ?? false);
  }

  async configApplied(context: Context): Promise<void> {
    context.abortSignal?.throwIfAborted();
    const pass = this.#configPass;
    if (pass === undefined) throw new Error("Project config is not open");
    pass.request();
    await pass.idle();
    await this.#mcpSyncPass?.idle();
    context.abortSignal?.throwIfAborted();
    if (this.#configError !== undefined) throw this.#configError;
  }

  async findRouterSubmission(
    requestId: string,
    context: Context,
  ): Promise<RouterSubmissionReceipt | undefined> {
    const doc = await this.#requireHarness().snapshot(RouterSubmissionsDoc, context);
    const receipt = doc?.receipts.find((item) => item.requestId === requestId);
    return receipt === undefined ? undefined : { ...receipt };
  }

  async sendRouterMessage(
    content: UserInput,
    context: Context,
    options: RouterSendOptions = {},
  ): Promise<RouterSendResult> {
    if (typeof content === "string" ? content.trim() === "" : content.length === 0) {
      throw new ProjectError("invalid_message", "Message content must not be empty.");
    }
    const harness = this.#requireHarness();
    const mode = options.mode ?? "steer";
    const request = options.request;
    if (request !== undefined) {
      const existing = await this.findRouterSubmission(request.requestId, context);
      if (existing !== undefined) {
        return {
          ...deduplicatedReceipt(existing, request.fingerprint),
          summary: await readRouterSummary(harness, context),
        };
      }
    }
    await this.#deps.assertReady?.("router");
    const root = this.#requireRoot();
    const { date, weekday, timeZone } = localCalendarDate();
    const indexSnapshot = await harness.snapshot(ProjectIndexDoc, context);
    if (indexSnapshot?.routerInputDate !== date) {
      await harness.commit(async (tx) => {
        const index = await tx.doc(ProjectIndexDoc);
        if (index.routerInputDate !== date) {
          const anchor = `[Date: ${date} ${weekday}, ${timeZone}]`;
          await root.admit(tx, {
            type: "write",
            entry: {
              kind: DATE_ANCHOR_ENTRY_KIND,
              model: [{ role: "user", content: anchor, timestamp: Date.now() }],
              data: { date, timeZone, ...(weekday === undefined ? {} : { weekday }) },
            },
          });
          index.routerInputDate = date;
        }
      }, context);
    }
    const result = await harness.commit(async (tx): Promise<RouterSubmissionResult> => {
      if (request === undefined) {
        const submissionId = await root.admit(tx, { type: "input", content, whenBusy: mode });
        return { submissionId, mode, deduplicated: false };
      }
      const submissions = await tx.doc(RouterSubmissionsDoc);
      const existing = submissions.receipts.find((item) => item.requestId === request.requestId);
      if (existing !== undefined) return deduplicatedReceipt(existing, request.fingerprint);
      const submissionId = await root.admit(tx, {
        type: "input",
        content,
        whenBusy: mode,
        requestId: request.requestId,
      });
      const createdAt = Date.now();
      const cutoff = createdAt - ROUTER_SUBMISSION_RECEIPT_TTL_MS;
      const kept = submissions.receipts.filter((item) => item.createdAt >= cutoff);
      kept.push({ ...request, submissionId, mode, createdAt });
      submissions.receipts = kept.slice(-ROUTER_SUBMISSION_RECEIPT_LIMIT);
      return { requestId: request.requestId, submissionId, mode, deduplicated: false };
    }, context);
    return { ...result, summary: await readRouterSummary(harness, context) };
  }

  async pauseRouter(context: Context): Promise<RouterSummary> {
    await this.#requireRoot().abort(context);
    return readRouterSummary(this.#requireHarness(), context);
  }

  async restoreRouterInputs(
    id: number | undefined,
    context: Context,
  ): Promise<RestoreRouterInputsResponse> {
    const harness = this.#requireHarness();
    const root = this.#requireRoot();
    const inbox = await harness.snapshot(InboxDoc, root.id, context);
    const inputs = (inbox?.items ?? []).flatMap((item) =>
      item.mode !== "write" && (item.entry === undefined || item.entry.kind === "pi.user")
        ? [{ id: item.id, text: extractContentText(item.content) }]
        : [],
    );
    if (id !== undefined) {
      const input = inputs.find((item) => item.id === id);
      const result = input && (await harness.abortSubmission(input.id, context, root.id));
      return { restored: result === "aborted" && input ? [input] : [] };
    }
    await root.abort(context);
    const records = await Promise.all(
      inputs.map(async (input) => ({
        input,
        record: await (await harness.submission(input.id, context))?.status(context),
      })),
    );
    return {
      restored: records.flatMap(({ input, record }) =>
        record?.type === "input" &&
        record.status === "unanswered" &&
        record.reason === "aborted" &&
        record.entry === undefined
          ? [input]
          : [],
      ),
    };
  }

  async retryRouter(context: Context): Promise<RouterSummary> {
    const harness = this.#requireHarness();
    const root = this.#requireRoot();
    const view = await root.context(context);
    const lastEntry = view.entries.at(-1)?.id;
    const headEntry = view.head?.id;
    const tail =
      lastEntry === undefined || (headEntry !== undefined && headEntry > lastEntry)
        ? headEntry
        : lastEntry;
    await harness.commit(async (tx) => {
      const live = await tx.doc(LiveDoc, root.id);
      if (live.run !== undefined) {
        throw new ProjectError("invalid_action", "Router is currently running.");
      }
      if (tail !== (await tx.latestEntryId(root.id))) {
        throw new ProjectError("invalid_action", "Router history changed; try again.");
      }
      const edits: ContextEdit[] = [];
      if (
        live.runFailure === undefined ||
        live.runFailure.reason === "nothing_to_answer" ||
        live.runFailure.reason === "reset"
      ) {
        const promptIndex = view.contributions.findLastIndex((messages) =>
          messages.some((message) => message.role === "user"),
        );
        const prompt = view.entries[promptIndex];
        const last = view.messages.findLast(
          (message) => message.role === "user" || message.role === "assistant",
        );
        const restoredPrompt =
          view.head === prompt && view.head?.head !== undefined && CompactionEntry.is(view.head)
            ? await compactedRouterPrompt(tx, root.id, view.head.head)
            : undefined;
        if (
          prompt === undefined ||
          last?.role !== "assistant" ||
          (restoredPrompt === undefined && !UserEntry.is(prompt) && !AssistantEntry.is(prompt))
        ) {
          throw new ProjectError("invalid_action", "No completed Router turn to regenerate.");
        }
        for (let i = promptIndex + 1; i < view.entries.length; i++) {
          const entry = view.entries[i];
          if (
            entry !== undefined &&
            view.contributions[i]?.some(
              (message) => message.role === "assistant" || message.role === "toolResult",
            )
          ) {
            edits.push(
              restoredPrompt !== undefined && edits.length === 0
                ? { target: entry.id, action: "replace", messages: restoredPrompt }
                : { target: entry.id, action: "omit" },
            );
          }
        }
      }
      try {
        await root.admit(tx, { type: "continue" });
        if (edits.length > 0) await tx.appendEntry(root.id, { kind: "eevee.router-retry", edits });
      } catch (error) {
        if (error instanceof ConversationBusy) {
          throw new ProjectError("invalid_action", "Router is currently running.");
        }
        throw error;
      }
    }, context);
    return readRouterSummary(harness, context);
  }

  createTicket(input: CreateTicketRequest, context: Context): Promise<Ticket> {
    return createTicket(this.#requireHarness(), input, context);
  }

  async updateTicket(
    id: string,
    input: UpdateTicketRequest,
    context: Context,
    options: TicketUpdateOptions,
  ): Promise<Ticket> {
    const ticket = await updateTicket(this.#requireHarness(), id, input, context, options);
    if (ticket.status === "stopped" || ticket.status === "done") this.#killTicketTasks(ticket.id);
    this.#scheduler?.request();
    return ticket;
  }

  async sendTicket(
    id: string,
    content: string,
    context: Context,
    options: TicketUpdateOptions,
  ): Promise<Ticket> {
    const ticket = await sendTicket(
      this.#requireHarness(),
      this.#launcher,
      id,
      content,
      context,
      options,
    );
    this.#scheduler?.request();
    return ticket;
  }

  async resolveTicketConversation(id: string, context: Context): Promise<Conversation> {
    const harness = this.#requireHarness();
    const ticket = await readStoredTicket(harness, id, context);
    const conversation =
      ticket.run === undefined
        ? undefined
        : await harness.conversation(ticket.run.conversationId as ConversationId, context);
    if (conversation === undefined) {
      throw new ProjectError("ticket_not_found", `Ticket ${ticket.id} has not been sent yet.`);
    }
    return conversation;
  }

  async #labelConversation(
    harness: Harness,
    conversationId: ConversationId,
  ): Promise<string | undefined> {
    if (conversationId === ROOT_CONVERSATION_ID) return "Router";
    const ticket = await ticketForConversation(harness, conversationId, this.#livingContext).catch(
      () => undefined,
    );
    return ticket === undefined ? undefined : `Ticket ${ticket.id} "${ticket.title}"`;
  }

  #killTicketTasks(ticketId: TicketId | string): void {
    const harness = this.#harness;
    if (harness === undefined || this.#living.signal.aborted) return;
    void readStoredTicket(harness, ticketId, this.#livingContext)
      .then((ticket) =>
        ticket.run === undefined
          ? 0
          : killConversationTasks(
              harness,
              this.tasks,
              ticket.run.conversationId as ConversationId,
              "abort",
              this.#livingContext,
            ),
      )
      .catch((error: unknown) => {
        if (!this.#living.signal.aborted) this.#deps.onError?.(error);
      });
  }

  async usageReport(context: Context) {
    await this.#compactionUsage.idle();
    return projectUsage(this.#requireHarness(), this.#requireRoot().id, context);
  }

  ticketUsage(context: Context): Promise<Record<string, TicketUsageTotals>> {
    return ticketUsage(this.#requireHarness(), context);
  }

  async dailyUsage(context: Context): Promise<DailyUsageBucket[]> {
    return projectDailyUsage(this.#requireHarness(), this.#requireRoot().id, context);
  }

  close(): Promise<void> {
    this.#closePromise ??= this.#dispose();
    return this.#closePromise;
  }

  #config(): ProjectConfig {
    return this.#deps.config.current();
  }

  async #applyConfigChanges(): Promise<void> {
    if (this.#living.signal.aborted) return;
    const previous = this.#applied;
    const next = this.#config();
    try {
      if (previous !== undefined && previous !== next) {
        await this.#reconcileConfig(previous, next, this.#livingContext);
      }
      this.#applied = next;
      this.#configError = undefined;
    } catch (error) {
      this.#configError = error;
      throw error;
    }
  }

  async #reconcileConfig(
    previous: ProjectConfig,
    next: ProjectConfig,
    context: Context,
  ): Promise<void> {
    const cwdChanged = previous.workspaces[0] !== next.workspaces[0];
    const routerChanged = routerModelChanged(previous, next);
    if (cwdChanged || routerChanged) {
      await this.#requireRoot().configure(
        {
          ...(cwdChanged ? { cwd: next.workspaces[0] } : {}),
          ...(routerChanged ? this.#routerModelChange(next) : {}),
        },
        context,
      );
    }
    if (!deepEqualJson(previous.toolPolicy, next.toolPolicy)) {
      await this.#reconfigureTools(context);
    }
    if (workerCompactionChanged(previous, next)) {
      await reconfigureWorkerCompactions(this.#requireHarness(), this.#launcher, context);
    }
    if (previous.limits.maxActiveWorkers !== next.limits.maxActiveWorkers)
      this.#scheduler?.request();
    if (routerChanged || !deepEqualJson(previous.modelSlots?.dreamer, next.modelSlots?.dreamer)) {
      this.#dreamer?.wake();
    }
  }

  #routerModelChange(config: ProjectConfig): AgentChange {
    const model = config.modelSlots?.router;
    const compaction = this.#routerCompaction(config);
    return {
      model: model === undefined ? null : { provider: model.provider, modelId: model.modelId },
      thinkingLevel: model?.thinkingLevel ?? null,
      ...(compaction === undefined ? {} : { compaction }),
    };
  }

  #routerCompaction(config: ProjectConfig): CompactionSettings | null | undefined {
    return resolveRouterCompactionSettings({
      models: this.#deps.models(),
      model: config.modelSlots?.router,
      routerContextTokens: config.limits.routerContextTokens,
      routerMemoryViewRatio: config.limits.routerMemoryViewRatio,
      ...(this.#deps.memoryBudget === undefined ? {} : { memoryBudget: this.#deps.memoryBudget }),
      ...(this.#deps.settings?.compaction === undefined
        ? {}
        : { settingsCompaction: this.#deps.settings.compaction }),
    });
  }

  #reconfigureTools(context: Context): Promise<void> {
    return reconfigureRoles(
      this.#requireHarness(),
      this.#requireRoot(),
      {
        snapshot: this.#registry.snapshot(),
        toolPolicy: this.#config().toolPolicy,
        mcp: this.#deps.mcp,
      },
      context,
    );
  }

  #reportUnlessClosed(): { readonly onError?: (error: unknown) => void } {
    const report = this.#deps.onError;
    if (report === undefined) return {};
    return {
      onError: (error) => {
        if (!this.#living.signal.aborted) report(error);
      },
    };
  }

  #requireHarness(): Harness {
    if (this.#harness === undefined) throw new Error("Project harness is not open yet");
    return this.#harness;
  }

  #requireRoot(): Conversation {
    if (this.#root === undefined) throw new Error("Project root conversation is not open yet");
    return this.#root;
  }

  #envForTarget(targetCwd: string | undefined): NodeExecutionEnv {
    const primary = this.#config().workspaces[0];
    const cwd = targetCwd === undefined ? primary : resolve(primary, targetCwd);
    let environment = this.#environments.get(cwd);
    if (environment === undefined) {
      environment = createManagedExecutionEnv({ cwd });
      this.#environments.set(cwd, environment);
    }
    return environment;
  }

  async #dispose(): Promise<void> {
    this.#living.abort();
    this.#unsubscribeConfig?.();
    this.#configPass?.close();
    await this.#configPass?.idle();
    this.#unsubscribeMcp?.();
    this.#mcpSyncPass?.close();
    await this.#mcpSyncPass?.idle();
    await this.#events?.close();
    this.#scheduler?.close();
    await this.#scheduler?.idle();
    this.#routerFeed?.close();
    await this.#routerFeed?.idle();
    await this.#dreamer?.close();
    await this.#memoryStore?.close();
    this.#memoryPulse?.close();
    await this.#compactionUsage.flushAndClose();
    try {
      await this.#harness?.close(BACKGROUND_CONTEXT);
    } finally {
      this.#operations?.detach();
      this.#unbindMcp?.();
      if (this.#ownsTaskManager) await this.tasks.close().catch(() => undefined);
      await Promise.all(
        [...this.#environments.values()].map((environment) =>
          environment.cleanup(BACKGROUND_CONTEXT).catch(() => undefined),
        ),
      );
    }
  }
}
