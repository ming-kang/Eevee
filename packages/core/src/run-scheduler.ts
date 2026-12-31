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
import { AgentScheduleDoc, WorkerRunDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { logOperation } from "./operational-log.ts";
import { DEFAULT_PROJECT_LIMITS, type ProjectConfig } from "./project-config.ts";
import { deliverReadyBatch } from "./reply-batches.ts";
import { PROJECT_BASE } from "./router-files.ts";
import { DocumentPass, type DurablePassOptions } from "./serial-pass.ts";
import { workerDirectory } from "./worker-directory.ts";
import { failWorkerActivation, settleWorker } from "./worker-report.ts";

type DirectoryCheck = {
  config: ProjectConfig;
  result?: { cwd: string } | { error: unknown };
};

export class RunScheduler extends DocumentPass {
  readonly #directories = new Map<ConversationId, DirectoryCheck>();
  readonly #maxActiveWorkers: () => number;
  readonly #storage: Storage;
  readonly #compaction: CompactionPressureDeps;
  readonly #config?: () => ProjectConfig;

  constructor(
    harness: Harness,
    storage: Storage,
    options: DurablePassOptions & {
      maxActiveWorkers?: () => number;
      config?: () => ProjectConfig;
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
    this.#compaction = options.compaction;
    this.#config = options.config;
    this.#maxActiveWorkers =
      options.maxActiveWorkers ?? (() => DEFAULT_PROJECT_LIMITS.maxActiveWorkers);
  }

  async #prepareDirectory(id: ConversationId) {
    if (!this.#config || id === ROOT_CONVERSATION_ID) return;
    const base = (await this.harness.snapshot(WorkerRunDoc, id, this.context))?.worker?.cwd;
    if (!base || base === PROJECT_BASE) return;
    const config = this.#config();
    const check = this.#directories.get(id);
    if (check?.config === config) return check;
    const next: DirectoryCheck = { config };
    this.#directories.set(id, next);
    void workerDirectory(config, base)
      .then(
        (cwd) => {
          next.result = { cwd };
        },
        (error: unknown) => {
          next.result = { error };
        },
      )
      .then(() => this.request());
    return next;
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
    if (schedule.batches?.some((batch) => !batch.waiting.length && batch.replies.length)) {
      const root = await this.harness.conversation(ROOT_CONVERSATION_ID, this.context);
      if (root) await this.harness.commit((tx) => deliverReadyBatch(tx, root), this.context);
    }
    const scheduled = scheduledAgents(schedule);
    for (const id of this.#directories.keys()) if (!scheduled.has(id)) this.#directories.delete(id);
    for (const id of scheduled) {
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
      const directory = available && conversation ? await this.#prepareDirectory(id) : undefined;
      if (directory && !directory.result) continue;
      this.#directories.delete(id);
      const location = directory?.result;
      const error = location && "error" in location ? location.error : undefined;
      if (location && "error" in location && !(error instanceof ProjectError)) throw error;
      const root = error
        ? await this.harness.conversation(ROOT_CONVERSATION_ID, this.context)
        : undefined;
      if (error && !root) throw new Error("Router conversation is unavailable");
      if (this.pass.closed) return;
      const started = await this.harness.commit(async (tx) => {
        if (directory && directory.config !== this.#config?.()) {
          this.request();
          return false;
        }
        const cwd = location && "cwd" in location ? location.cwd : undefined;
        return activateInput(
          tx,
          id,
          conversation,
          available,
          error instanceof ProjectError && root
            ? (tx, request) => failWorkerActivation(tx, root, id, error.message, request)
            : cwd,
        );
      }, this.context);
      if (started) {
        active++;
        logOperation("worker.running", { workerId: WorkerId.from(id) });
      }
    }
  }
}
