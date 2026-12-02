import { basename, resolve } from "node:path";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
  type Conversation,
  ConversationBusy,
  type ConversationId,
  createRegistry,
  Harness,
  type HarnessSettings,
  LiveDoc,
  type Registry,
  type Storage,
  type UsageState,
  type UserInput,
} from "@earendil-works/pi-durable";
import type { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
  type CodemodeHandle,
  createManagedExecutionEnv,
  type McpHub,
  type ModelChoice,
  TaskManager,
} from "@eevee/agent";
import {
  createSummarizer,
  Dreamer,
  ENTRY_PAGE,
  type MemoryBinding,
  MemoryStore,
} from "@eevee/memory";
import {
  type CloseTicketRequest,
  DEFAULT_ROUTER_CONTEXT_TOKENS,
  DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
  DEFAULT_WORKER_CONTEXT_TOKENS,
  DEFAULT_WORKER_KEEP_RECENT_RATIO,
  type ProjectId,
  type ProjectState,
  type RouterSummary,
  type StartTicketRequest,
  type TicketView,
} from "@eevee/protocol";
import { resolveTicketDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { OpenProjectDeps, ProjectMemoryHandle } from "./project.ts";
import {
  type CompactionUsageTracker,
  createCompactionUsageTracker,
  installProjectExtensions,
  resolveCodemode,
} from "./project-extensions.ts";
import { ProjectPump } from "./pump.ts";
import {
  openRootConversation,
  reconfigureRoles,
  reconfigureWorkerCompactions,
  resolveRouterCompactionSettings,
  resolveRouterMemoryBudget,
  resolveWorkerCompactionSettings,
} from "./role-config.ts";
import type { ModelSlots, ToolPolicy } from "./roles.ts";
import { SerialPass } from "./serial-pass.ts";
import { ProjectStateFeed } from "./state-feed.ts";
import {
  acceptProjectTicket,
  cancelProjectTicket,
  type SendTicketInput,
  sendTicketMessage,
  startProjectTicket,
} from "./ticket-execution.ts";
import { validateUserInput } from "./ticket-ops.ts";
import { type DailyUsageBucket, projectDailyUsage, projectUsage } from "./usage.ts";
import { deriveRouterActivity, readRouterSummary } from "./views.ts";

export { DEFAULT_ROUTER_CONTEXT_TOKENS, DEFAULT_WORKER_CONTEXT_TOKENS };

export class ProjectRuntime {
  readonly tasks: TaskManager;
  readonly projectId: ProjectId;
  readonly #deps: OpenProjectDeps;
  readonly #living = new AbortController();
  readonly #livingContext: Context;
  readonly #projectRoot: string;
  readonly #title: string;
  readonly #registry: Registry;
  readonly #ownsTaskManager: boolean;
  readonly #codemode: { readonly handle: CodemodeHandle | undefined; readonly owned: boolean };
  readonly #environments = new Map<string, NodeExecutionEnv>();
  readonly #compactionUsage: CompactionUsageTracker;

  #workspaces: readonly string[];
  #harness: Harness | undefined;
  #root: Conversation | undefined;
  #memoryBinding: MemoryBinding | undefined;
  #unbindMcp: (() => void) | undefined;
  #unsubscribeMcp: (() => void) | undefined;
  #stateFeed: ProjectStateFeed | undefined;
  #pump: ProjectPump | undefined;
  #dreamer: Dreamer | undefined;
  #mcpSyncPass: SerialPass | undefined;
  #closePromise: Promise<void> | undefined;

  constructor(deps: OpenProjectDeps) {
    this.#deps = deps;
    this.projectId = deps.projectId ?? ("project" as ProjectId);
    this.#livingContext = withAbortSignal(this.#living.signal, BACKGROUND_CONTEXT);
    this.#projectRoot = resolve(deps.cwd);
    const initialWorkspaces =
      deps.workspaces !== undefined && deps.workspaces.length > 0
        ? deps.workspaces
        : [this.#projectRoot];
    this.#workspaces = initialWorkspaces.map((dir) => resolve(this.#projectRoot, dir));
    this.#title = deps.title ?? (basename(this.#projectRoot) || this.#projectRoot);
    this.#registry = createRegistry();
    this.#ownsTaskManager = deps.taskManager === undefined;
    this.tasks =
      deps.taskManager ??
      new TaskManager(deps.taskLogPath === undefined ? {} : { logPath: deps.taskLogPath });
    this.#codemode = resolveCodemode(deps.codemode, () => this.#getToolPolicy());
    this.#compactionUsage = createCompactionUsageTracker(
      () => this.#requireHarness(),
      this.#living.signal,
      deps.onPumpError,
    );
  }

  async start(storage: Storage): Promise<{
    readonly harness: Harness;
    readonly root: Conversation;
    readonly memory: ProjectMemoryHandle;
  }> {
    try {
      installProjectExtensions({
        projectId: this.projectId,
        registry: this.#registry,
        deps: this.#deps,
        title: this.#title,
        taskManager: this.tasks,
        codemode: this.#codemode.handle,
        onCompact: this.#compactionUsage.record,
        getWorkspaces: () => this.#workspaces,
        getPrimaryWorkspace: () => this.#primaryWorkspace(),
        getModelSlots: () => this.#getModelSlots(),
        getWorkerCompaction: (model) => this.#resolveWorkerCompaction(model),
        getToolPolicy: () => this.#getToolPolicy(),
        getMemoryBinding: () => this.#memoryBinding,
        getHarness: () => this.#requireHarness(),
        requestPump: () => this.requestPump(),
      });
      this.#unbindMcp = this.#deps.mcpHub?.bindRegistry(this.#registry);

      const settings: HarnessSettings = {
        ...(this.#deps.settings ?? {}),
        steeringMode: this.#deps.settings?.steeringMode ?? "all",
        followUpMode: this.#deps.settings?.followUpMode ?? "all",
      };
      const harness = await Harness.open(
        storage,
        {
          models: () => this.#getModels(),
          registry: this.#registry,
          settings,
          ...(this.#deps.onReport === undefined ? {} : { onReport: this.#deps.onReport }),
          env: (target) => this.#envForTarget(target.cwd),
        },
        BACKGROUND_CONTEXT,
      );
      this.#harness = harness;

      const root = await openRootConversation({
        harness,
        registry: this.#registry,
        projectRoot: this.#projectRoot,
        models: this.#getModels(),
        hasModelSlots: this.#deps.modelSlots !== undefined,
        routerModel: this.#getModelSlots().router,
        routerContextTokens: this.#getRouterContextTokens(),
        routerMemoryViewRatio: this.#getRouterMemoryViewRatio(),
        toolPolicy: this.#getToolPolicy(),
        ...(this.#deps.memoryBudget === undefined ? {} : { memoryBudget: this.#deps.memoryBudget }),
        ...(this.#deps.settings?.compaction === undefined
          ? {}
          : { settingsCompaction: this.#deps.settings.compaction }),
        context: BACKGROUND_CONTEXT,
      });
      this.#root = root;

      const memoryStore = await MemoryStore.open(harness, root.id, this.#livingContext);
      const dreamer = new Dreamer({
        store: memoryStore,
        pager: (minEntryId, cursor, context) =>
          root.entries(
            { ...(minEntryId === undefined ? {} : { minEntryId }), order: "ascending" },
            ENTRY_PAGE,
            cursor,
            context,
          ),
        summarizer: () => {
          if (this.#deps.memorySummarizer !== undefined) return this.#deps.memorySummarizer();
          const choice = this.#getModelSlots().dreamer;
          return choice === undefined ? undefined : createSummarizer(this.#getModels(), choice);
        },
        harness,
        context: this.#livingContext,
        label: this.#title,
        ...(this.#deps.onPumpError === undefined
          ? {}
          : { onError: (error) => this.#deps.onPumpError?.(error) }),
      });
      this.#dreamer = dreamer;
      this.#memoryBinding = {
        store: memoryStore,
        budget: () =>
          resolveRouterMemoryBudget({
            models: this.#getModels(),
            model: this.#getModelSlots().router,
            routerContextTokens: this.#getRouterContextTokens(),
            routerMemoryViewRatio: this.#getRouterMemoryViewRatio(),
            ...(this.#deps.memoryBudget === undefined
              ? {}
              : { memoryBudget: this.#deps.memoryBudget }),
          }),
        sync: (context) => dreamer.sync(context),
      };

      this.#stateFeed = new ProjectStateFeed(harness, this.projectId, {
        context: this.#livingContext,
        taskManager: this.tasks,
        ...(this.#deps.onPumpError === undefined ? {} : { onError: this.#deps.onPumpError }),
      });
      this.#pump = new ProjectPump(harness, {
        ...(this.#deps.maxActiveWorkers === undefined
          ? {}
          : { maxActiveWorkers: this.#deps.maxActiveWorkers }),
        context: this.#livingContext,
        ...(this.#deps.onPumpError === undefined ? {} : { onError: this.#deps.onPumpError }),
      });

      this.#mcpSyncPass = new SerialPass(
        async () => {
          if (!this.#living.signal.aborted) await this.reconfigureTools(this.#livingContext);
        },
        this.#deps.onPumpError === undefined
          ? {}
          : {
              onError: (error) => {
                if (!this.#living.signal.aborted) this.#deps.onPumpError?.(error);
              },
            },
      );
      if (this.#deps.mcpHub !== undefined) {
        this.#unsubscribeMcp = this.#deps.mcpHub.subscribe(() => {
          this.#mcpSyncPass?.request();
        });
        this.#mcpSyncPass.request();
      }

      await this.reconfigureTools(this.#livingContext);
      await this.#reconfigureOpenWorkerCompactions(this.#livingContext);
      await dreamer.sync(this.#livingContext);
      dreamer.wake();
      this.#pump.request();
      harness.resume();
      return { harness, root, memory: { store: memoryStore, dreamer } };
    } catch (error) {
      await this.close().catch(() => undefined);
      throw error;
    }
  }

  state(context: Context): Promise<ProjectState> {
    if (this.#stateFeed === undefined) throw new Error("Project state feed is not open");
    return this.#stateFeed.read(context);
  }

  subscribeState(listener: (state: ProjectState) => void): () => void {
    if (this.#stateFeed === undefined) throw new Error("Project state feed is not open");
    return this.#stateFeed.subscribe(listener);
  }

  requestPump(): void {
    this.#pump?.request();
  }

  async sendRouterMessage(content: UserInput, context: Context): Promise<RouterSummary> {
    validateUserInput(content);
    await this.#deps.assertReady?.("router");
    await this.#requireRoot().submit({ type: "input", content, whenBusy: "steer" }, context);
    return readRouterSummary(this.#requireHarness(), context);
  }

  async pauseRouter(context: Context): Promise<RouterSummary> {
    await this.#requireRoot().abort(context);
    return readRouterSummary(this.#requireHarness(), context);
  }

  async retryRouter(context: Context): Promise<RouterSummary> {
    const harness = this.#requireHarness();
    const root = this.#requireRoot();
    await harness.commit(async (tx) => {
      const live = await tx.doc(LiveDoc, root.id);
      const activity = deriveRouterActivity(live);
      if (activity !== "failed") {
        throw new ProjectError(
          "invalid_action",
          `Router cannot be retried (activity: ${activity}).`,
        );
      }
      try {
        await root.admit(tx, { type: "continue" });
      } catch (error) {
        if (error instanceof ConversationBusy) {
          throw new ProjectError("invalid_action", "Router is currently running.");
        }
        throw error;
      }
    }, context);
    return readRouterSummary(harness, context);
  }

  startTicket(
    ticketId: string,
    input: StartTicketRequest | undefined,
    context: Context,
  ): Promise<TicketView> {
    const slots = this.#getModelSlots();
    const defaultModel = slots.worker ?? slots.router;
    return startProjectTicket(
      this.#requireHarness(),
      {
        cwd: this.#primaryWorkspace(),
        models: this.#getModels(),
        registry: this.#registry.snapshot(),
        ...(defaultModel === undefined ? {} : { defaultModel }),
        workerCompaction: (model) => this.#resolveWorkerCompaction(model),
        toolPolicy: this.#getToolPolicy(),
        ...(this.#deps.modelProfileList === undefined
          ? {}
          : { modelProfileList: this.#deps.modelProfileList }),
        ...(this.#deps.resolveModelProfile === undefined
          ? {}
          : { resolveModelProfile: this.#deps.resolveModelProfile }),
        ...(this.#deps.assertReady === undefined ? {} : { assertReady: this.#deps.assertReady }),
        requestPump: () => this.requestPump(),
      },
      ticketId,
      input,
      context,
    );
  }

  sendTicketMessage(
    ticketId: string,
    input: SendTicketInput,
    context: Context,
  ): Promise<TicketView> {
    return sendTicketMessage(
      this.#requireHarness(),
      {
        models: this.#getModels(),
        workerCompaction: (model) => this.#resolveWorkerCompaction(model),
        ...(this.#deps.modelProfileList === undefined
          ? {}
          : { modelProfileList: this.#deps.modelProfileList }),
        ...(this.#deps.resolveModelProfile === undefined
          ? {}
          : { resolveModelProfile: this.#deps.resolveModelProfile }),
      },
      ticketId,
      input,
      context,
    );
  }

  acceptTicket(
    ticketId: string,
    input: CloseTicketRequest | undefined,
    context: Context,
  ): Promise<TicketView> {
    return acceptProjectTicket(
      this.#requireHarness(),
      ticketId,
      input,
      { requestPump: () => this.requestPump() },
      context,
    );
  }

  cancelTicket(
    ticketId: string,
    input: CloseTicketRequest | undefined,
    context: Context,
  ): Promise<TicketView> {
    return cancelProjectTicket(
      this.#requireHarness(),
      ticketId,
      input,
      { requestPump: () => this.requestPump() },
      context,
    );
  }

  async resolveTicketConversation(ticketId: string, context: Context): Promise<Conversation> {
    const harness = this.#requireHarness();
    const ticket = await resolveTicketDoc(harness, ticketId, context);
    if (ticket.execution === undefined) {
      throw new ProjectError(
        "invalid_action",
        `Ticket ${ticket.id} is a draft and has no execution conversation yet.`,
      );
    }
    const conversation = await harness.conversation(
      ticket.execution.conversationId as ConversationId,
      context,
    );
    if (conversation === undefined) {
      throw new ProjectError(
        "ticket_not_found",
        `Ticket ${ticket.id} execution conversation is unavailable.`,
      );
    }
    return conversation;
  }

  async compactTicket(
    ticketId: string,
    instructions: string | undefined,
    context: Context,
  ): Promise<void> {
    const harness = this.#requireHarness();
    const ticket = await resolveTicketDoc(harness, ticketId, context);
    if (ticket.status !== "open" || ticket.execution === undefined) {
      throw new ProjectError(
        "invalid_action",
        `Ticket ${ticket.id} cannot be compacted (status: ${ticket.status}).`,
      );
    }
    const conversation = await harness.conversation(
      ticket.execution.conversationId as ConversationId,
      context,
    );
    if (conversation === undefined) {
      throw new ProjectError(
        "ticket_not_found",
        `Ticket ${ticket.id} execution conversation is unavailable.`,
      );
    }
    await conversation.compact(instructions, context);
  }

  async usage(context: Context): Promise<UsageState> {
    await this.#compactionUsage.idle();
    return projectUsage(this.#requireHarness(), this.#requireRoot().id, context);
  }

  async dailyUsage(context: Context): Promise<DailyUsageBucket[]> {
    return projectDailyUsage(this.#requireHarness(), this.#requireRoot().id, context);
  }

  async syncMcpExtensions(context: Context): Promise<void> {
    context.abortSignal?.throwIfAborted();
    this.#mcpSyncPass?.request();
    await this.#mcpSyncPass?.idle();
    context.abortSignal?.throwIfAborted();
  }

  async rebindMcpHub(nextHub: McpHub | undefined, context: Context): Promise<void> {
    context.abortSignal?.throwIfAborted();
    this.#unsubscribeMcp?.();
    this.#unsubscribeMcp = undefined;
    await this.#mcpSyncPass?.idle();
    context.abortSignal?.throwIfAborted();
    this.#unbindMcp?.();
    this.#unbindMcp = undefined;
    if (nextHub !== undefined) {
      this.#unbindMcp = nextHub.bindRegistry(this.#registry);
      this.#unsubscribeMcp = nextHub.subscribe(() => {
        this.#mcpSyncPass?.request();
      });
    }
    this.#mcpSyncPass?.request();
    await this.#mcpSyncPass?.idle();
    context.abortSignal?.throwIfAborted();
  }

  reconfigureTools(context: Context): Promise<void> {
    return reconfigureRoles(
      this.#requireHarness(),
      this.#requireRoot(),
      this.#registry.snapshot(),
      this.#getToolPolicy(),
      context,
    );
  }

  async reconfigureRouterModel(model: ModelChoice | undefined, context: Context): Promise<void> {
    const compaction = resolveRouterCompactionSettings({
      models: this.#getModels(),
      model,
      routerContextTokens: this.#getRouterContextTokens(),
      routerMemoryViewRatio: this.#getRouterMemoryViewRatio(),
      ...(this.#deps.memoryBudget === undefined ? {} : { memoryBudget: this.#deps.memoryBudget }),
      ...(this.#deps.settings?.compaction === undefined
        ? {}
        : { settingsCompaction: this.#deps.settings.compaction }),
    });
    await Promise.all([
      this.#requireRoot().configure(
        {
          model: model === undefined ? null : { provider: model.provider, modelId: model.modelId },
          thinkingLevel: model?.thinkingLevel ?? null,
          ...(compaction === undefined ? {} : { compaction }),
        },
        context,
      ),
      this.#reconfigureOpenWorkerCompactions(context),
    ]);
    this.#dreamer?.wake();
  }

  async reconfigureWorkspaces(workspaces: readonly string[], context: Context): Promise<void> {
    if (workspaces.length === 0) {
      throw new RangeError("reconfigureWorkspaces requires at least one workspace");
    }
    const previousPrimary = this.#primaryWorkspace();
    const next = workspaces.map((dir) => resolve(previousPrimary, dir));
    this.#workspaces = next;
    const nextPrimary = next[0] ?? this.#projectRoot;
    if (nextPrimary !== previousPrimary) {
      await this.#requireRoot().configure({ cwd: nextPrimary }, context);
    }
  }

  close(): Promise<void> {
    this.#closePromise ??= this.#dispose();
    return this.#closePromise;
  }

  #getModels(): Models {
    return typeof this.#deps.models === "function" ? this.#deps.models() : this.#deps.models;
  }

  #getModelSlots(): ModelSlots {
    const option = this.#deps.modelSlots;
    return typeof option === "function" ? option() : (option ?? {});
  }

  #getRouterContextTokens(): number {
    const option = this.#deps.routerContextTokens;
    return typeof option === "function" ? option() : (option ?? DEFAULT_ROUTER_CONTEXT_TOKENS);
  }

  #getRouterMemoryViewRatio(): number {
    const option = this.#deps.routerMemoryViewRatio;
    return typeof option === "function" ? option() : (option ?? DEFAULT_ROUTER_MEMORY_VIEW_RATIO);
  }

  #getWorkerContextTokens(): number {
    const option = this.#deps.workerContextTokens;
    return typeof option === "function" ? option() : (option ?? DEFAULT_WORKER_CONTEXT_TOKENS);
  }

  #getWorkerKeepRecentRatio(): number {
    const option = this.#deps.workerKeepRecentRatio;
    return typeof option === "function" ? option() : (option ?? DEFAULT_WORKER_KEEP_RECENT_RATIO);
  }

  #resolveWorkerCompaction(model: ModelChoice | undefined) {
    return resolveWorkerCompactionSettings({
      models: this.#getModels(),
      model,
      workerContextTokens: this.#getWorkerContextTokens(),
      workerKeepRecentRatio: this.#getWorkerKeepRecentRatio(),
      ...(this.#deps.settings?.compaction === undefined
        ? {}
        : { settingsCompaction: this.#deps.settings.compaction }),
    });
  }

  #reconfigureOpenWorkerCompactions(context: Context): Promise<void> {
    const slots = this.#getModelSlots();
    return reconfigureWorkerCompactions({
      harness: this.#requireHarness(),
      models: this.#getModels(),
      defaultWorkerModel: slots.worker ?? slots.router,
      workerContextTokens: this.#getWorkerContextTokens(),
      workerKeepRecentRatio: this.#getWorkerKeepRecentRatio(),
      ...(this.#deps.settings?.compaction === undefined
        ? {}
        : { settingsCompaction: this.#deps.settings.compaction }),
      context,
    });
  }

  #getToolPolicy(): ToolPolicy | undefined {
    return typeof this.#deps.toolPolicy === "function"
      ? this.#deps.toolPolicy()
      : this.#deps.toolPolicy;
  }

  #primaryWorkspace(): string {
    return this.#workspaces[0] ?? this.#projectRoot;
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
    const primary = this.#primaryWorkspace();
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
    this.#unsubscribeMcp?.();
    this.#mcpSyncPass?.close();
    await this.#mcpSyncPass?.idle();
    await this.#stateFeed?.close();
    this.#pump?.close();
    await this.#pump?.idle();
    await this.#dreamer?.close();
    await this.#compactionUsage.flushAndClose();
    try {
      await this.#harness?.close(BACKGROUND_CONTEXT);
    } finally {
      this.#unbindMcp?.();
      if (this.#ownsTaskManager) await this.tasks.close().catch(() => undefined);
      if (this.#codemode.owned) await this.#codemode.handle?.close().catch(() => undefined);
      await Promise.all(
        [...this.#environments.values()].map((environment) =>
          environment.cleanup(BACKGROUND_CONTEXT).catch(() => undefined),
        ),
      );
    }
  }
}
