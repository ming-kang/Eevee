import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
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
  type Storage,
  SystemEntry,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import {
  type CreateTicketRequest,
  ProjectId,
  type SendTicketResponse,
  type Ticket,
  type TicketId,
  type TicketWorker,
  type UpdateTicketRequest,
  type WorkerId,
  type WorkerTarget,
} from "@eevee/protocol";
import {
  openProject,
  type ProjectConfig,
  type ProjectConfigSource,
  type ProjectHandle,
  type ProjectLimits,
  resolveProjectLimits,
} from "../src/index.ts";
import type { OpenProjectDeps } from "../src/project.ts";
import { RouterOutboxDoc } from "../src/router-outbox.ts";
import { saveReportInTx, ticketResultInTx } from "../src/ticket-results.ts";
import { requireTicketInTx } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";

export async function saveReport(
  project: Pick<ProjectHandle, "harness">,
  ticketId: TicketId,
  workerId: WorkerId,
  description = "Verified.",
): Promise<void> {
  await project.harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    const worker = ticket.workers.find((item) => item.id === workerId);
    const reply = await ticketResultInTx(tx, ticketId, workerId);
    assert.ok(worker && reply?.entryRef);
    await saveReportInTx(tx, ticket, worker, reply.entryRef.entryId, description);
  }, BACKGROUND_CONTEXT);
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
    title: input.title ?? basename(input.workspaces[0]),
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

export type RouterDispatch = {
  readonly callId: string;
  readonly taskId: number;
};

let nextDispatchTaskId = 1_000_000;

export function nextRouterDispatch(): RouterDispatch {
  const taskId = nextDispatchTaskId++;
  return { callId: `test-${taskId}`, taskId };
}

export function routerCreateTicket(
  project: Pick<ProjectHandle, "router">,
  input: CreateTicketRequest,
  context?: Context,
): Promise<Ticket> {
  return project.router.work.create({ profile: "Balanced", ...input }, context);
}

export function routerUpdateTicket(
  project: Pick<ProjectHandle, "router">,
  ticketId: TicketId,
  input: UpdateTicketRequest,
  context?: Context,
): Promise<Ticket> {
  return project.router.work.update(ticketId, input, context);
}

export function routerSendTicket(
  project: Pick<ProjectHandle, "router">,
  ticketId: TicketId,
  target: WorkerTarget,
  content: string,
  dispatch: RouterDispatch = nextRouterDispatch(),
  context?: Context,
): Promise<SendTicketResponse> {
  return project.router.work.send(
    ticketId,
    target,
    content,
    dispatch.callId,
    dispatch.taskId,
    context,
  );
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
  const {
    state: { outcome },
  } = await project.harness.waitForTask(task, BACKGROUND_CONTEXT);
  if (outcome.status !== "completed") return false;
  return outcome.result.entryId !== undefined || outcome.result.submissionId !== undefined;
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
    readonly profile?: string;
    readonly workerTitle?: string;
    readonly history?: "own" | "ticket";
  },
): Promise<StartedTicket> {
  const created = await routerCreateTicket(project, {
    title: input.title,
    ...(input.profile === undefined ? {} : { profile: input.profile }),
  });
  const { ticket: sent } = await routerSendTicket(
    project,
    created.id,
    {
      kind: "start",
      title: input.workerTitle ?? input.title,
      ...(input.history === undefined ? {} : { history: input.history }),
    },
    input.prompt,
  );
  const worker = sent.workers[0];
  assert.ok(worker, "sending a Ticket starts its Worker");
  return { ...sent, worker, workerId: worker.id };
}

export async function isProjectQuiet(
  project: Pick<ProjectHandle, "busy" | "harness" | "settled" | "snapshot">,
): Promise<boolean> {
  await project.settled();
  if (project.busy) return false;
  const state = await project.snapshot();
  if (state.router.activity === "running") return false;
  if (
    state.tickets.some((ticket) => ticket.activity === "running" || ticket.activity === "stopping")
  ) {
    return false;
  }
  const outbox = await project.harness.snapshot(RouterOutboxDoc, BACKGROUND_CONTEXT);
  return (outbox?.pending.length ?? 0) === 0 && !project.busy;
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
  readonly setup?: (dir: string) => Promise<void>;
  readonly faux?: FauxProviderHandle;
  readonly config?:
    | Partial<TestProjectConfigInput>
    | ((dir: string) => Partial<TestProjectConfigInput>);
  readonly responses?: Parameters<FauxProviderHandle["setResponses"]>[0];
  readonly project?: Omit<OpenProjectDeps, "projectId" | "config" | "models">;
};

export async function openTestProject(options: OpenTestProjectOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), options.prefix ?? "eevee-core-test-"));
  await options.setup?.(dir);
  const modelId = "faux-1";
  const faux = options.faux ?? fauxProvider({ models: [{ id: modelId }] });
  const models = createModels();
  models.setProvider(faux.provider);
  if (options.responses !== undefined) faux.setResponses(options.responses);
  const storage = new MemoryStorage();
  const slot = { provider: faux.provider.id, modelId };
  const config = createProjectConfigCell({
    workspaces: [dir] as [string, ...string[]],
    modelSlots: { router: slot },
    modelProfiles: { profiles: [{ id: "Balanced", description: "Everyday work", model: slot }] },
    ...(typeof options.config === "function" ? options.config(dir) : options.config),
  });
  const projectId = ProjectId.parse(`p-${randomUUID()}`);
  const open = () =>
    openProject(storage, {
      projectId,
      config,
      models: () => models,
      contextDirs: { globalDir: join(dir, "no-global"), userHomeDir: null },
      ...options.project,
    });
  let project = await open();
  return {
    dir,
    faux,
    config,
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
