import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type ConversationRetryPolicy,
  type Extension,
  type Harness,
  type Registry,
  recordUsage,
} from "@earendil-works/pi-durable";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import {
  type CachedCompactionOptions,
  type CheckpointProvider,
  type ContextSnapshot,
  createBaseExtension,
  createCachedCompactionExtension,
  createCodemodeExtension,
  createCodingToolsExtension,
  createTasksExtension,
  type TasksExtensionOptions,
} from "@eevee/agent";
import type { BackgroundTaskId } from "@eevee/protocol";
import { CompactionTotalsDoc } from "./docs.ts";
import { createRouterExtension, type RouterTicketDeps } from "./extensions/router.ts";
import { createWorkerExtension } from "./extensions/worker.ts";
import type { RouterHistoryAccess } from "./history/records.ts";
import type { OpenProjectDeps } from "./project.ts";
import type { ProjectConfig } from "./project-config.ts";
import { deliverTaskCompletionInTx } from "./task-events.ts";
import type { WorkerCleanupTask } from "./worker-cleanup.ts";

export function createLazyImageProcessor(): ImageProcessor {
  let pending: Promise<ImageProcessor> | undefined;
  return {
    prepare: async (bytes, mimeType, limits) => {
      pending ??= createNodePiImages();
      const processor = await pending;
      return processor.prepare(bytes, mimeType, limits);
    },
  };
}

export function createCompactionUsageRecorder(
  getHarness: () => Harness,
  signal: AbortSignal,
  onError?: (error: unknown) => void,
): NonNullable<CachedCompactionOptions["onUsage"]> {
  return async (conversationId, model, usage) => {
    try {
      await getHarness().commit(async (tx) => {
        await recordUsage(
          tx,
          conversationId,
          "models",
          `${model.provider}/${model.modelId}`,
          usage,
        );
        const totals = await tx.doc(CompactionTotalsDoc);
        totals.totalTokens += usage.totalTokens;
        totals.cost += usage.cost.total;
      }, BACKGROUND_CONTEXT);
    } catch (error) {
      if (!signal.aborted) onError?.(error);
    }
  };
}

type ProjectExtensionsOptions = {
  readonly registry: Registry;
  readonly routerHistory?: RouterHistoryAccess;
  readonly onRouterRequest?: RouterTicketDeps["onRequest"];
  readonly config: () => ProjectConfig;
  readonly work: Pick<
    RouterTicketDeps,
    "create" | "open" | "edit" | "close" | "closeWorker" | "send"
  >;
  readonly contextDirs: OpenProjectDeps["contextDirs"];
  readonly extensions: OpenProjectDeps["extensions"];
  readonly taskLogPath?: (conversationId: ConversationId, taskId: BackgroundTaskId) => string;
  readonly tasks?: TasksExtensionOptions;
  readonly snapshot: ContextSnapshot;
  readonly checkpoint: CheckpointProvider;
  readonly onManualCompactionFailure?: CachedCompactionOptions["onManualFailure"];
  readonly getHarness: () => Harness;
  readonly signal: AbortSignal;
  readonly onError?: (error: unknown) => void;
  readonly retry?: () => ConversationRetryPolicy;
  readonly imageProcessor?: ImageProcessor;
  readonly workerCleanupTask?: WorkerCleanupTask;
};

export function installProjectExtensions(options: ProjectExtensionsOptions): void {
  const { config } = options;
  const processor = options.imageProcessor ?? createLazyImageProcessor();
  const onUsage = createCompactionUsageRecorder(
    options.getHarness,
    options.signal,
    options.onError,
  );
  const extensions: Extension[] = [
    createBaseExtension({
      ...options.contextDirs,
      workspaces: () => config().workspaces,
      skillPolicy: () => config().skillPolicy,
    }),
    createCodingToolsExtension({ powerShell: true, searchTools: true, images: processor }),
    createCodemodeExtension(),
    createTasksExtension({
      backgroundAfterMs: () => config().limits.backgroundAfterMs,
      env: () => config().env,
      powerShell: true,
      ...(options.taskLogPath === undefined ? {} : { logPath: options.taskLogPath }),
      ...(options.tasks ?? {}),
      closing: options.signal,
      getHarness: () => options.getHarness(),
      notifyCompletion: deliverTaskCompletionInTx,
    }),
    createCachedCompactionExtension({
      onUsage,
      retry: options.retry,
      checkpoint: options.checkpoint,
      onManualFailure: options.onManualCompactionFailure,
      snapshot: options.snapshot,
    }),
    createRouterExtension(
      {
        config,
        ...options.work,
        onRequest: options.onRouterRequest,
      },
      options.routerHistory,
      options.workerCleanupTask ? [options.workerCleanupTask] : [],
    ),
    createWorkerExtension({ config }),
    ...(options.extensions ?? []),
    createFitImagesExtension(processor),
  ];
  for (const extension of extensions) options.registry.install(extension);
}
