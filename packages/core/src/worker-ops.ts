import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  configure,
  type DocumentReader,
  type Harness,
  LiveDoc,
} from "@earendil-works/pi-durable";
import type { DispatchWorkerRequest, Worker } from "@eevee/protocol";
import { ProjectIndexDoc, ROUTER_MESSAGE_ENTRY_KIND, readProjectIndex, WorkerDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { bindTicketInTx, createTicketInTx, deriveTicketTitle, readTicket } from "./ticket-ops.ts";
import type { WorkerLauncher } from "./worker-launcher.ts";

export const workerIdFor = (conversationId: number): string => `worker-${conversationId}`;

function copyWorker(worker: Worker): Worker {
  return {
    ...worker,
    ...(worker.model === undefined ? {} : { model: { ...worker.model } }),
    ...(worker.failure === undefined ? {} : { failure: { ...worker.failure } }),
    ...(worker.reportRef === undefined ? {} : { reportRef: { ...worker.reportRef } }),
  };
}

export async function readWorker(
  reader: DocumentReader,
  id: string,
  context: Context,
): Promise<Worker> {
  const worker = (await reader.snapshot(WorkerDoc, id, context))?.worker;
  if (worker == null) throw new ProjectError("worker_not_found", `Unknown Worker ${id}.`);
  return copyWorker(worker);
}

export async function listWorkers(
  reader: DocumentReader,
  context: Context,
  ids?: readonly string[],
): Promise<Worker[]> {
  const workerIds = ids ?? (await readProjectIndex(reader, context))?.workerIds ?? [];
  const docs = await Promise.all(workerIds.map((id) => reader.snapshot(WorkerDoc, id, context)));
  return docs.flatMap((doc) => (doc?.worker == null ? [] : [copyWorker(doc.worker)]));
}

export async function dispatchWorker(
  harness: Harness,
  launcher: WorkerLauncher,
  input: DispatchWorkerRequest,
  context: Context,
): Promise<Worker> {
  if (input.prompt.trim() === "")
    throw new ProjectError("invalid_message", "Worker prompt must not be empty.");
  const resume = input.resume;
  const existing = resume === undefined ? undefined : await readWorker(harness, resume, context);
  const profile =
    input.profile ??
    (input.ticketId === undefined
      ? undefined
      : (await readTicket(harness, input.ticketId, context)).profile);
  const plan = await launcher.planStart({
    ...(profile === undefined ? {} : { profile }),
  });
  return harness.commit(async (tx) => {
    const now = Date.now();
    const index = await tx.doc(ProjectIndexDoc);
    const queueSeq = (index.nextWorkerQueueSeq ?? 0) + 1;
    index.nextWorkerQueueSeq = queueSeq;
    if (existing !== undefined) {
      const doc = await tx.doc(WorkerDoc, existing.id, null);
      const worker = doc.worker;
      if (worker === null)
        throw new ProjectError("worker_not_found", `Unknown Worker ${existing.id}.`);
      if (worker.status === "running" || worker.status === "stopping") {
        throw new ProjectError("worker_busy", `Worker ${existing.id} is still ${worker.status}.`);
      }
      const change = profile === undefined ? { cwd: plan.cwd } : plan.agent;
      await configure(tx, worker.conversationId as ConversationId, change);
      if (profile !== undefined) {
        if (plan.profileId !== undefined) worker.profile = plan.profileId;
        if (plan.model !== undefined) worker.model = plan.model;
      }
      worker.cwd = plan.cwd;
      if (input.description !== undefined) worker.description = input.description;
      if (input.ticketId !== undefined) {
        await bindTicketInTx(tx, input.ticketId, worker.id, now);
        worker.ticketId = input.ticketId;
      }
      worker.status = "running";
      worker.updatedAt = now;
      delete worker.failure;
      doc.pendingPrompt = input.prompt;
      doc.pendingPromptFrom = "router";
      doc.queueSeq = queueSeq;
      return copyWorker(worker);
    }

    const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
    const id = workerIdFor(conversation.id);
    const ticket =
      input.ticketId === undefined
        ? await createTicketInTx(
            tx,
            {
              title: deriveTicketTitle(input.prompt, input.description),
              body: input.prompt,
              workerId: id,
            },
            now,
          )
        : await bindTicketInTx(tx, input.ticketId, id, now);
    const doc = await tx.doc(WorkerDoc, id, null);
    const worker: Worker = {
      id,
      conversationId: conversation.id,
      ticketId: ticket.id,
      ...(input.description === undefined
        ? { description: ticket.title }
        : { description: input.description }),
      status: "running",
      cwd: plan.cwd,
      ...(plan.profileId === undefined ? {} : { profile: plan.profileId }),
      ...(plan.model === undefined ? {} : { model: plan.model }),
      createdAt: now,
      updatedAt: now,
    };
    await configure(tx, conversation.id, plan.agent);
    doc.worker = worker;
    doc.pendingPrompt = input.prompt;
    doc.pendingPromptFrom = "router";
    doc.queueSeq = queueSeq;
    index.workerIds.push(id);
    return copyWorker(worker);
  }, context);
}

export async function messageWorker(
  harness: Harness,
  id: string,
  content: string,
  context: Context,
  options?: { readonly from?: "router" },
): Promise<Worker> {
  if (content.trim() === "") {
    throw new ProjectError("invalid_message", "Worker message must not be empty.");
  }
  const existing = await readWorker(harness, id, context);
  const conversation = await harness.conversation(
    existing.conversationId as ConversationId,
    context,
  );
  if (conversation === undefined) {
    throw new ProjectError("worker_not_found", `Worker ${id} has no conversation.`);
  }
  return harness.commit(async (tx) => {
    const doc = await tx.doc(WorkerDoc, id, null);
    const worker = doc.worker;
    if (worker === null) throw new ProjectError("worker_not_found", `Unknown Worker ${id}.`);
    if (worker.status === "stopping") {
      throw new ProjectError("worker_busy", `Worker ${id} is stopping.`);
    }
    const now = Date.now();
    const live = await tx.doc(LiveDoc, conversation.id);
    if (worker.status === "running") {
      if (live.run !== undefined) {
        await conversation.admit(tx, {
          type: "input",
          content,
          whenBusy: "steer",
          ...(options?.from === "router"
            ? { entry: { kind: ROUTER_MESSAGE_ENTRY_KIND, data: { from: "router" } } }
            : {}),
        });
      } else if (doc.pendingPrompt !== undefined) {
        doc.pendingPrompt = `${doc.pendingPrompt}\n\n${content}`;
        if (options?.from !== "router") delete doc.pendingPromptFrom;
      } else {
        doc.pendingPrompt = content;
        if (options?.from === "router") doc.pendingPromptFrom = "router";
        else delete doc.pendingPromptFrom;
        const index = await tx.doc(ProjectIndexDoc);
        doc.queueSeq = index.nextWorkerQueueSeq = (index.nextWorkerQueueSeq ?? 0) + 1;
      }
      worker.updatedAt = now;
      return copyWorker(worker);
    }
    worker.status = "running";
    worker.updatedAt = now;
    delete worker.failure;
    doc.pendingPrompt = content;
    if (options?.from === "router") doc.pendingPromptFrom = "router";
    else delete doc.pendingPromptFrom;
    const index = await tx.doc(ProjectIndexDoc);
    doc.queueSeq = index.nextWorkerQueueSeq = (index.nextWorkerQueueSeq ?? 0) + 1;
    return copyWorker(worker);
  }, context);
}

export async function stopWorker(harness: Harness, id: string, context: Context): Promise<Worker> {
  return harness.commit(async (tx) => {
    const doc = await tx.doc(WorkerDoc, id, null);
    const worker = doc.worker;
    if (worker === null) throw new ProjectError("worker_not_found", `Unknown Worker ${id}.`);
    if (worker.status === "running") {
      worker.status = doc.pendingPrompt === undefined ? "stopping" : "stopped";
      worker.updatedAt = Date.now();
      delete doc.pendingPrompt;
      delete doc.queueSeq;
    }
    return copyWorker(worker);
  }, context);
}
