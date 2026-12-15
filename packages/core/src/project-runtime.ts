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
  type CreateTicketRequest,
  deepEqualJson,
  extractContentText,
  type ProjectId,
  type ProjectState,
  REPLY_RECOVERY_ENTRY_KIND,
  type RestoreRouterInputsResponse,
  type RouterSummary,
  type SendTicketResponse,
  type Ticket,
  type UpdateTicketRequest,
  type WorkerTarget,
} from "@eevee/protocol";
import { localCalendarDate } from "./date-anchor.ts";
import {
  DATE_ANCHOR_ENTRY_KIND,
  ProjectIndexDoc,
  ROUTER_RETRY_ENTRY_KIND,
  type RouterSubmissionMode,
  type RouterSubmissionReceipt,
  RouterSubmissionsDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { ProjectEventFeed, type ProjectEventListener } from "./event-feed.ts";
import { readLatestSeq } from "./events.ts";
import { RouterMemory } from "./memory/runtime.ts";
import { yieldRouterNotice } from "./notice.ts";
import { logOperation, observeProjectOperations } from "./operational-log.ts";
import type { OpenProjectDeps } from "./project.ts";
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
} from "./role-config.ts";
import { RouterFeed } from "./router-feed.ts";
import { RunScheduler } from "./run-scheduler.ts";
import { SerialPass } from "./serial-pass.ts";
import { assertFingerprint, type MessageSendOptions, retainReceipts } from "./submissions.ts";
import { recordTaskTransition } from "./task-events.ts";
import { killConversationTasks } from "./task-ops.ts";
import { sendTicket, type TicketSendOptions } from "./ticket-dispatch.ts";
import {
  createTicket,
  readStoredTicket,
  referenceTicket,
  requireTicketInTx,
  type TicketUpdateOptions,
  ticketForConversation,
  updateTicket,
} from "./ticket-ops.ts";
import { requireWorker, verifyWorkerBindings } from "./ticket-workers.ts";
import {
  type DailyUsageBucket,
  projectDailyUsage,
  projectUsage,
  type TicketUsageTotals,
  ticketUsage,
} from "./usage.ts";
import { readProjectSnapshot, readRouterSummary } from "./views.ts";
import { WorkerLauncher } from "./worker-launcher.ts";

const ROUTER_SCAN_PAGE = 200;

async function compactedRouterPrompt(tx: Tx, conversationId: ConversationId, firstKept: EntryId) {
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(
      { conversationId, maxEntryId: firstKept },
      ROUTER_SCAN_PAGE,
      cursor,
    );
    for (const entry of page.items) {
      if (entry.id === firstKept) continue;
      if (ResetEntry.is(entry)) return undefined;
      if (
        entry.head !== undefined ||
        entry.kind === DATE_ANCHOR_ENTRY_KIND ||
        entry.kind === REPLY_RECOVERY_ENTRY_KIND
      ) {
        continue;
      }
      const messages = entry.model?.filter((message) => message.role === "user") ?? [];
      if (messages.length > 0) return UserEntry.is(entry) ? messages : undefined;
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return undefined;
}

function routerModelChanged(previous: ProjectConfig, next: ProjectConfig): boolean {
  return (
    !deepEqualJson(previous.modelSlots?.router, next.modelSlots?.router) ||
    previous.limits.routerContextTokens !== next.limits.routerContextTokens
  );
}

function workerCompactionChanged(previous: ProjectConfig, next: ProjectConfig): boolean {
  return (
    !deepEqualJson(defaultWorkerModel(previous), defaultWorkerModel(next)) ||
    previous.limits.workerContextTokens !== next.limits.workerContextTokens
  );
}

export type RouterSendOptions = MessageSendOptions & {
  readonly ticket?: { readonly ticketId: string };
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
  assertFingerprint(receipt, fingerprint);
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
  #unbindMcp: (() => void) | undefined;
  #unsubscribeMcp: (() => void) | undefined;
  #events: ProjectEventFeed | undefined;
  #scheduler: RunScheduler | undefined;
  #routerFeed: RouterFeed | undefined;
  #memory: RouterMemory | undefined;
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
  }> {
    try {
      const config = this.#config();
      installProjectExtensions({
        registry: this.#registry,
        config: () => this.#config(),
        createTicket: (input, context) => this.createTicket(input, context),
        updateTicket: (id, input, context) =>
          this.updateTicket(id, input, context, { by: "router" }),
        sendTicket: (id, target, content, callId, taskId, context) =>
          this.sendTicket(id, target, content, context, {
            by: "router",
            callId,
            request: { requestId: `router/${taskId}`, fingerprint: content },
          }),
        contextDirs: this.#deps.contextDirs,
        extensions: this.#deps.extensions,
        taskManager: this.tasks,
        snapshot: async (id, context, at) =>
          (await this.#harness?.conversation(id, context))?.context(context, { at }),
        onCompactionUsage: this.#compactionUsage.record,
        memory: this.#deps.openMemoryIndex ? () => this.#memory : undefined,
        onError: this.#deps.onError,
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
      await verifyWorkerBindings(harness, BACKGROUND_CONTEXT);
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
      if (this.#deps.openMemoryIndex) {
        try {
          this.#memory = new RouterMemory({
            root,
            harness,
            index: this.#deps.openMemoryIndex(),
            context: this.#livingContext,
            deps: this.#deps,
          });
        } catch (error) {
          this.#deps.onError?.(error);
        }
      }

      const onError = this.#reportUnlessClosed();
      const reportError = this.#deps.onError === undefined ? {} : { onError: this.#deps.onError };
      this.#events = await ProjectEventFeed.open(harness, {
        context: this.#livingContext,
        ...reportError,
      });
      this.#scheduler = new RunScheduler(harness, {
        context: this.#livingContext,
        maxActiveWorkers: () => this.#config().limits.maxActiveWorkers,
        onTicketStopped: (ids) => this.#killTasks(ids),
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
      ]);
      this.#scheduler.request();
      this.#routerFeed.request();
      harness.resume();
      this.#configPass.request();
      return { harness, root };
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
    await this.#memory?.refreshIfIdle(context);
    if (mode === "steer") await yieldRouterNotice(harness, context);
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
      const submissions = request && (await tx.doc(RouterSubmissionsDoc));
      const existing =
        request && submissions?.receipts.find((item) => item.requestId === request.requestId);
      if (existing && request) return deduplicatedReceipt(existing, request.fingerprint);
      const ticket = options.ticket && (await requireTicketInTx(tx, options.ticket.ticketId));
      const submissionId = await root.admit(tx, {
        type: "input",
        content: ticket ? referenceTicket(ticket, content) : content,
        whenBusy: mode,
        ...(request && { requestId: request.requestId }),
      });
      if (!request || !submissions) return { submissionId, mode, deduplicated: false };
      submissions.receipts = retainReceipts(submissions.receipts, {
        ...request,
        submissionId,
        mode,
        createdAt: Date.now(),
      });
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
        const promptIndex = view.contributions.findLastIndex(
          (messages, index) =>
            view.entries[index]?.kind !== REPLY_RECOVERY_ENTRY_KIND &&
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
            (entry.kind === REPLY_RECOVERY_ENTRY_KIND ||
              view.contributions[i]?.some(
                (message) => message.role === "assistant" || message.role === "toolResult",
              ))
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
        if (edits.length > 0)
          await tx.appendEntry(root.id, { kind: ROUTER_RETRY_ENTRY_KIND, edits });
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
    if (
      input.status === "stopped" &&
      ticket.status === "stopped" &&
      input.conversationId !== undefined
    )
      this.#killTasks([input.conversationId]);
    if (input.status === "done" && ticket.status === "done")
      this.#killTasks(ticket.workers.map((worker) => worker.conversationId));
    this.#scheduler?.request();
    return ticket;
  }

  async sendTicket(
    id: string,
    target: WorkerTarget,
    content: UserInput,
    context: Context,
    options: TicketSendOptions,
  ): Promise<SendTicketResponse> {
    const ticket = await sendTicket(
      this.#requireHarness(),
      this.#launcher,
      id,
      target,
      content,
      context,
      options,
    );
    this.#scheduler?.request();
    return ticket;
  }

  async resolveTicketConversation(
    id: string,
    conversationId: number,
    context: Context,
  ): Promise<Conversation> {
    const harness = this.#requireHarness();
    const ticket = await readStoredTicket(harness, id, context);
    const worker = requireWorker(ticket, conversationId);
    const conversation = await harness.conversation(
      worker.conversationId as ConversationId,
      context,
    );
    if (!conversation)
      throw new ProjectError("ticket_not_found", `Worker ${conversationId} is unavailable.`);
    return conversation;
  }

  async #labelConversation(
    harness: Harness,
    conversationId: ConversationId,
  ): Promise<string | undefined> {
    if (conversationId === ROOT_CONVERSATION_ID) return "Router";
    const owner = await ticketForConversation(harness, conversationId, this.#livingContext).catch(
      () => undefined,
    );
    return (
      owner &&
      `Ticket ${owner.ticket.id} "${owner.ticket.title}" · Worker ${conversationId} "${owner.worker.assignment}"`
    );
  }

  #killTasks(conversationIds: readonly number[]): void {
    const harness = this.#harness;
    if (!harness || this.#living.signal.aborted) return;
    for (const id of conversationIds) {
      void killConversationTasks(
        harness,
        this.tasks,
        id as ConversationId,
        "abort",
        this.#livingContext,
      ).catch((error: unknown) => {
        if (!this.#living.signal.aborted) this.#deps.onError?.(error);
      });
    }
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
    if (!deepEqualJson(previous.modelSlots?.dreamer, next.modelSlots?.dreamer)) {
      this.#memory?.reconfigure();
    }
    if (!deepEqualJson(previous.toolPolicy, next.toolPolicy)) {
      await this.#reconfigureTools(context);
    }
    if (workerCompactionChanged(previous, next)) {
      await reconfigureWorkerCompactions(this.#requireHarness(), this.#launcher, context);
    }
    if (previous.limits.maxActiveWorkers !== next.limits.maxActiveWorkers)
      this.#scheduler?.request();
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
    await this.#memory?.close();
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
