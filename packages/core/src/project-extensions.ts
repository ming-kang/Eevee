import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Usage } from "@earendil-works/pi-ai";
import type { Extension, Harness, Registry } from "@earendil-works/pi-durable";
import {
  type CachedCompactionOptions,
  type ContextSnapshot,
  createBaseExtension,
  createCachedCompactionExtension,
  createCodemodeExtension,
  createCodingToolsExtension,
  createShellPathsExtension,
  createTasksExtension,
  type TaskManager,
} from "@eevee/agent";
import type { CreateTicketRequest, Ticket, TicketId, UpdateTicketRequest } from "@eevee/protocol";
import { createCompactionCheckpoints } from "./compaction-checkpoint.ts";
import { CompactionUsageDoc } from "./docs.ts";
import { createRouterExtension, type RouterTicketDeps } from "./extensions/router.ts";
import { createWorkerExtension } from "./extensions/worker.ts";
import { createMemoryExtension } from "./memory/extension.ts";
import type { RouterMemory } from "./memory/runtime.ts";
import type { OpenProjectDeps } from "./project.ts";
import type { ProjectConfig } from "./project-config.ts";
import { SerialPass } from "./serial-pass.ts";
import { accumulateUsage } from "./usage.ts";

export type CompactionUsageTracker = {
  record: NonNullable<CachedCompactionOptions["onUsage"]>;
  readonly active: boolean;
  idle(): Promise<void>;
  flushAndClose(): Promise<void>;
};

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
    record: (model, usage) => {
      pending.push({ modelKey: `${model.provider}/${model.modelId}`, usage });
      pass.request();
    },
    get active() {
      return pass.active || pending.length > 0;
    },
    idle: () => pass.idle(),
    flushAndClose: async () => {
      if (pending.length > 0) pass.request();
      await pass.idle();
      pass.close();
    },
  };
}

type ProjectExtensionsOptions = {
  readonly registry: Registry;
  readonly memory?: () => RouterMemory | undefined;
  readonly onError?: (error: unknown) => void;
  readonly config: () => ProjectConfig;
  readonly createTicket: (input: CreateTicketRequest, context: Context) => Promise<Ticket>;
  readonly updateTicket: (
    id: TicketId,
    input: UpdateTicketRequest,
    context: Context,
  ) => Promise<Ticket>;
  readonly sendTicket: RouterTicketDeps["send"];
  readonly contextDirs: OpenProjectDeps["contextDirs"];
  readonly extensions: OpenProjectDeps["extensions"];
  readonly taskManager: TaskManager;
  readonly snapshot: ContextSnapshot;
  readonly onCompactionUsage: CompactionUsageTracker["record"];
};

export function installProjectExtensions(options: ProjectExtensionsOptions): void {
  const { config } = options;
  const { checkpoint, restoreWorker } = createCompactionCheckpoints(options.snapshot);
  const extensions: Extension[] = [
    createBaseExtension({
      ...options.contextDirs,
      workspaces: () => config().workspaces,
      skillPolicy: () => config().skillPolicy,
    }),
    createCodingToolsExtension({ powerShell: true, searchTools: true }),
    createCodemodeExtension(),
    createShellPathsExtension(),
    createTasksExtension({
      manager: options.taskManager,
      backgroundAfterMs: () => config().limits.backgroundAfterMs,
      env: () => config().env,
    }),
    ...(options.memory
      ? [
          createMemoryExtension(
            options.memory,
            () => config().limits.routerContextTokens,
            options.onError,
          ),
        ]
      : []),
    createCachedCompactionExtension({
      onUsage: options.onCompactionUsage,
      checkpoint,
      snapshot: options.snapshot,
    }),
    createRouterExtension({
      config,
      create: options.createTicket,
      update: options.updateTicket,
      send: options.sendTicket,
    }),
    createWorkerExtension({ config, restoreCheckpoint: restoreWorker }),
    ...(options.extensions ?? []),
  ];
  for (const extension of extensions) options.registry.install(extension);
}
