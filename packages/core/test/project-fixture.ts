import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  contentText,
  createModels,
  type FauxProviderHandle,
  type FauxResponseFactory,
  fauxProvider,
  type Message,
  type Models,
  type SystemMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  type Conversation,
  type EntryRecord,
  type Storage,
  SystemEntry,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import type { Ticket, TicketWorker } from "@eevee/protocol";
import { RouterOutboxDoc } from "../src/events.ts";
import {
  type OpenProjectDeps,
  openProject,
  type ProjectConfig,
  type ProjectConfigSource,
  type ProjectHandle,
  type ProjectLimits,
  resolveProjectLimits,
} from "../src/index.ts";

import { requireTicketInTx } from "../src/ticket-ops.ts";
import { describeReportInTx } from "../src/ticket-results.ts";

export async function reviewReport(
  project: Pick<ProjectHandle, "harness">,
  ticketId: string,
  run: number,
  accepted = true,
  description = "Verified.",
): Promise<void> {
  await project.harness.commit(async (tx) => {
    const ticket = await requireTicketInTx(tx, ticketId);
    await describeReportInTx(tx, ticket, run, { description, accepted });
  }, BACKGROUND_CONTEXT);
}

export type TestProjectConfigInput = Omit<ProjectConfig, "title" | "limits"> & {
  readonly title?: string;
  readonly limits?: Partial<ProjectLimits>;
};

export type ProjectConfigCell = ProjectConfigSource & {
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

export function createProjectConfigCell(initial: TestProjectConfigInput): ProjectConfigCell {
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

export type StartedTicket = Ticket & {
  readonly worker: TicketWorker;
  readonly conversationId: number;
};

export async function startTicket(
  project: Pick<ProjectHandle, "tickets">,
  input: {
    readonly title: string;
    readonly prompt: string;
    readonly profile?: string;
    readonly workerTitle?: string;
    readonly history?: "own" | "ticket";
  },
): Promise<StartedTicket> {
  const created = await project.tickets.create({
    title: input.title,
    ...(input.profile === undefined ? {} : { profile: input.profile }),
  });
  const { ticket: sent } = await project.tickets.send(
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
  return { ...sent, worker, conversationId: worker.conversationId };
}

export async function isProjectQuiet(
  project: Pick<ProjectHandle, "busy" | "harness" | "settled" | "snapshot">,
): Promise<boolean> {
  await project.settled();
  if (project.busy) return false;
  const state = await project.snapshot();
  if (state.router.activity === "running") return false;
  if (state.tickets.some((ticket) => ticket.status === "running" || ticket.status === "stopping")) {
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

export async function systemText(conversation: Conversation): Promise<string> {
  const entry = (await systemEntries(conversation))[0];
  const message = entry?.model?.[0] as SystemMessage | undefined;
  return message?.sections?.project ?? "";
}

export type ProjectFixture = {
  readonly dir: string;
  readonly faux: FauxProviderHandle;
  readonly models: Models;
  readonly storage: Storage;
  readonly config: ProjectConfigCell;
  readonly project: ProjectHandle;
  close(): Promise<void>;
};

export type OpenTestProjectOptions = {
  readonly dir?: string;
  readonly prefix?: string;
  readonly setup?: (dir: string) => Promise<void>;
  readonly storage?: Storage;
  readonly faux?: FauxProviderHandle;
  readonly fauxProviders?: readonly FauxProviderHandle[];
  readonly modelId?: string;
  readonly models?: Models;
  readonly config?:
    | Partial<TestProjectConfigInput>
    | ((dir: string) => Partial<TestProjectConfigInput>);
  readonly configCell?: ProjectConfigCell;
  readonly projectId?: string;
  readonly responses?: Parameters<FauxProviderHandle["setResponses"]>[0];
  readonly project?: Omit<OpenProjectDeps, "projectId" | "config" | "models">;
};

export async function openTestProject(
  options: OpenTestProjectOptions = {},
): Promise<ProjectFixture> {
  const ownsDir = options.dir === undefined;
  const dir = options.dir ?? (await mkdtemp(join(tmpdir(), options.prefix ?? "eevee-core-test-")));
  await options.setup?.(dir);
  const faux = options.faux ?? fauxProvider({ models: [{ id: options.modelId ?? "faux-1" }] });
  let models: Models;
  if (options.models === undefined) {
    const created = createModels();
    for (const provider of options.fauxProviders ?? [faux]) created.setProvider(provider.provider);
    models = created;
  } else {
    models = options.models;
  }
  if (options.responses !== undefined) faux.setResponses(options.responses);
  const storage = options.storage ?? new MemoryStorage();
  const modelId = options.modelId ?? "faux-1";
  const slot = { provider: faux.provider.id, modelId };
  const config =
    options.configCell ??
    createProjectConfigCell({
      workspaces: [dir] as [string, ...string[]],
      modelSlots: { router: slot, worker: slot },
      ...(typeof options.config === "function" ? options.config(dir) : options.config),
    });
  const project = await openProject(storage, {
    projectId: options.projectId ?? "test-project",
    config,
    models: () => models,
    contextDirs: { globalDir: join(dir, "no-global"), userHomeDir: null },
    ...options.project,
  });
  return {
    dir,
    faux,
    models,
    storage,
    config,
    project,
    close: async () => {
      await project.close().catch(() => undefined);
      if (ownsDir) {
        await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    },
  };
}
