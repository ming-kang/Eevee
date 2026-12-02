import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Usage } from "@earendil-works/pi-ai";
import {
  type Extension,
  type Harness,
  type Registry,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import {
  type CachedCompactionEvent,
  type CodemodeHandle,
  type CodemodeHandleOptions,
  createBaseExtension,
  createCachedCompactionExtension,
  createCodemodeHandle,
  createCodingToolsExtension,
  createReadonlyToolsExtension,
  createShellPathsExtension,
  createTasksExtension,
  createToolSearchExtension,
  type TaskManager,
} from "@eevee/agent";
import { accumulateUsage, createMemoryExtension, type MemoryBinding } from "@eevee/memory";
import type { ProjectId } from "@eevee/protocol";
import { CompactionUsageDoc } from "./docs.ts";
import { createRouterExtension } from "./extensions/router.ts";
import { createWorkerExtension } from "./extensions/worker.ts";
import type { OpenProjectDeps } from "./project.ts";
import type { ResolvedProjectConfig } from "./project-config.ts";
import type { ToolPolicy } from "./roles.ts";
import { SerialPass } from "./serial-pass.ts";
import type { TicketLauncher } from "./ticket-launcher.ts";

export type CompactionUsageTracker = {
  record(event: CachedCompactionEvent): void;
  idle(): Promise<void>;
  flushAndClose(): Promise<void>;
};

function isCodemodeHandle(value: CodemodeHandleOptions | CodemodeHandle): value is CodemodeHandle {
  return "extension" in value && "sandbox" in value && "close" in value;
}

export function resolveCodemode(
  option: OpenProjectDeps["codemode"],
  getToolPolicy: () => ToolPolicy | undefined,
): { readonly handle: CodemodeHandle | undefined; readonly owned: boolean } {
  if (option === false) return { handle: undefined, owned: false };
  if (option !== undefined && isCodemodeHandle(option)) return { handle: option, owned: false };
  const configuredBudget = option?.inlineBudget;
  return {
    handle: createCodemodeHandle({
      ...option,
      inlineBudget: () =>
        getToolPolicy()?.codemode?.inlineBudget ??
        (typeof configuredBudget === "function" ? configuredBudget() : configuredBudget),
    }),
    owned: true,
  };
}

export function createCompactionUsageTracker(
  getHarness: () => Harness,
  signal: AbortSignal,
  onError: OpenProjectDeps["onError"],
): CompactionUsageTracker {
  const pending: { modelKey: string; usage: Usage }[] = [];
  const pass = new SerialPass(
    async () => {
      while (pending.length > 0) {
        const batch = pending.splice(0, pending.length);
        await getHarness().commit(async (tx) => {
          const doc = await tx.doc(CompactionUsageDoc);
          for (const item of batch) {
            accumulateUsage(doc.models, item.modelKey, item.usage);
          }
        }, BACKGROUND_CONTEXT);
      }
    },
    onError === undefined
      ? {}
      : {
          onError: (error) => {
            if (!signal.aborted) onError(error);
          },
        },
  );
  return {
    record: (event) => {
      pending.push({
        modelKey: `${event.model.provider}/${event.model.modelId}`,
        usage: event.usage,
      });
      pass.request();
    },
    idle: () => pass.idle(),
    flushAndClose: async () => {
      if (pending.length > 0) pass.request();
      await pass.idle();
      pass.close();
    },
  };
}

export type ProjectExtensionsOptions = {
  readonly projectId: ProjectId;
  readonly registry: Registry;
  readonly config: () => ResolvedProjectConfig;
  readonly launcher: TicketLauncher;
  readonly contextDirs: OpenProjectDeps["contextDirs"];
  readonly extensions: OpenProjectDeps["extensions"];
  readonly taskManager: TaskManager;
  readonly codemode: CodemodeHandle | undefined;
  readonly onCompact: (event: CachedCompactionEvent) => void;
  readonly getMemoryBinding: () => MemoryBinding | undefined;
  readonly getHarness: () => Harness;
};

export function installProjectExtensions(options: ProjectExtensionsOptions): void {
  const { config } = options;
  const extensions: Extension[] = [
    createBaseExtension({
      ...options.contextDirs,
      workspaces: () => config().workspaces,
      skillPolicy: () => config().skillPolicy,
    }),
    createReadonlyToolsExtension(),
    createCodingToolsExtension({ powerShell: true, searchTools: true }),
    createShellPathsExtension(),
    createTasksExtension({
      manager: options.taskManager,
      backgroundAfterMs: () => config().limits.backgroundAfterMs,
      env: () => config().env,
    }),
    createToolSearchExtension(),
    createCachedCompactionExtension({ onCompact: options.onCompact }),
    ...(options.codemode === undefined ? [] : [options.codemode.extension]),
    createMemoryExtension({
      resolve: (conversationId) =>
        conversationId === ROOT_CONVERSATION_ID ? options.getMemoryBinding() : undefined,
    }),
    createRouterExtension({
      projectId: options.projectId,
      config,
      launcher: options.launcher,
      tasks: options.taskManager,
      readEntries: async (conversationId, limit, context) => {
        const conversation = await options.getHarness().conversation(conversationId, context);
        if (conversation === undefined) return [];
        const page = await conversation.entries({ order: "descending" }, limit, undefined, context);
        return [...page.items].reverse();
      },
    }),
    createWorkerExtension({ config }),
    ...(options.extensions ?? []),
  ];
  for (const extension of extensions) options.registry.install(extension);
}
