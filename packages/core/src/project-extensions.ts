import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Usage } from "@earendil-works/pi-ai";
import type { Extension, Harness, Registry } from "@earendil-works/pi-durable";
import {
  type CachedCompactionOptions,
  type CheckpointProvider,
  type ContextSnapshot,
  createBaseExtension,
  createCachedCompactionExtension,
  createCodemodeExtension,
  createCodingToolsExtension,
  createTasksExtension,
  type TaskManager,
} from "@eevee/agent";
import { CompactionUsageDoc } from "./docs.ts";
import { createRouterExtension, type RouterTicketDeps } from "./extensions/router.ts";
import { createWorkerExtension } from "./extensions/worker.ts";
import type { RouterHistoryAccess } from "./history/records.ts";
import type { OpenProjectDeps } from "./project.ts";
import type { ProjectConfig } from "./project-config.ts";
import { SerialPass } from "./serial-pass.ts";
import { accumulateUsage } from "./usage.ts";
import type { WorkerCleanupTask } from "./worker-cleanup.ts";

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
  readonly routerHistory?: RouterHistoryAccess;
  readonly config: () => ProjectConfig;
  readonly work: Pick<
    RouterTicketDeps,
    "create" | "open" | "edit" | "close" | "closeWorker" | "send"
  >;
  readonly contextDirs: OpenProjectDeps["contextDirs"];
  readonly extensions: OpenProjectDeps["extensions"];
  readonly taskManager: TaskManager;
  readonly snapshot: ContextSnapshot;
  readonly checkpoint: CheckpointProvider;
  readonly onCompactionUsage: CompactionUsageTracker["record"];
  readonly workerCleanupTask?: WorkerCleanupTask;
};

export function installProjectExtensions(options: ProjectExtensionsOptions): void {
  const { config } = options;
  const extensions: Extension[] = [
    createBaseExtension({
      ...options.contextDirs,
      workspaces: () => config().workspaces,
      skillPolicy: () => config().skillPolicy,
    }),
    createCodingToolsExtension({ powerShell: true, searchTools: true }),
    createCodemodeExtension(),
    createTasksExtension({
      manager: options.taskManager,
      backgroundAfterMs: () => config().limits.backgroundAfterMs,
      env: () => config().env,
    }),
    createCachedCompactionExtension({
      onUsage: options.onCompactionUsage,
      checkpoint: options.checkpoint,
      snapshot: options.snapshot,
    }),
    createRouterExtension(
      {
        config,
        ...options.work,
      },
      options.routerHistory,
    ),
    createWorkerExtension({
      config,
      ...(options.workerCleanupTask ? { workerCleanupTask: options.workerCleanupTask } : {}),
    }),
    ...(options.extensions ?? []),
  ];
  for (const extension of extensions) options.registry.install(extension);
}
