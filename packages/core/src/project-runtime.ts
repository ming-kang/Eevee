import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import {
  type CommitObservation,
  type Conversation,
  type ConversationId,
  createRegistry,
  Harness,
  type HarnessSettings,
  type Registry,
  ROOT_CONVERSATION_ID,
  type Storage,
} from "@earendil-works/pi-durable";
import type { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
  abortActiveBackgroundTasks,
  type ContextSnapshot,
  createManagedExecutionEnv,
  isOwnedBackgroundShellTask,
} from "@eevee/agent";
import { readableMarkdown } from "@eevee/genui";
import type {
  Actor,
  BackgroundTaskId,
  ProjectId,
  ProjectState,
  SendRouterMessageResponse,
  TicketId,
  TicketTextEditRequest,
  WorkerId,
  WorkerTarget,
} from "@eevee/protocol";
import { createCompactionCheckpoint } from "./compaction-checkpoint.ts";
import { AgentScheduleDoc, RouterSubmissionsDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { MarksDoc, marksIndexView } from "./history/marks.ts";
import { syncEvents } from "./history/projection.ts";
import type { RouterHistoryAccess, RouterHistoryIndex } from "./history/records.ts";
import { logOperation, observeProjectOperations } from "./operational-log.ts";
import type { OpenProjectDeps } from "./project.ts";
import type { ProjectConfig } from "./project-config.ts";
import { installProjectExtensions } from "./project-extensions.ts";
import {
  hasScheduledWork,
  inspectProjectSession,
  verifyProjectSession,
} from "./project-session.ts";
import { ProjectStateTracker } from "./project-state.ts";
import { reconcileRoles } from "./role-config.ts";
import { RouterFiles } from "./router-files.ts";
import { RunScheduler } from "./run-scheduler.ts";
import { durablePass, type SerialPass } from "./serial-pass.ts";
import {
  admitRouterMessage,
  type RouterInput,
  type RouterSendOptions,
  replayRouterMessage,
} from "./submissions.ts";
import { sendTicket } from "./ticket-dispatch.ts";
import { TicketMentionIndexSync } from "./ticket-mentions.ts";
import {
  type CreateTicketInput,
  closeTicket,
  closeWorker,
  createTicket,
  editTicket,
  openTicket,
} from "./ticket-ops.ts";
import { readStoredTicket } from "./ticket-store.ts";
import { requireWorker, workerConversationId } from "./ticket-workers.ts";
import { DailyUsageTracker, projectUsage, ticketUsage } from "./usage.ts";
import { createWorkerCleanupTask, type WorkerCleanupTask } from "./worker-cleanup.ts";
import { WorkerLauncher } from "./worker-launcher.ts";
import type { WorkspaceFileRef, WorkspacePath } from "./workspace-paths.ts";

export class ProjectRuntime {
  readonly projectId: ProjectId;
  readonly workerCleanupTask: WorkerCleanupTask;
  readonly historyIndex?: RouterHistoryAccess;
  readonly #deps: OpenProjectDeps;
  readonly #living = new AbortController();
  readonly #livingContext: Context;
  readonly #registry: Registry;
  readonly #launcher: WorkerLauncher;
  readonly #taskLogPath: (conversationId: ConversationId, taskId: BackgroundTaskId) => string;
  readonly #environments = new Map<string, NodeExecutionEnv>();

  #applied: { config: ProjectConfig; generation: number } | undefined;
  #desiredGeneration = 0;
  #configError: unknown;
  #configPass: SerialPass | undefined;
  #unsubscribeConfig: (() => void) | undefined;
  #harness: Harness | undefined;
  #operations: CommitObservation | undefined;
  #root: Conversation | undefined;
  #unbindMcp: (() => void) | undefined;
  #unsubscribeMcp: (() => void) | undefined;
  #files: RouterFiles | undefined;
  #events: ProjectStateTracker | undefined;
  #scheduler: RunScheduler | undefined;
  #mentions: TicketMentionIndexSync | undefined;
  #routerIndex: RouterHistoryIndex | undefined;
  #routerIndexDirty = true;
  #routerIndexSyncing: Promise<void> | undefined;
  #routerIndexObservation: CommitObservation | undefined;
  #usageTracker: DailyUsageTracker | undefined;
  #closePromise: Promise<void> | undefined;

  constructor(deps: OpenProjectDeps) {
    this.#deps = deps;
    this.projectId = deps.projectId;
    const open = deps.openRouterIndex;
    if (open) {
      this.historyIndex = async (context) => {
        while (this.#routerIndexSyncing) await this.#routerIndexSyncing;
        this.#routerIndex ??= open();
        if (this.#routerIndexDirty) {
          const index = this.#routerIndex;
          this.#routerIndexDirty = false;
          this.#routerIndexSyncing = syncEvents(this.#requireRoot(), index, context)
            .catch((error: unknown) => {
              this.#routerIndexDirty = true;
              throw error;
            })
            .finally(() => {
              this.#routerIndexSyncing = undefined;
            });
          await this.#routerIndexSyncing;
        }
        const marks = await this.#requireHarness().snapshot(MarksDoc, context);
        return marksIndexView(
          this.#routerIndex,
          marks ?? { byEntry: {}, hidden: {}, resetFrom: 0 },
        );
      };
    }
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
    this.#taskLogPath =
      deps.taskLogPath ??
      ((conversationId, taskId) =>
        join(tmpdir(), "eevee-tasks", deps.projectId, `${conversationId}-${taskId}.log`));
    this.workerCleanupTask = createWorkerCleanupTask({
      abortSubmission: (conversationId, id) =>
        this.#requireHarness().abortSubmission(id, BACKGROUND_CONTEXT, conversationId),
    });
  }

  async start(storage: Storage): Promise<{
    readonly harness: Harness;
    readonly root: Conversation;
  }> {
    try {
      const changed = () => {
        this.#desiredGeneration++;
        this.#configPass?.request();
      };
      this.#unsubscribeConfig = this.#deps.config.subscribe(changed);
      this.#unsubscribeMcp = this.#deps.mcp?.subscribe(changed);
      const snapshot: ContextSnapshot = async (id, context, at) =>
        (await this.#harness?.conversation(id, context))?.context(context, { at });
      installProjectExtensions({
        registry: this.#registry,
        config: () => this.#config(),
        work: this.work,
        contextDirs: this.#deps.contextDirs,
        extensions: this.#deps.extensions,
        taskLogPath: this.#taskLogPath,
        ...(this.#deps.tasks === undefined ? {} : { tasks: this.#deps.tasks }),
        checkpoint: createCompactionCheckpoint(snapshot, this.historyIndex),
        snapshot,
        getHarness: () => this.#requireHarness(),
        signal: this.#living.signal,
        onError: this.#deps.onError,
        retry: () => ({
          enabled: true,
          maxRetries: 3,
          baseDelayMs: 2_000,
          ...this.#deps.settings?.retry,
        }),
        ...(this.#deps.imageProcessor ? { imageProcessor: this.#deps.imageProcessor } : {}),
        routerHistory: this.historyIndex,
        workerCleanupTask: this.workerCleanupTask,
      });
      this.#unbindMcp = this.#deps.mcp?.bindRegistry(this.#registry);

      const settings: HarnessSettings = {
        ...(this.#deps.settings ?? {}),
        steeringMode: "all",
        afterFailedRun: "keep",
        followUpMode: this.#deps.settings?.followUpMode ?? "all",
      };
      const session = await inspectProjectSession(
        storage,
        this.projectId,
        this.#deps.allowSessionCreation,
      );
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
      if (this.historyIndex) {
        this.#routerIndexObservation = harness.observeCommits({
          advance: ({ changes }) => {
            if (changes.some((change) => change.type === "entry")) this.#routerIndexDirty = true;
          },
          end: () => {},
        });
      }
      await verifyProjectSession(harness, this.projectId, session);
      await this.#deps.onSessionVerified?.();
      this.#operations = observeProjectOperations(harness);

      const generation = this.#desiredGeneration;
      const config = this.#config();
      const root = await this.#reconcileRoles(config);
      this.#root = root;
      this.#usageTracker = new DailyUsageTracker(
        harness,
        root.id,
        BACKGROUND_CONTEXT,
        this.#deps.onError,
      );

      const reportError = this.#deps.onError === undefined ? {} : { onError: this.#deps.onError };
      const files = new RouterFiles(harness, () => this.#config().workspaces, this.#deps.onError);
      this.#files = files;
      this.#events = await ProjectStateTracker.open(harness, this.projectId, {
        onAssistantEntry: (entry) => files.capture(entry),
        readable: this.readable,
        context: this.#livingContext,
        ...reportError,
      });
      this.#scheduler = new RunScheduler(harness, storage, {
        context: this.#livingContext,
        maxActiveWorkers: () => this.#config().limits.maxActiveWorkers,
        ...reportError,
      });
      const mentionRoot = await harness.conversation(ROOT_CONVERSATION_ID, this.#livingContext);
      if (mentionRoot)
        this.#mentions = new TicketMentionIndexSync(harness, mentionRoot, this.projectId, {
          context: this.#livingContext,
          ...(this.#deps.onError ? { onError: this.#deps.onError } : {}),
        });

      this.#applied = { config, generation };
      this.#configPass = durablePass(() => this.#applyConfigChanges(), {
        context: this.#livingContext,
        retry: { maxRetries: 5 },
        onError: (error) => {
          if (!this.#living.signal.aborted) this.#deps.onError?.(error);
        },
      });
      this.#scheduler.request();
      harness.resume();
      this.#configPass.request();
      return { harness, root };
    } catch (error) {
      if (!this.#harness) await storage.close(BACKGROUND_CONTEXT).catch(() => undefined);
      await this.close().catch(() => undefined);
      throw error;
    }
  }

  async snapshot(): Promise<ProjectState> {
    if (!this.#events) throw new Error("Project event feed is not open");
    return this.#events.snapshot();
  }

  subscribe(listener: (state: ProjectState) => void): () => void {
    if (this.#events === undefined) throw new Error("Project state tracker is not open");
    return this.#events.subscribe(listener);
  }

  async settled(): Promise<void> {
    await Promise.all([
      this.#scheduler?.idle(),
      this.#events?.idle(),
      this.#files?.idle(),
      this.#mentions?.idle(),
    ]);
  }

  get busy(): boolean {
    return this.#scheduler?.active ?? false;
  }

  async needsRecovery(): Promise<boolean> {
    const harness = this.#harness;
    if (!harness) return false;
    const context = BACKGROUND_CONTEXT;
    if (harness.wake().active) return true;
    if (this.#events?.active || this.#files?.active || this.busy) return true;
    const [queue, inspection] = await Promise.all([
      harness.snapshot(AgentScheduleDoc, context),
      harness.inspect(context),
    ]);
    return (
      hasScheduledWork(queue) ||
      inspection.submissions.length > 0 ||
      inspection.tasks.some(
        (task) =>
          task.state.kind === "running" ||
          task.state.kind === "pending" ||
          (isOwnedBackgroundShellTask(task.record, task.record.conversationId, task.record.id) &&
            task.state.kind !== "blocked"),
      )
    );
  }

  async canEvict(): Promise<boolean> {
    if (this.busy || this.#configPass?.active) return false;
    return !(await this.needsRecovery());
  }

  get configStatus() {
    return {
      desiredGeneration: this.#desiredGeneration,
      appliedGeneration: this.#applied?.generation ?? 0,
      failed: this.#configError !== undefined,
    };
  }

  async configApplied(): Promise<void> {
    const pass = this.#configPass;
    if (pass === undefined) throw new Error("Project config is not open");
    pass.request();
    await pass.idle();
    if (this.#configError !== undefined) throw this.#configError;
  }

  async routerFileTarget(
    entryId: number,
    ref: WorkspaceFileRef,
  ): Promise<WorkspacePath | undefined> {
    return this.#files?.target(entryId, ref, BACKGROUND_CONTEXT);
  }

  async sendRouterMessage(
    input: RouterInput,
    options: RouterSendOptions = {},
  ): Promise<SendRouterMessageResponse> {
    const context = BACKGROUND_CONTEXT;
    const harness = this.#requireHarness();
    if (options.request) {
      const submissions = await harness.snapshot(RouterSubmissionsDoc, context);
      const replay = replayRouterMessage(submissions?.receipts ?? [], options.request);
      if (replay) return replay;
    }
    const content = typeof input === "function" ? await input() : input;
    if (typeof content === "string" ? content.trim() === "" : content.length === 0) {
      throw new ProjectError("message_empty", "Message content must not be empty.");
    }
    await this.#deps.assertReady?.("router");
    if (typeof content !== "string" && content.some((part) => part.type === "image")) {
      const choice = this.#config().modelSlots?.router;
      const model = choice && this.#deps.models().getModel(choice.provider, choice.modelId);
      if (model && !model.input.includes("image")) {
        throw new ProjectError("images_unsupported", "This model cannot read images.");
      }
    }
    const genui = this.#config().genui !== false;
    return admitRouterMessage(
      this.#requireHarness(),
      this.#requireRoot(),
      content,
      { ...options, genui },
      context,
    );
  }

  readonly readable = (reply: string): string =>
    this.#config().genui === false ? reply : readableMarkdown(reply);

  readonly work = {
    create: (input: CreateTicketInput, context: Context = BACKGROUND_CONTEXT) =>
      createTicket(this.#requireHarness(), input, context),
    open: (id: TicketId, by: Actor = "router", context: Context = BACKGROUND_CONTEXT) =>
      openTicket(this.#requireHarness(), id, by, context),
    edit: (id: TicketId, input: TicketTextEditRequest, context: Context = BACKGROUND_CONTEXT) =>
      editTicket(this.#requireHarness(), id, input, context),
    close: (id: TicketId, by: Actor = "router", context: Context = BACKGROUND_CONTEXT) =>
      closeTicket(this.#requireHarness(), id, by, context),
    closeWorker: (
      workerId: WorkerId,
      by: Actor = "router",
      context: Context = BACKGROUND_CONTEXT,
      options?: { readonly stopTasks?: boolean },
    ) =>
      closeWorker(this.#requireHarness(), workerId, by, context, {
        ...options,
        cleanupTask: this.workerCleanupTask,
      }),
    send: (
      id: TicketId,
      target: WorkerTarget,
      content: string,
      taskId: number,
      context: Context = BACKGROUND_CONTEXT,
    ) => sendTicket(this.#requireHarness(), this.#launcher, id, target, content, taskId, context),
  };

  async workerConversation(id: TicketId, workerId: WorkerId): Promise<Conversation> {
    const context = BACKGROUND_CONTEXT;
    const harness = this.#requireHarness();
    const ticket = await readStoredTicket(harness, id, context);
    const worker = requireWorker(ticket, workerId);
    const conversation = await harness.conversation(workerConversationId(worker.id), context);
    if (!conversation)
      throw new ProjectError("ticket_not_found", `Worker ${workerId} is unavailable.`);
    const record = await harness.commit((tx) => tx.conversation(conversation.id), context);
    if (record?.owner?.taskId !== ticket.anchorTaskId)
      throw new ProjectError("ticket_not_found", `Worker ${workerId} is unavailable.`);
    return conversation;
  }

  async usageReport() {
    await this.#usageTracker?.flush();
    return projectUsage(this.#requireHarness(), this.#requireRoot().id, BACKGROUND_CONTEXT);
  }

  ticketUsage() {
    return ticketUsage(this.#requireHarness(), BACKGROUND_CONTEXT);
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
      if (generation === applied.generation && this.#configError === undefined) return;
      const next = this.#config();
      await this.#reconcileRoles(next);
      if (applied.config.limits.maxActiveWorkers !== next.limits.maxActiveWorkers)
        this.#scheduler?.request();
      this.#applied = { config: next, generation };
      this.#configError = undefined;
    } catch (error) {
      this.#configError = error;
      const newerPassPending = generation !== this.#desiredGeneration;
      if (!newerPassPending) throw error;
    }
  }

  #reconcileRoles(config: ProjectConfig) {
    return reconcileRoles(
      this.#requireHarness(),
      {
        config,
        models: this.#deps.models(),
        settingsCompaction: this.#deps.settings?.compaction,
        snapshot: this.#registry.snapshot(),
        toolPolicy: config.toolPolicy,
        mcp: this.#deps.mcp,
      },
      this.#livingContext,
      this.#root,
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
    this.#unsubscribeConfig?.();
    this.#unsubscribeMcp?.();
    this.#configPass?.close();
    this.#scheduler?.close();
    this.#mentions?.close();
    await Promise.all([this.#configPass?.idle(), this.#scheduler?.idle(), this.#mentions?.idle()]);
    const harness = this.#harness;
    if (harness) {
      await abortActiveBackgroundTasks(harness, "shutdown", BACKGROUND_CONTEXT).catch(
        () => undefined,
      );
    }
    await this.#usageTracker?.close().catch(() => undefined);
    this.#living.abort();
    await this.#events?.close();
    await this.#files?.idle();
    this.#routerIndexObservation?.detach();
    try {
      await harness?.close(BACKGROUND_CONTEXT);
    } finally {
      this.#routerIndex?.close();
      this.#operations?.detach();
      this.#unbindMcp?.();
      await Promise.all(
        [...this.#environments.values()].map((environment) =>
          environment.cleanup(BACKGROUND_CONTEXT).catch(() => undefined),
        ),
      );
    }
  }
}
