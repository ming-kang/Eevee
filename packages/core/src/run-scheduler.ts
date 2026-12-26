import {
  type ConversationId,
  type Harness,
  LiveDoc,
  type LiveState,
  ROOT_CONVERSATION_ID,
  type Storage,
} from "@earendil-works/pi-durable";
import { WorkerId } from "@eevee/protocol";
import { activateInput } from "./agent-input.ts";
import { scheduledAgents } from "./agent-state.ts";
import { AgentScheduleDoc } from "./docs.ts";
import { logOperation } from "./operational-log.ts";
import { DEFAULT_PROJECT_LIMITS } from "./project-config.ts";
import { DocumentPass, type DurablePassOptions } from "./serial-pass.ts";
import { settleWorker } from "./worker-report.ts";

export class RunScheduler extends DocumentPass {
  readonly #maxActiveWorkers: () => number;
  readonly #storage: Storage;

  constructor(
    harness: Harness,
    storage: Storage,
    options: DurablePassOptions & { maxActiveWorkers?: () => number },
  ) {
    super(harness, options, (change) => {
      if (change.record.kind === AgentScheduleDoc.definition.kind) return true;
      if (
        change.record.kind !== LiveDoc.definition.kind ||
        change.conversationId === ROOT_CONVERSATION_ID ||
        change.kind !== "change"
      )
        return false;
      const live = change.value as LiveState;
      return !live.run || (live.run.turns === 0 && !live.generation);
    });
    this.#storage = storage;
    this.#maxActiveWorkers =
      options.maxActiveWorkers ?? (() => DEFAULT_PROJECT_LIMITS.maxActiveWorkers);
  }

  protected override async run(): Promise<void> {
    const schedule = await this.harness.snapshot(AgentScheduleDoc, this.context);
    if (!schedule || this.pass.closed) return;
    let active = 0;
    for (const [key, from] of Object.entries(schedule.deliveryFrom)) {
      if (this.pass.closed) return;
      const id = Number(key) as ConversationId;
      const live = await this.harness.snapshot(LiveDoc, id, this.context);
      if (live?.run) active++;
      await settleWorker(this.harness, this.#storage, id, from, live, this.context);
    }
    if (!schedule.items.length) return;
    for (const id of scheduledAgents(schedule)) {
      if (this.pass.closed) return;
      const available = active < this.#maxActiveWorkers();
      const conversation = await this.harness.conversation(id, this.context);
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
