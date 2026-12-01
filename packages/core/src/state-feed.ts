import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  type CommitObservation,
  type Harness,
  LiveDoc,
} from "@earendil-works/pi-durable";
import { type TaskManager, TaskRecordDoc, TasksBoardDoc } from "@eevee/agent";
import type { ProjectId, ProjectState } from "@eevee/protocol";
import { InboxItemDoc, ProjectIndexDoc, TicketDoc } from "./docs.ts";
import { SerialPass } from "./serial-pass.ts";
import { readProjectState } from "./views.ts";

const STATE_WATCHED_KINDS = new Set([
  ProjectIndexDoc.definition.kind,
  TicketDoc.definition.kind,
  InboxItemDoc.definition.kind,
  LiveDoc.definition.kind,
  TasksBoardDoc.definition.kind,
  TaskRecordDoc.definition.kind,
  AgentDoc.definition.kind,
]);

function stateSignature(state: ProjectState): string {
  return JSON.stringify({
    projectId: state.projectId,
    router: state.router,
    tickets: state.tickets,
    inbox: state.inbox,
  });
}

export class ProjectStateFeed {
  readonly #harness: Harness;
  readonly #projectId: ProjectId;
  readonly #context: Context;
  readonly #taskManager: TaskManager | undefined;
  readonly #listeners = new Set<(state: ProjectState) => void>();
  readonly #pass: SerialPass;
  readonly #observation: CommitObservation;
  #version = 0;
  #current: ProjectState | undefined;
  #signature: string | undefined;

  constructor(
    harness: Harness,
    projectId: ProjectId,
    options: {
      readonly context?: Context;
      readonly taskManager?: TaskManager;
      readonly onError?: (error: unknown) => void;
    } = {},
  ) {
    this.#harness = harness;
    this.#projectId = projectId;
    this.#context = options.context ?? BACKGROUND_CONTEXT;
    this.#taskManager = options.taskManager;
    this.#pass = new SerialPass(() => this.#refresh(), {
      ...(options.onError === undefined ? {} : { onError: options.onError }),
    });
    this.#observation = harness.observeCommits({
      advance: (publication) => {
        if (this.#listeners.size === 0) return;
        const relevant = publication.changes.some(
          (change) => change.type === "document" && STATE_WATCHED_KINDS.has(change.record.kind),
        );
        if (relevant) this.#pass.request();
      },
      end: () => undefined,
    });
  }

  async read(context: Context = this.#context): Promise<ProjectState> {
    const next = await readProjectState(
      this.#harness,
      this.#projectId,
      this.#version,
      context,
      this.#taskManager,
    );
    return this.#adopt(next);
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
    const next = await readProjectState(
      this.#harness,
      this.#projectId,
      this.#version,
      this.#context,
      this.#taskManager,
    );
    this.#adopt(next);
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
