import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  type CommitObservation,
  type ConversationId,
  type Harness,
  LiveDoc,
} from "@earendil-works/pi-durable";
import type { Worker } from "@eevee/protocol";
import { ProjectIndexDoc, WorkerDoc } from "./docs.ts";
import { appendInboxItem } from "./inbox-ops.ts";
import { SerialPass } from "./serial-pass.ts";
import { DELIBERATE_FAILURE_REASONS } from "./views.ts";
import { listWorkers } from "./worker-ops.ts";

const WATCHED_KINDS = new Set([
  ProjectIndexDoc.definition.kind,
  WorkerDoc.definition.kind,
  LiveDoc.definition.kind,
]);

export class ProjectPump {
  readonly #harness: Harness;
  readonly #context: Context;
  readonly #observation: CommitObservation;
  readonly #pass: SerialPass;

  constructor(
    harness: Harness,
    options: { context?: Context; onError?: (error: unknown) => void } = {},
  ) {
    this.#harness = harness;
    this.#context = options.context ?? BACKGROUND_CONTEXT;
    this.#pass = new SerialPass(
      async () => {
        const workers = await listWorkers(harness, this.#context);
        await Promise.all(workers.map((worker) => this.#advance(worker)));
      },
      options.onError === undefined ? {} : { onError: options.onError },
    );
    this.#observation = harness.observeCommits({
      advance: (publication) => {
        if (
          publication.changes.some(
            (change) => change.type === "document" && WATCHED_KINDS.has(change.record.kind),
          )
        )
          this.request();
      },
      end: () => undefined,
    });
  }

  request(): void {
    this.#pass.request();
  }

  close(): void {
    this.#observation.detach();
    this.#pass.close();
  }

  idle(): Promise<void> {
    return this.#pass.idle();
  }

  async #advance(worker: Worker): Promise<void> {
    if (worker.status !== "running" && worker.status !== "stopping") return;
    const context = this.#context;
    const harness = this.#harness;
    const conversation = await harness.conversation(
      worker.conversationId as ConversationId,
      context,
    );
    if (conversation === undefined) return;
    if (worker.status === "stopping") {
      await conversation.abort(context, { background: true });
      await harness.commit(async (tx) => {
        const { worker: current } = await tx.doc(WorkerDoc, worker.id, null);
        if (current?.status !== "stopping") return;
        current.status = "stopped";
        current.updatedAt = Date.now();
      }, context);
      return;
    }
    await harness.commit(async (tx) => {
      const doc = await tx.doc(WorkerDoc, worker.id, null);
      const current = doc.worker;
      if (current?.status !== "running") return;
      const live = await tx.doc(LiveDoc, conversation.id);
      if (live.run !== undefined) return;
      if (doc.pendingPrompt !== undefined) {
        await conversation.admit(tx, { type: "input", content: doc.pendingPrompt });
        delete doc.pendingPrompt;
        return;
      }
      const failure = live.runFailure;
      if (failure === undefined) return;
      current.updatedAt = Date.now();
      if (DELIBERATE_FAILURE_REASONS.has(failure.reason)) {
        current.status = "stopped";
        return;
      }
      current.status = "failed";
      current.failure = {
        reason: failure.reason,
        ...(failure.detail === undefined ? {} : { detail: failure.detail }),
      };
      await appendInboxItem(
        tx,
        {
          kind: "failure",
          message: `Worker ${current.id} failed: ${failure.reason}`,
          ...(failure.detail === undefined ? {} : { detail: failure.detail }),
        },
        current.id,
        current.updatedAt,
      );
    }, context);
  }
}
