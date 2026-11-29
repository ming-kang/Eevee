import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { type CommitObservation, type Harness, LiveDoc } from "@earendil-works/pi-durable";
import { TaskRecordDoc, TasksBoardDoc } from "@eevee/agent";
import { ProjectBoardDoc, QuestionDoc, TicketDoc, WorkerDoc } from "./docs.ts";
import { SerialPass } from "./serial-pass.ts";
import { type BoardView, readBoardView } from "./views.ts";

const BOARD_WATCHED_KINDS = new Set([
  ProjectBoardDoc.definition.kind,
  WorkerDoc.definition.kind,
  TicketDoc.definition.kind,
  QuestionDoc.definition.kind,
  LiveDoc.definition.kind,
  TasksBoardDoc.definition.kind,
  TaskRecordDoc.definition.kind,
]);

export class BoardFeed {
  readonly #harness: Harness;
  readonly #context: Context;
  readonly #listeners = new Set<(view: BoardView) => void>();
  readonly #pass: SerialPass;
  readonly #observation: CommitObservation;
  #current: BoardView | undefined;
  #signature: string | undefined;

  constructor(
    harness: Harness,
    options: { readonly context?: Context; readonly onError?: (error: unknown) => void } = {},
  ) {
    this.#harness = harness;
    this.#context = options.context ?? BACKGROUND_CONTEXT;
    this.#pass = new SerialPass(() => this.#refresh(), {
      ...(options.onError === undefined ? {} : { onError: options.onError }),
    });
    this.#observation = harness.observeCommits({
      advance: (publication) => {
        if (this.#listeners.size === 0) return;
        const relevant = publication.changes.some(
          (change) => change.type === "document" && BOARD_WATCHED_KINDS.has(change.record.kind),
        );
        if (relevant) this.#pass.request();
      },
      end: () => undefined,
    });
  }

  subscribe(listener: (view: BoardView) => void): () => void {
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
    const view = await readBoardView(this.#harness, this.#context);
    const signature = JSON.stringify(view);
    if (signature === this.#signature) return;
    this.#signature = signature;
    this.#current = view;
    for (const listener of [...this.#listeners]) {
      try {
        listener(view);
      } catch {}
    }
  }
}
