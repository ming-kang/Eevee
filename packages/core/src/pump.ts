import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  type CommitObservation,
  type ConversationId,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import type { Worker, WorkerReportNoticeData } from "@eevee/protocol";
import { localCalendarDate } from "./date-anchor.ts";
import {
  DATE_ANCHOR_ENTRY_KIND,
  ROUTER_MESSAGE_ENTRY_KIND,
  readProjectIndex,
  WorkerDoc,
  WorkerReportsDoc,
} from "./docs.ts";
import { appendInboxItem } from "./inbox-ops.ts";
import { admitNotice, workerReportContent } from "./notice.ts";
import { DEFAULT_PROJECT_LIMITS } from "./project-config.ts";
import { SerialPass } from "./serial-pass.ts";
import { DELIBERATE_FAILURE_REASONS } from "./views.ts";

const REPORT_WINDOW_MS = 350;
const MAX_REPORTS_PER_NOTICE = 8;

const WATCHED_KINDS = new Set([
  WorkerDoc.definition.kind,
  WorkerReportsDoc.definition.kind,
  LiveDoc.definition.kind,
]);

export class ProjectPump {
  readonly #harness: Harness;
  readonly #context: Context;
  readonly #observation: CommitObservation;
  readonly #pass: SerialPass;
  readonly #maxActiveWorkers: () => number;
  readonly #onActivityChange: (() => void) | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    harness: Harness,
    options: {
      context?: Context;
      onError?: (error: unknown) => void;
      maxActiveWorkers?: () => number;
      onActivityChange?: () => void;
    } = {},
  ) {
    this.#harness = harness;
    this.#context = options.context ?? BACKGROUND_CONTEXT;
    this.#maxActiveWorkers =
      options.maxActiveWorkers ?? (() => DEFAULT_PROJECT_LIMITS.maxActiveWorkers);
    this.#onActivityChange = options.onActivityChange;
    this.#pass = new SerialPass(
      () => this.#run(),
      options.onError === undefined ? {} : { onError: options.onError },
    );
    this.#observation = harness.observeCommits({
      advance: (publication) => {
        if (
          publication.changes.some((change) => {
            if (change.type !== "document" || !WATCHED_KINDS.has(change.record.kind)) return false;
            if (change.record.kind !== LiveDoc.definition.kind) return true;
            if (
              change.record.scope.kind !== "conversation" ||
              change.record.scope.conversationId === ROOT_CONVERSATION_ID
            ) {
              return false;
            }
            return change.kind !== "change" || change.value.run === undefined;
          })
        )
          this.request();
      },
      end: () => undefined,
    });
  }

  request(): void {
    const wasActive = this.active;
    this.#pass.request();
    if (!wasActive && this.active) {
      this.#onActivityChange?.();
      void this.idle().then(() => this.#onActivityChange?.());
    }
  }

  close(): void {
    this.#observation.detach();
    clearTimeout(this.#timer);
    this.#pass.close();
  }

  idle(): Promise<void> {
    return this.#pass.idle();
  }

  get active(): boolean {
    return this.#pass.active;
  }

  async #run(): Promise<void> {
    const index = await readProjectIndex(this.#harness, this.#context);
    const docs = await Promise.all(
      (index?.workerIds ?? []).map((id) => this.#harness.snapshot(WorkerDoc, id, this.#context)),
    );
    const active: Worker[] = [];
    const queued: { worker: Worker; seq: number }[] = [];
    for (const doc of docs) {
      const worker = doc?.worker;
      if (worker == null || (worker.status !== "running" && worker.status !== "stopping")) continue;
      if (worker.status === "running" && doc?.pendingPrompt !== undefined) {
        queued.push({ worker, seq: doc.queueSeq ?? 0 });
      } else {
        active.push(worker);
      }
    }
    await Promise.all(active.map((worker) => this.#advance(worker)));
    let available = Math.max(0, this.#maxActiveWorkers() - active.length);
    let admitted = false;
    for (const { worker } of queued.sort((a, b) => a.seq - b.seq)) {
      if (available === 0) break;
      if (await this.#advance(worker, true)) {
        available--;
        admitted = true;
      }
    }
    await this.#deliverReports(active.length > 0 || admitted);
  }

  async #deliverReports(hasActiveWorkers: boolean): Promise<void> {
    const harness = this.#harness;
    const context = this.#context;
    const state = await harness.snapshot(WorkerReportsDoc, context);
    const first = state?.pending[0];
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (first === undefined) return;
    const delay = first.finishedAt + REPORT_WINDOW_MS - Date.now();
    if (hasActiveWorkers && delay > 0 && (state?.pending.length ?? 0) < MAX_REPORTS_PER_NOTICE) {
      this.#timer = setTimeout(() => this.request(), delay);
      this.#timer.unref();
      return;
    }
    const root = await harness.conversation(ROOT_CONVERSATION_ID, context);
    if (root === undefined) return;
    await harness.commit(async (tx) => {
      const doc = await tx.doc(WorkerReportsDoc);
      const batch = doc.pending.slice(0, MAX_REPORTS_PER_NOTICE);
      const currentFirst = batch[0];
      if (currentFirst === undefined) return;
      const reports = batch.map(
        ({ workerId, ticketId, conversationId, answerEntryId }): WorkerReportNoticeData => ({
          type: "worker_report",
          workerId,
          ...(ticketId === undefined ? {} : { ticketId }),
          conversationId,
          answerEntryId,
        }),
      );
      const content = workerReportContent(
        batch.map(
          ({ workerId, ticketId, content }) =>
            `Worker ${ticketId === undefined ? workerId : `${workerId} (${ticketId})`} finished:\n\n${content}`,
        ),
      );
      const report = reports[0];
      await admitNotice(tx, root, {
        content,
        data:
          reports.length === 1 && report !== undefined
            ? report
            : { type: "worker_reports", reports },
        requestId: `eevee.worker.report:${currentFirst.answerEntryId}`,
      });
      doc.pending.splice(0, batch.length);
    }, context);
  }

  async #advance(worker: Worker, admit = false): Promise<boolean> {
    const context = this.#context;
    const harness = this.#harness;
    const conversation = await harness.conversation(
      worker.conversationId as ConversationId,
      context,
    );
    if (conversation === undefined) return false;
    if (worker.status === "stopping") {
      await conversation.abort(context, { background: true });
      await harness.commit(async (tx) => {
        const { worker: current } = await tx.doc(WorkerDoc, worker.id, null);
        if (current?.status !== "stopping") return;
        current.status = "stopped";
        current.updatedAt = Date.now();
      }, context);
      return false;
    }
    if (!admit) {
      const liveSnapshot = await harness.snapshot(LiveDoc, conversation.id, context);
      if (liveSnapshot?.run !== undefined || liveSnapshot?.runFailure === undefined) return false;
    } else {
      const needsDateAnchor = await harness.commit(async (tx) => {
        const doc = await tx.doc(WorkerDoc, worker.id, null);
        if (doc.worker?.status !== "running" || doc.pendingPrompt === undefined) {
          return false;
        }
        const live = await tx.doc(LiveDoc, conversation.id);
        if (live.run !== undefined || doc.today !== undefined) return false;
        const { date, weekday, timeZone } = localCalendarDate();
        doc.today = date;
        await conversation.admit(tx, {
          type: "write",
          entry: {
            kind: DATE_ANCHOR_ENTRY_KIND,
            model: [
              { role: "user", content: `Today: ${date} (${timeZone})`, timestamp: Date.now() },
            ],
            data: { date, timeZone, ...(weekday === undefined ? {} : { weekday }) },
          },
        });
        return true;
      }, context);
      void needsDateAnchor;
    }
    return harness.commit(async (tx) => {
      const doc = await tx.doc(WorkerDoc, worker.id, null);
      const current = doc.worker;
      if (current?.status !== "running") return false;
      const live = await tx.doc(LiveDoc, conversation.id);
      if (live.run !== undefined) return false;
      if (doc.pendingPrompt !== undefined) {
        if (!admit) return false;
        const content = doc.pendingPrompt;
        await conversation.admit(tx, {
          type: "input",
          content,
          ...(doc.pendingPromptFrom === "router"
            ? { entry: { kind: ROUTER_MESSAGE_ENTRY_KIND, data: { from: "router" } } }
            : {}),
        });
        delete doc.pendingPrompt;
        delete doc.pendingPromptFrom;
        delete doc.queueSeq;
        return true;
      }
      const failure = live.runFailure;
      if (failure === undefined) return false;
      current.updatedAt = Date.now();
      if (DELIBERATE_FAILURE_REASONS.has(failure.reason)) {
        current.status = "stopped";
        return false;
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
      return false;
    }, context);
  }
}
