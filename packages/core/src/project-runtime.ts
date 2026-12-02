import { resolve } from "node:path";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import {
  type AgentChange,
  type CompactionSettings,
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
  deepEqualJson,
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
  defaultWorkerModel,
  type ProjectConfig,
  type ResolvedProjectConfig,
  resolveProjectConfig,
} from "./project-config.ts";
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
} from "./role-config.ts";
import { SerialPass } from "./serial-pass.ts";
import { ProjectStateFeed } from "./state-feed.ts";
import {
  acceptProjectTicket,
  cancelProjectTicket,
  type SendTicketInput,
  sendTicketMessage,
  startProjectTicket,
} from "./ticket-execution.ts";
import { TicketLauncher } from "./ticket-launcher.ts";
import { validateUserInput } from "./ticket-ops.ts";
import { type DailyUsageBucket, projectDailyUsage, projectUsage } from "./usage.ts";
import { deriveRouterActivity, readRouterSummary } from "./views.ts";

function routerModelChanged(previous: ResolvedProjectConfig, next: ResolvedProjectConfig): boolean {
  return (
    !deepEqualJson(previous.modelSlots?.router, next.modelSlots?.router) ||
    previous.limits.routerContextTokens !== next.limits.routerContextTokens ||
    previous.limits.routerMemoryViewRatio !== next.limits.routerMemoryViewRatio
  );
}

function workerCompactionChanged(
  previous: ResolvedProjectConfig,
  next: ResolvedProjectConfig,
): boolean {
  return (
    !deepEqualJson(defaultWorkerModel(previous), defaultWorkerModel(next)) ||
    previous.limits.workerContextTokens !== next.limits.workerContextTokens ||
    previous.limits.workerKeepRecentRatio !== next.limits.workerKeepRecentRatio
  );
}

export class ProjectRuntime {
  readonly tasks: TaskManager;
  readonly projectId: ProjectId;
  readonly #deps: OpenProjectDeps;
  readonly #living = new AbortController();
  readonly #livingContext: Context;
  readonly #registry: Registry;
  readonly #launcher: TicketLauncher;
  readonly #ownsTaskManager: boolean;
  readonly #codemode: { readonly handle: CodemodeHandle | undefined; readonly owned: boolean };
  readonly #environments = new Map<string, NodeExecutionEnv>();
  readonly #compactionUsage: CompactionUsageTracker;

  #resolvedFrom: ProjectConfig | undefined;
  #resolved: ResolvedProjectConfig | undefined;
  #rejectedConfig: unknown;
  #applied: ResolvedProjectConfig | undefined;
  #configError: unknown;
  #configPass: SerialPass | undefined;
  #unsubscribeConfig: (() => void) | undefined;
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
    this.#registry = createRegistry();
    this.#launcher = new TicketLauncher({
      models: deps.models,
      registry: this.#registry,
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
    this.#codemode = resolveCodemode(deps.codemode, () => this.#config().toolPolicy);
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
        projectId: this.projectId,
        registry: this.#registry,
        config: () => this.#config(),
        launcher: this.#launcher,
        contextDirs: this.#deps.contextDirs,
        extensions: this.#deps.extensions,
        taskManager: this.tasks,
        codemode: this.#codemode.handle,
        onCompact: this.#compactionUsage.record,
        getMemoryBinding: () => this.#memoryBinding,
        getHarness: () => this.#requireHarness(),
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
          models: this.#deps.models,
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
        cwd: config.workspaces[0],
        hasModelSlots: config.modelSlots !== undefined,
        routerModel: config.modelSlots?.router,
        compaction: this.#routerCompaction(config),
        toolPolicy: config.toolPolicy,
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
          const choice = this.#config().modelSlots?.dreamer;
          return choice === undefined ? undefined : createSummarizer(this.#deps.models(), choice);
        },
        harness,
        context: this.#livingContext,
        label: config.title,
        ...(this.#deps.onError === undefined
          ? {}
          : { onError: (error) => this.#deps.onError?.(error) }),
      });
      this.#dreamer = dreamer;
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
        sync: (context) => dreamer.sync(context),
      };

      const onError = this.#reportUnlessClosed();
      this.#stateFeed = new ProjectStateFeed(harness, this.projectId, {
        context: this.#livingContext,
        taskManager: this.tasks,
        ...(this.#deps.onError === undefined ? {} : { onError: this.#deps.onError }),
      });
      this.#pump = new ProjectPump(harness, {
        maxActiveWorkers: () => this.#config().limits.maxActiveWorkers,
        context: this.#livingContext,
        ...(this.#deps.onError === undefined ? {} : { onError: this.#deps.onError }),
      });

      this.#mcpSyncPass = new SerialPass(async () => {
        if (!this.#living.signal.aborted) await this.#reconfigureTools(this.#livingContext);
      }, onError);
      if (this.#deps.mcpHub !== undefined) {
        this.#unsubscribeMcp = this.#deps.mcpHub.subscribe(() => {
          this.#mcpSyncPass?.request();
        });
        this.#mcpSyncPass.request();
      }

      this.#applied = config;
      this.#configPass = new SerialPass(() => this.#applyConfigChanges(), onError);
      this.#unsubscribeConfig = this.#deps.config.subscribe(() => {
        this.#configPass?.request();
      });

      await this.#reconfigureTools(this.#livingContext);
      await reconfigureWorkerCompactions(harness, this.#launcher, this.#livingContext);
      await dreamer.sync(this.#livingContext);
      dreamer.wake();
      this.#pump.request();
      harness.resume();
      this.#configPass.request();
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

  async configApplied(context: Context): Promise<void> {
    context.abortSignal?.throwIfAborted();
    const pass = this.#configPass;
    if (pass === undefined) throw new Error("Project config is not open");
    pass.request();
    await pass.idle();
    context.abortSignal?.throwIfAborted();
    if (this.#configError !== undefined) throw this.#configError;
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
    return startProjectTicket(this.#requireHarness(), this.#launcher, ticketId, input, context);
  }

  sendTicketMessage(
    ticketId: string,
    input: SendTicketInput,
    context: Context,
  ): Promise<TicketView> {
    return sendTicketMessage(this.#requireHarness(), this.#launcher, ticketId, input, context);
  }

  acceptTicket(
    ticketId: string,
    input: CloseTicketRequest | undefined,
    context: Context,
  ): Promise<TicketView> {
    return acceptProjectTicket(this.#requireHarness(), ticketId, input, context);
  }

  cancelTicket(
    ticketId: string,
    input: CloseTicketRequest | undefined,
    context: Context,
  ): Promise<TicketView> {
    return cancelProjectTicket(this.#requireHarness(), ticketId, input, context);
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

  close(): Promise<void> {
    this.#closePromise ??= this.#dispose();
    return this.#closePromise;
  }

  #config(): ResolvedProjectConfig {
    const raw = this.#deps.config.current();
    if (this.#resolved === undefined || raw !== this.#resolvedFrom) {
      this.#resolvedFrom = raw;
      try {
        this.#resolved = resolveProjectConfig(raw);
        this.#rejectedConfig = undefined;
      } catch (error) {
        if (this.#resolved === undefined) throw error;
        this.#rejectedConfig = error;
      }
    }
    return this.#resolved;
  }

  async #applyConfigChanges(): Promise<void> {
    if (this.#living.signal.aborted) return;
    const previous = this.#applied;
    const next = this.#config();
    try {
      if (this.#rejectedConfig !== undefined) throw this.#rejectedConfig;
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
    previous: ResolvedProjectConfig,
    next: ResolvedProjectConfig,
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
    if (previous.limits.maxActiveWorkers !== next.limits.maxActiveWorkers) {
      this.#pump?.request();
    }
    if (routerChanged || !deepEqualJson(previous.modelSlots?.dreamer, next.modelSlots?.dreamer)) {
      this.#dreamer?.wake();
    }
  }

  #routerModelChange(config: ResolvedProjectConfig): AgentChange {
    const model = config.modelSlots?.router;
    const compaction = this.#routerCompaction(config);
    return {
      model: model === undefined ? null : { provider: model.provider, modelId: model.modelId },
      thinkingLevel: model?.thinkingLevel ?? null,
      ...(compaction === undefined ? {} : { compaction }),
    };
  }

  #routerCompaction(config: ResolvedProjectConfig): CompactionSettings | null | undefined {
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
      this.#registry.snapshot(),
      this.#config().toolPolicy,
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
