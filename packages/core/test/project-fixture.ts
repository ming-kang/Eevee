import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  contentText,
  createModels,
  type FauxProviderHandle,
  type FauxResponseFactory,
  fauxProvider,
  type Message,
  type Models,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  type Conversation,
  type EntryRecord,
  LiveDoc,
  type Storage,
  SystemEntry,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import {
  ProjectId,
  type SendTicketResponse,
  type Ticket,
  type TicketId,
  type TicketMutationRequest,
  type TicketTextEditRequest,
  type TicketWorker,
  type WorkerId,
  type WorkerProfile,
  type WorkerTarget,
  type Workspace,
} from "@eevee/protocol";
import { compactionResult } from "../src/compaction-placement.ts";
import { AgentScheduleDoc, WorkerRunDoc } from "../src/docs.ts";
import {
  openProject,
  type ProjectConfig,
  type ProjectConfigSource,
  type ProjectHandle,
  type ProjectLimits,
  resolveProjectLimits,
} from "../src/index.ts";
import type { OpenProjectDeps } from "../src/project.ts";
import type { CreateTicketInput } from "../src/ticket-changes.ts";
import { workerConversationId } from "../src/ticket-workers.ts";

export async function workerOf(
  project: Pick<ProjectHandle, "tickets">,
  ticketId: TicketId,
  workerId: WorkerId,
): Promise<TicketWorker> {
  const worker = (await project.tickets.get(ticketId)).workers.find(({ id }) => id === workerId);
  assert.ok(worker);
  return worker;
}

export function roots(first: string, ...rest: string[]): ProjectConfig["workspaces"] {
  const root = (path: string, index: number): Workspace => ({
    key: `ws-${index + 2}`,
    path,
    binding: 1,
  });
  return [{ key: "ws-1", path: first, binding: 1 }, ...rest.map(root)];
}

type TestProjectConfigInput = Omit<ProjectConfig, "title" | "limits"> & {
  readonly title?: string;
  readonly limits?: Partial<ProjectLimits>;
};

type ProjectConfigCell = ProjectConfigSource & {
  set(next: TestProjectConfigInput): void;
  update(change: (current: ProjectConfig) => TestProjectConfigInput): void;
};

function resolveTestConfig(input: TestProjectConfigInput): ProjectConfig {
  return {
    ...input,
    title: input.title ?? basename(input.workspaces[0]?.path ?? input.workDir),
    limits: resolveProjectLimits(input.limits ?? {}),
  };
}

function createProjectConfigCell(initial: TestProjectConfigInput): ProjectConfigCell {
  let current = resolveTestConfig(initial);
  const listeners = new Set<() => void>();
  const set = (next: TestProjectConfigInput): void => {
    current = resolveTestConfig(next);
    for (const listener of [...listeners]) listener();
  };
  return {
    current: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set,
    update: (change) => set(change(current)),
  };
}

let nextTaskId = 1_000_000;

export const newRouterTask = () => nextTaskId++;

export function routerCreateTicket(
  project: Pick<ProjectHandle, "router">,
  input: CreateTicketInput,
  context?: Context,
): Promise<Ticket> {
  return project.router.work.create(input, context);
}

export async function routerOpenTicket(
  project: Pick<ProjectHandle, "router" | "tickets">,
  ticketId: TicketId,
  context?: Context,
): Promise<Ticket> {
  const { revision } = await project.tickets.get(ticketId);
  await project.router.work.mutate(
    { action: "open", ticketId, revision },
    newRouterTask(),
    context,
  );
  return project.tickets.get(ticketId);
}

export async function routerEditTicket(
  project: Pick<ProjectHandle, "router" | "tickets">,
  ticketId: TicketId,
  input: TicketTextEditRequest["edits"][number],
  context?: Context,
): Promise<Ticket> {
  const { revision } = await project.tickets.get(ticketId);
  return project.router.work.edit(ticketId, { revision, edits: [input] }, context);
}

export async function routerCloseTicket(
  project: Pick<ProjectHandle, "router" | "tickets">,
  ticketId: TicketId,
  context?: Context,
): Promise<Ticket> {
  const { revision } = await project.tickets.get(ticketId);
  await project.router.work.mutate(
    { action: "close", ticketId, revision },
    newRouterTask(),
    context,
  );
  return project.tickets.get(ticketId);
}

async function nextTicketMutation(
  project: Pick<ProjectHandle, "tickets">,
  ticketId: TicketId,
): Promise<TicketMutationRequest> {
  return { revision: (await project.tickets.get(ticketId)).revision, requestId: randomUUID() };
}

export async function userOpenTicket(
  project: Pick<ProjectHandle, "tickets">,
  ticketId: TicketId,
): Promise<Ticket> {
  return project.tickets.open(ticketId, await nextTicketMutation(project, ticketId));
}

export async function userCloseTicket(
  project: Pick<ProjectHandle, "tickets">,
  ticketId: TicketId,
): Promise<Ticket> {
  return project.tickets.close(ticketId, await nextTicketMutation(project, ticketId));
}

export async function userDeleteTicket(
  project: Pick<ProjectHandle, "tickets">,
  ticketId: TicketId,
): Promise<TicketId> {
  return project.tickets.delete(ticketId, await nextTicketMutation(project, ticketId));
}

export function routerCloseWorker(
  project: Pick<ProjectHandle, "router">,
  workerId: WorkerId,
  options?: { readonly stopTasks?: boolean },
): Promise<Ticket> {
  return project.router.work
    .closeWorker(workerId, "router", BACKGROUND_CONTEXT, options)
    .then((result) => result.ticket);
}

export function routerSendTicket(
  project: Pick<ProjectHandle, "router">,
  ticketId: TicketId,
  target: WorkerTarget,
  content: string,
  taskId = newRouterTask(),
  context?: Context,
): Promise<SendTicketResponse> {
  return project.router.work.send(ticketId, target, content, taskId, context);
}

export async function compactTicketWorker(
  project: Pick<ProjectHandle, "harness">,
  workerId: WorkerId,
): Promise<boolean> {
  const conversation = await project.harness.conversation(
    workerConversationId(workerId),
    BACKGROUND_CONTEXT,
  );
  assert.ok(conversation, "Worker conversation exists");
  const task = await conversation.compact(undefined, BACKGROUND_CONTEXT);
  return (await compactionResult(project.harness, conversation.id, task)).compacted;
}

export type StartedTicket = Ticket & {
  readonly worker: TicketWorker;
  readonly workerId: WorkerId;
};

export async function startTicket(
  project: Pick<ProjectHandle, "router">,
  input: {
    readonly title: string;
    readonly prompt: string;
    readonly profile?: WorkerProfile;
    readonly workerTitle?: string;
    readonly content?: string;
  },
): Promise<StartedTicket> {
  const created = await routerCreateTicket(project, {
    content: input.content ?? `# ${input.title}\n`,
  });
  const { ticket: sent } = await routerSendTicket(
    project,
    created.id,
    {
      kind: "start",
      profile: input.profile ?? "Balanced",
      title: input.workerTitle ?? input.title,
    },
    input.prompt,
  );
  const worker = sent.workers[0];
  assert.ok(worker, "sending a Ticket starts its Worker");
  return { ...sent, worker, workerId: worker.id };
}

export async function isProjectQuiet(
  project: Pick<ProjectHandle, "busy" | "harness" | "settled" | "snapshot" | "root" | "tickets">,
): Promise<boolean> {
  await project.settled();
  if (project.busy) return false;
  const state = await project.snapshot();
  if (state.router.activity === "running") return false;
  if (state.tickets.some((ticket) => ticket.activity === "running")) return false;
  for (const row of state.tickets) {
    const ticket = await project.tickets.get(row.id);
    if (
      ticket.workers.some((worker) => worker.activity === "running" || worker.activity === "queued")
    )
      return false;
  }
  const [queue, rootLive] = await Promise.all([
    project.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT),
    project.harness.snapshot(LiveDoc, project.root.id, BACKGROUND_CONTEXT),
  ]);
  return (queue?.items.length ?? 0) === 0 && rootLive?.run === undefined && !project.busy;
}

export async function waitFor(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    assert.ok(Date.now() < deadline, `timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export async function waitForTicketWorkerCleanup(
  project: Pick<ProjectHandle, "harness">,
  ticket: Pick<Ticket, "workers">,
): Promise<void> {
  await waitFor(async () => {
    const states = await Promise.all(
      ticket.workers.map((worker) =>
        project.harness.snapshot(WorkerRunDoc, workerConversationId(worker.id), BACKGROUND_CONTEXT),
      ),
    );
    return states.every((state) => state?.stopping === undefined);
  }, "ticket Workers cleanup finished");
}

export function messageText(message: Message): string {
  if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") {
    return contentText(message.content);
  }
  return "";
}

export function lastNonSystem(context: TranscriptContext): Message | undefined {
  return context.messages.findLast((message) => message.role !== "system");
}

export function fauxResponses(
  brain: FauxResponseFactory,
  count = 40,
): Parameters<FauxProviderHandle["setResponses"]>[0] {
  return Array.from({ length: count }, () => brain);
}

export async function conversationEntries(
  conversation: Conversation,
  limit = 200,
): Promise<readonly EntryRecord[]> {
  const page = await conversation.entries(
    { order: "ascending" },
    limit,
    undefined,
    BACKGROUND_CONTEXT,
  );
  return page.items;
}

export async function systemEntries(conversation: Conversation): Promise<readonly EntryRecord[]> {
  return (await conversationEntries(conversation)).filter((entry) => SystemEntry.is(entry));
}

export type ProjectFixture = Awaited<ReturnType<typeof openTestProject>>;

type OpenTestProjectOptions = {
  readonly prefix?: string;
  readonly setup?: (dir: string, workDir: string) => Promise<void>;
  readonly faux?: FauxProviderHandle;
  readonly config?:
    | Partial<TestProjectConfigInput>
    | ((dir: string) => Partial<TestProjectConfigInput>);
  readonly responses?: Parameters<FauxProviderHandle["setResponses"]>[0];
  readonly project?: Omit<OpenProjectDeps, "projectId" | "config" | "models">;
};

export async function openTestProject(options: OpenTestProjectOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), options.prefix ?? "eevee-core-test-"));
  const workDir = join(dir, "work");
  await mkdir(workDir);
  await options.setup?.(dir, workDir);
  const modelId = "faux-1";
  const faux = options.faux ?? fauxProvider({ models: [{ id: modelId }] });
  const models = createModels();
  models.setProvider(faux.provider);
  if (options.responses !== undefined) faux.setResponses(options.responses);
  const storage = new MemoryStorage();
  const slot = { provider: faux.provider.id, modelId };
  const config = createProjectConfigCell({
    workDir,
    workspaces: roots(dir),
    modelSlots: { router: slot, workers: { Balanced: slot } },
    ...(typeof options.config === "function" ? options.config(dir) : options.config),
  });
  const projectId = ProjectId.generate();
  const open = (from: Storage = storage, available: Models = models) =>
    openProject(from, {
      projectId,
      config,
      models: () => available,
      contextDirs: { globalDir: join(dir, "no-global"), userHomeDir: null },
      ...options.project,
    });
  let project = await open();
  return {
    dir,
    workDir,
    faux,
    config,
    storage,
    models,
    open,
    get project() {
      return project;
    },
    async restart(whileClosed?: (storage: Storage, models: Models) => void | Promise<void>) {
      const close = storage.close;
      storage.close = async () => {};
      try {
        await project.close();
        await whileClosed?.(storage, models);
      } finally {
        storage.close = close;
      }
      project = await open();
      return project;
    },
    async close() {
      try {
        await project.close();
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    },
  };
}
