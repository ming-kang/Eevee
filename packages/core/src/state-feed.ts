import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  type CommitObservation,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { TASK_RECORD_DOC_KIND } from "@eevee/agent";
import type { ProjectId, ProjectState } from "@eevee/protocol";
import {
  InboxItemDoc,
  ProjectIndexDoc,
  TicketReportsDoc,
  TicketRunDoc,
  TicketsDoc,
  TodayDoc,
} from "./docs.ts";
import { QuiescenceLatch } from "./quiescence-latch.ts";
import { SerialPass } from "./serial-pass.ts";
import { readProjectState } from "./views.ts";

const STATE_WATCHED_KINDS = new Set([
  ProjectIndexDoc.definition.kind,
  TicketReportsDoc.definition.kind,
  TicketRunDoc.definition.kind,
  InboxItemDoc.definition.kind,
  LiveDoc.definition.kind,
  TodayDoc.definition.kind,
  TicketsDoc.definition.kind,
  TASK_RECORD_DOC_KIND,
  AgentDoc.definition.kind,
]);

function stateSignature(state: ProjectState): string {
  return JSON.stringify({
    projectId: state.projectId,
    router: state.router,
    today: state.today,
    tickets: state.tickets,
    inbox: state.inbox,
    quiescent: state.quiescent,
  });
}

export class ProjectStateFeed {
  readonly #harness: Harness;
  readonly #projectId: ProjectId;
  readonly #context: Context;
  readonly #listeners = new Set<(state: ProjectState) => void>();
  readonly #pass: SerialPass;
  readonly #observation: CommitObservation;
  readonly #pumpActive: () => boolean;
  readonly #latch = new QuiescenceLatch();
  #version = 0;
  #current: ProjectState | undefined;
  #signature: string | undefined;

  constructor(
    harness: Harness,
    projectId: ProjectId,
    options: {
      readonly context?: Context;
      readonly onError?: (error: unknown) => void;
      readonly pumpActive?: () => boolean;
    } = {},
  ) {
    this.#harness = harness;
    this.#projectId = projectId;
    this.#context = options.context ?? BACKGROUND_CONTEXT;
    this.#pumpActive = options.pumpActive ?? (() => false);
    this.#pass = new SerialPass(() => this.#refresh(), {
      ...(options.onError === undefined ? {} : { onError: options.onError }),
    });
    this.#observation = harness.observeCommits({
      advance: (publication) => {
        const relevant = publication.changes.some((change) => {
          if (change.type !== "document" || !STATE_WATCHED_KINDS.has(change.record.kind)) {
            return false;
          }
          const kind = change.record.kind;
          if (kind === LiveDoc.definition.kind || kind === AgentDoc.definition.kind) {
            if (
              change.record.scope.kind !== "conversation" ||
              change.record.scope.conversationId !== ROOT_CONVERSATION_ID
            ) {
              return false;
            }
            if (
              kind === LiveDoc.definition.kind &&
              change.kind === "change" &&
              change.value.run !== undefined &&
              this.#current?.router.activity === "running"
            ) {
              return false;
            }
          }
          return true;
        });
        if (relevant) this.request();
      },
      end: () => undefined,
    });
  }

  async read(context: Context = this.#context): Promise<ProjectState> {
    const revision = this.#latch.revision;
    const [next, reports] = await Promise.all([
      readProjectState(this.#harness, this.#projectId, this.#version, context),
      this.#harness.snapshot(TicketReportsDoc, context),
    ]);
    const quiescent = await this.#latch.update(
      {
        routerActive: next.router.activity !== "idle" && next.router.activity !== "failed",
        workersActive: next.tickets.some(
          (ticket) => ticket.status === "running" || ticket.status === "stopping",
        ),
        pumpActive: this.#pumpActive(),
        reportsPending: (reports?.pending.length ?? 0) > 0,
      },
      revision,
    );
    return this.#adopt({ ...next, quiescent });
  }

  request(): void {
    this.#latch.invalidate();
    if (this.#listeners.size > 0) this.#pass.request();
  }

  subscribe(listener: (state: ProjectState) => void): () => void {
    this.#listeners.add(listener);
    if (this.#current !== undefined) {
      try {
        listener(this.#current);
      } catch {}
    }
    this.#pass.request();
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async close(): Promise<void> {
    this.#observation.detach();
    this.#listeners.clear();
    this.#pass.close();
    await this.#pass.idle();
  }

  async #refresh(): Promise<void> {
    if (this.#listeners.size === 0) return;
    const revision = this.#latch.revision;
    const [next, reports] = await Promise.all([
      readProjectState(this.#harness, this.#projectId, this.#version, this.#context),
      this.#harness.snapshot(TicketReportsDoc, this.#context),
    ]);
    if (revision !== this.#latch.revision) return;
    const quiescent = await this.#latch.update(
      {
        routerActive: next.router.activity !== "idle" && next.router.activity !== "failed",
        workersActive: next.tickets.some(
          (ticket) => ticket.status === "running" || ticket.status === "stopping",
        ),
        pumpActive: this.#pumpActive(),
        reportsPending: (reports?.pending.length ?? 0) > 0,
      },
      revision,
    );
    if (revision !== this.#latch.revision) return;
    this.#adopt({ ...next, quiescent });
  }

  #adopt(next: ProjectState): ProjectState {
    const signature = stateSignature(next);
    if (signature === this.#signature && this.#current !== undefined) {
      return this.#current;
    }
    if (this.#signature !== undefined) {
      this.#version += 1;
    }
    const published: ProjectState = { ...next, version: this.#version };
    this.#signature = signature;
    this.#current = published;
    for (const listener of [...this.#listeners]) {
      try {
        listener(published);
      } catch {}
    }
    return published;
  }
}
