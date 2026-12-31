import {
  type ConversationId,
  type Harness,
  LiveDoc,
  type LiveState,
  ROOT_CONVERSATION_ID,
  type Storage,
} from "@earendil-works/pi-durable";
import { WorkerId } from "@eevee/protocol";
import { activateInput, ROUTER_MESSAGE_PREFIX } from "./agent-input.ts";
import { scheduledAgents } from "./agent-state.ts";
import { type CompactionPressureDeps, idleCompactionsAtLimit } from "./compaction-pressure.ts";
import { AgentScheduleDoc } from "./docs.ts";
import { logOperation } from "./operational-log.ts";
import { DEFAULT_PROJECT_LIMITS } from "./project-config.ts";
import { deliverReadyBatch } from "./reply-batches.ts";
import { DocumentPass, type DurablePassOptions } from "./serial-pass.ts";
import { settleWorker } from "./worker-report.ts";

export class RunScheduler extends DocumentPass {
  readonly #maxActiveWorkers: () => number;
  readonly #storage: Storage;
  readonly #filesReady?: () => Promise<void>;
  readonly #compaction: CompactionPressureDeps;

  constructor(
    harness: Harness,
    storage: Storage,
    options: DurablePassOptions & {
      maxActiveWorkers?: () => number;
      filesReady?: () => Promise<void>;
      compaction: CompactionPressureDeps;
    },
  ) {
    super(harness, options, (change) => {
      if (change.record.kind === AgentScheduleDoc.definition.kind) return true;
      if (change.record.kind !== LiveDoc.definition.kind || change.kind !== "change") return false;
      const live = change.value as LiveState;
      return (
        !live.run ||
        (change.conversationId !== ROOT_CONVERSATION_ID && live.run.turns === 0 && !live.generation)
      );
    });
    this.#storage = storage;
    this.#filesReady = options.filesReady;
    this.#compaction = options.compaction;
    this.#maxActiveWorkers =
      options.maxActiveWorkers ?? (() => DEFAULT_PROJECT_LIMITS.maxActiveWorkers);
  }

  protected override async run(): Promise<void> {
    const schedule = await this.harness.snapshot(AgentScheduleDoc, this.context);
    if (!schedule || this.pass.closed) return;
    if (schedule.items.length || schedule.batches?.length) await this.#filesReady?.();
    let active = 0;
    for (const [key, from] of Object.entries(schedule.deliveryFrom)) {
      if (this.pass.closed) return;
      const id = Number(key) as ConversationId;
      const live = await this.harness.snapshot(LiveDoc, id, this.context);
      if (live?.run) active++;
      await settleWorker(this.harness, this.#storage, id, from, live, this.context);
    }
    if (schedule.batches?.some((batch) => !batch.waiting.length && batch.replies.length)) {
      const root = await this.harness.conversation(ROOT_CONVERSATION_ID, this.context);
      if (root) await this.harness.commit((tx) => deliverReadyBatch(tx, root), this.context);
    }
    if (!schedule.items.length) return;
    for (const id of scheduledAgents(schedule)) {
      if (this.pass.closed) return;
      const available = active < this.#maxActiveWorkers();
      const conversation = await this.harness.conversation(id, this.context);
      if (available && conversation && id !== ROOT_CONVERSATION_ID) {
        const waiting = await idleCompactionsAtLimit(
          this.harness,
          conversation,
          this.context,
          this.#compaction,
          () =>
            schedule.items
              .filter((item) => item.conversationId === id)
              .map((item) =>
                item.kind === "task" ? item.content : ROUTER_MESSAGE_PREFIX + item.content,
              ),
        );
        if (waiting) continue;
      }
      const started = await this.harness.commit(
        (tx) => activateInput(tx, id, conversation, available),
        this.context,
      );
      if (started) {
        active++;
        logOperation("worker.running", { workerId: WorkerId.from(id) });
      }
    }
  }
}
