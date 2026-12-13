import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Usage } from "@earendil-works/pi-ai";
import {
  type Extension,
  type Harness,
  type Registry,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import {
  type CachedCompactionEvent,
  createBaseExtension,
  createCachedCompactionExtension,
  createCodemodeExtension,
  createCodingToolsExtension,
  createShellPathsExtension,
  createTasksExtension,
  type TaskManager,
  withToolPromptMeta,
} from "@eevee/agent";
import { createMemoryExtension, MEMORY_TOOL_GUIDELINES, type MemoryAccess } from "@eevee/memory";
import type { CreateTicketRequest, Ticket, UpdateTicketRequest } from "@eevee/protocol";
import { CompactionUsageDoc } from "./docs.ts";
import { createRouterExtension } from "./extensions/router.ts";
import { createWorkerExtension } from "./extensions/worker.ts";
import type { OpenProjectDeps } from "./project.ts";
import type { ProjectConfig } from "./project-config.ts";
import { SerialPass } from "./serial-pass.ts";
import { accumulateUsage } from "./usage.ts";
import { createWorkerCheckpoint } from "./worker-checkpoint.ts";

export type CompactionUsageTracker = {
  record(event: CachedCompactionEvent): void;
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
  readonly registry: Registry;
  readonly config: () => ProjectConfig;
  readonly createTicket: (input: CreateTicketRequest, context: Context) => Promise<Ticket>;
  readonly updateTicket: (
    id: string,
    input: UpdateTicketRequest,
    context: Context,
  ) => Promise<Ticket>;
  readonly sendTicket: (id: string, content: string, context: Context) => Promise<Ticket>;
  readonly contextDirs: OpenProjectDeps["contextDirs"];
  readonly extensions: OpenProjectDeps["extensions"];
  readonly taskManager: TaskManager;
  readonly onCompact: (event: CachedCompactionEvent) => void;
  readonly getHarness: () => Harness;
  readonly getMemory: () => MemoryAccess | undefined;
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
    createShellPathsExtension(),
    createTasksExtension({
      manager: options.taskManager,
      backgroundAfterMs: () => config().limits.backgroundAfterMs,
      env: () => config().env,
    }),
    createMemoryExtension({
      resolve: (conversationId) =>
        conversationId === ROOT_CONVERSATION_ID ? options.getMemory() : undefined,
      decorateTool: (tool) =>
        withToolPromptMeta(tool, {
          promptSnippet:
            "Search or zoom the Router's long-term memory of past discussion and Worker reports",
          promptGuidelines: MEMORY_TOOL_GUIDELINES,
        }),
    }),
    createCachedCompactionExtension({
      onCompact: options.onCompact,
      restoreContext: createWorkerCheckpoint(options.getHarness),
    }),
    createRouterExtension({
      config,
      create: options.createTicket,
      update: options.updateTicket,
      send: options.sendTicket,
    }),
    createWorkerExtension({ config }),
    ...(options.extensions ?? []),
  ];
  for (const extension of extensions) options.registry.install(extension);
}
