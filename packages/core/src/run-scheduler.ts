import {
  type ConversationId,
  type Harness,
  LiveDoc,
  type LiveState,
  ROOT_CONVERSATION_ID,
  type Storage,
  type TaskId,
} from "@earendil-works/pi-durable";
import { WorkerId } from "@eevee/protocol";
import { admitInput } from "./agent-input.ts";
import { agentRunFactsOf, pendingQuestionOf } from "./agent-state.ts";
import { type AgentInput, AgentScheduleDoc } from "./docs.ts";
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
      return (
        !live.run ||
        (live.run.turns === 0 && !live.generation) ||
        pendingQuestionOf(live) !== undefined
      );
    });
    this.#storage = storage;
    this.#maxActiveWorkers =
      options.maxActiveWorkers ?? (() => DEFAULT_PROJECT_LIMITS.maxActiveWorkers);
  }

  protected override async run(): Promise<void> {
    const schedule = await this.harness.snapshot(AgentScheduleDoc, this.context);
    if (!schedule || this.pass.closed) return;
    const occupied = new Set<ConversationId>();
    const questions = new Map<TaskId, ConversationId>();
    for (const [key, from] of Object.entries(schedule.deliveryFrom)) {
      if (this.pass.closed) return;
      const id = Number(key) as ConversationId;
      const live = await this.harness.snapshot(LiveDoc, id, this.context);
      const { running, question } = agentRunFactsOf(live);
      if (running) occupied.add(id);
      if (question) questions.set(question.taskId, id);
      await settleWorker(this.harness, this.#storage, id, from, live, this.context);
    }
    if (!schedule.items.length) return;
    if (questions.size) {
      // A signaled tool is runnable before its LiveDoc slot leaves sleep.
      const { tasks } = await this.harness.inspect(this.context);
      for (const { record, state } of tasks) {
        const id = questions.get(record.id);
        if (id === undefined || state.kind === "pending") continue;
        if (record.state.status === "running" && record.state.wake?.reason === "signal") continue;
        occupied.delete(id);
      }
    }
    for (const item of schedule.items) {
      if (this.pass.closed) return;
      const id = item.conversationId;
      const available = occupied.has(id) || occupied.size < this.#maxActiveWorkers();
      const outcome = await this.#admit(item, available);
      if (outcome === "resumed" || outcome === "started") occupied.add(id);
      if (outcome === "started") logOperation("worker.running", { workerId: WorkerId.from(id) });
    }
  }

  async #admit(item: AgentInput, available: boolean) {
    const conversation = await this.harness.conversation(item.conversationId, this.context);
    return this.harness.commit(async (tx) => {
      const { items } = await tx.doc(AgentScheduleDoc);
      const index = items.findIndex(
        (candidate) =>
          candidate.requestId === item.requestId &&
          candidate.conversationId === item.conversationId,
      );
      const pending = items[index];
      if (!pending) return;
      const outcome = conversation
        ? await admitInput(tx, conversation, pending, available ? "start" : "direct")
        : "discarded";
      if (outcome !== "deferred") items.splice(index, 1);
      return outcome;
    }, this.context);
  }
}
