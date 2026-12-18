import { resolve } from "node:path";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import {
  type AgentChange,
  type CommitObservation,
  type CompactionSettings,
  type Conversation,
  type ConversationId,
  createRegistry,
  Harness,
  type HarnessSettings,
  type Registry,
  ROOT_CONVERSATION_ID,
  type Storage,
  type UserInput,
} from "@earendil-works/pi-durable";
import type { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createManagedExecutionEnv, TaskManager } from "@eevee/agent";
import {
  type CreateTicketRequest,
  deepEqualJson,
  type ProjectId,
  type ProjectState,
  type RouterSummary,
  type StopTicketRequest,
  type Ticket,
  type UpdateTicketRequest,
  type WorkerTarget,
} from "@eevee/protocol";
import { localCalendarDate } from "./date-anchor.ts";
import {
  DATE_ANCHOR_ENTRY_KIND,
  ProjectIndexDoc,
  type RouterSubmissionMode,
  type RouterSubmissionReceipt,
  RouterSubmissionsDoc,
  type StoredWorker,
  WorkQueueDoc,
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
  resolveRouterCompactionSettings,
} from "./role-config.ts";
import { RouterFeed } from "./router-feed.ts";
import { RouterFiles } from "./router-files.ts";
import { RouterOutboxDoc } from "./router-outbox.ts";
import { RunScheduler } from "./run-scheduler.ts";
import { durablePass, type SerialPass } from "./serial-pass.ts";
import {
  assertFingerprint,
  type RouterSendOptions,
  retainReceipts,
  syncQueuedDrafts,
} from "./submissions.ts";
import { recordTaskTransition } from "./task-events.ts";
import { killConversationTasks } from "./task-ops.ts";
import { sendTicket } from "./ticket-dispatch.ts";
import { createTicket, updateTicket } from "./ticket-ops.ts";
import { readStoredTicket, ticketForConversation } from "./ticket-store.ts";
import { requireWorker, verifyWorkerBindings } from "./ticket-workers.ts";
import {
  type DailyUsageBucket,
  projectDailyUsage,
  projectUsage,
  type TicketUsageTotals,
  ticketUsage,
} from "./usage.ts";
import { readRouterSummary } from "./views.ts";
import { WorkerLauncher } from "./worker-launcher.ts";
import type { WorkspaceFileRef, WorkspacePath } from "./workspace-paths.ts";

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

  #applied: { config: ProjectConfig; generation: number } | undefined;
  #desiredGeneration = 0;
  #rolesChangedAt = 0;
  #configError: unknown;
  #configPass: SerialPass | undefined;
  #unsubscribeConfig: (() => void) | undefined;
  #harness: Harness | undefined;
  #operations: CommitObservation | undefined;
  #root: Conversation | undefined;
  #unbindMcp: (() => void) | undefined;
  #unsubscribeMcp: (() => void) | undefined;
  #files: RouterFiles | undefined;
  #events: ProjectEventFeed | undefined;
  #scheduler: RunScheduler | undefined;
  #routerFeed: RouterFeed | undefined;
  #memory: RouterMemory | undefined;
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
        createTicket: this.work.create,
        updateTicket: this.work.update,
        sendTicket: this.work.send,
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
      const openingWorkers = await verifyWorkerBindings(harness, BACKGROUND_CONTEXT);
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

      const reportError = this.#deps.onError === undefined ? {} : { onError: this.#deps.onError };
      const files = new RouterFiles(harness, () => this.#config().workspaces, this.#deps.onError);
      this.#files = files;
      this.#events = await ProjectEventFeed.open(harness, this.projectId, {
        onAssistantEntry: (entry) => files.capture(entry),
        context: this.#livingContext,
        ...reportError,
      });
      this.#scheduler = new RunScheduler(harness, {
        context: this.#livingContext,
        maxActiveWorkers: () => this.#config().limits.maxActiveWorkers,
        stopTasks: (id) =>
          killConversationTasks(harness, this.tasks, id, "abort", this.#livingContext),
        ...reportError,
      });
      this.#routerFeed = new RouterFeed(harness, { context: this.#livingContext, ...reportError });

      this.#applied = { config, generation: 0 };
      const pass = durablePass(() => this.#applyConfigChanges(), this.#livingContext, {
        retry: { maxRetries: 5 },
        onError: (error) => {
          if (!this.#living.signal.aborted) this.#deps.onError?.(error);
        },
      });
      this.#configPass = pass;
      const changed = () => {
        this.#desiredGeneration++;
        pass.request();
      };
      this.#unsubscribeConfig = this.#deps.config.subscribe(changed);
      this.#unsubscribeMcp = this.#deps.mcp?.subscribe(() => {
        changed();
        this.#rolesChangedAt = this.#desiredGeneration;
      });

      await this.#reconfigureRoles(this.#livingContext, openingWorkers);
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

  async snapshot(context: Context): Promise<ProjectState> {
    context.abortSignal?.throwIfAborted();
    if (!this.#events) throw new Error("Project event feed is not open");
    return this.#events.snapshot();
  }

  subscribeEvents(listener: ProjectEventListener): () => void {
    if (this.#events === undefined) throw new Error("Project event feed is not open");
    return this.#events.subscribe(listener);
  }

  async settled(): Promise<void> {
    await Promise.all([
      this.#scheduler?.idle(),
      this.#routerFeed?.idle(),
      this.#events?.idle(),
      this.#files?.idle(),
    ]);
  }

  get busy(): boolean {
    return (this.#scheduler?.active ?? false) || (this.#routerFeed?.active ?? false);
  }

  async needsRecovery(context: Context = BACKGROUND_CONTEXT): Promise<boolean> {
    const harness = this.#harness;
    if (!harness) return false;
    const wake = harness.wake();
    if (wake.active || wake.at !== undefined) return true;
    if (this.tasks.hasPendingWork()) return true;
    if (this.#events?.active || this.#files?.active || this.#compactionUsage.active) return true;
    const [queue, outbox, inspection] = await Promise.all([
      harness.snapshot(WorkQueueDoc, context),
      harness.snapshot(RouterOutboxDoc, context),
      harness.inspect(context),
    ]);
    return (
      (queue?.ticketIds.length ?? 0) > 0 ||
      (queue?.taskTicketIds.length ?? 0) > 0 ||
      (outbox?.pending.length ?? 0) > 0 ||
      inspection.tasks.length > 0 ||
      inspection.submissions.length > 0
    );
  }

  async canEvict(context: Context = BACKGROUND_CONTEXT): Promise<boolean> {
    if (this.busy || this.#configPass?.active || this.#memory?.busy) {
      return false;
    }
    return !(await this.needsRecovery(context));
  }

  get configStatus() {
    return {
      desiredGeneration: this.#desiredGeneration,
      appliedGeneration: this.#applied?.generation ?? 0,
      failed: this.#configError !== undefined,
    };
  }

  async configApplied(context: Context): Promise<void> {
    context.abortSignal?.throwIfAborted();
    const pass = this.#configPass;
    if (pass === undefined) throw new Error("Project config is not open");
    pass.request();
    await pass.idle();
    context.abortSignal?.throwIfAborted();
    if (this.#configError !== undefined) throw this.#configError;
  }

  async routerFileTarget(
    entryId: number,
    ref: WorkspaceFileRef,
    context: Context,
  ): Promise<WorkspacePath | undefined> {
    return this.#files?.target(entryId, ref, context);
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
    // Pi permits only one admission per transaction; the date must precede the input.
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
      const submissions = await tx.doc(RouterSubmissionsDoc);
      const existing =
        request && submissions.receipts.find((item) => item.requestId === request.requestId);
      if (existing && request) return deduplicatedReceipt(existing, request.fingerprint);
      const submissionId = await root.admit(tx, {
        type: "input",
        content,
        whenBusy: mode,
        ...(request && { requestId: request.requestId }),
      });
      await syncQueuedDrafts(tx, submissions, submissionId, options.original);
      if (!request) return { submissionId, mode, deduplicated: false };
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

  readonly work = {
    create: (input: CreateTicketRequest, context: Context = BACKGROUND_CONTEXT) =>
      createTicket(this.#requireHarness(), input, context),
    update: (id: string, input: UpdateTicketRequest, context: Context = BACKGROUND_CONTEXT) =>
      updateTicket(this.#requireHarness(), id, input, context, {
        by: "router",
        workspaces: this.#config().workspaces,
      }),
    send: (
      id: string,
      target: WorkerTarget,
      content: string,
      callId: string,
      taskId: number,
      context: Context = BACKGROUND_CONTEXT,
    ) =>
      sendTicket(this.#requireHarness(), this.#launcher, id, target, content, context, {
        callId,
        request: { requestId: `router/${taskId}`, fingerprint: content },
      }),
  };

  stopTicket(id: string, input: StopTicketRequest, context: Context): Promise<Ticket> {
    return updateTicket(this.#requireHarness(), id, input, context, { by: "user" });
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
      `Ticket ${owner.ticket.id} "${owner.ticket.title}" · Worker ${conversationId} "${owner.worker.title}"`
    );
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
    const applied = this.#applied;
    if (!applied || this.#living.signal.aborted) return;
    const generation = this.#desiredGeneration;
    try {
      const next = this.#config();
      const refreshRoles = this.#rolesChangedAt > applied.generation;
      if (applied.config !== next || refreshRoles || this.#configError !== undefined) {
        await this.#reconcileConfig(applied.config, next, refreshRoles);
      }
      this.#applied = { config: next, generation };
      this.#configError = undefined;
    } catch (error) {
      this.#configError = error;
      // Throwing would replace the newer pending pass with a retry of this failure.
      if (generation === this.#desiredGeneration) throw error;
    }
  }

  async #reconcileConfig(
    previous: ProjectConfig,
    next: ProjectConfig,
    refreshRoles: boolean,
  ): Promise<void> {
    const context = this.#livingContext;
    const retry = this.#configError !== undefined;
    const cwdChanged = retry || previous.workspaces[0] !== next.workspaces[0];
    const routerChanged = retry || routerModelChanged(previous, next);
    if (cwdChanged || routerChanged) {
      await this.#requireRoot().configure(
        {
          ...(cwdChanged ? { cwd: next.workspaces[0] } : {}),
          ...(routerChanged ? this.#routerModelChange(next) : {}),
        },
        context,
      );
    }
    if (retry || !deepEqualJson(previous.modelSlots?.dreamer, next.modelSlots?.dreamer)) {
      this.#memory?.reconfigure();
    }
    if (
      retry ||
      refreshRoles ||
      !deepEqualJson(previous.toolPolicy, next.toolPolicy) ||
      workerCompactionChanged(previous, next)
    ) {
      await this.#reconfigureRoles(context);
    }
    if (retry || previous.limits.maxActiveWorkers !== next.limits.maxActiveWorkers)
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

  #reconfigureRoles(context: Context, openingWorkers?: readonly StoredWorker[]): Promise<void> {
    return reconfigureRoles(
      this.#requireHarness(),
      this.#requireRoot(),
      {
        snapshot: this.#registry.snapshot(),
        toolPolicy: this.#config().toolPolicy,
        mcp: this.#deps.mcp,
      },
      this.#launcher,
      context,
      openingWorkers,
    );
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
    this.#unsubscribeMcp?.();
    this.#configPass?.close();
    await this.#configPass?.idle();
    await this.#events?.close();
    await this.#files?.idle();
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
