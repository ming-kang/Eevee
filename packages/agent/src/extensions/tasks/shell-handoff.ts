import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, TaskId } from "@earendil-works/pi-durable";
import type { BackgroundTaskId } from "@eevee/protocol";
import {
  type BackgroundTaskRecord,
  backgroundTaskRecordFromTask,
  durableTaskIdOf,
  getConversationTask,
  isOwnedShellTask,
  type ShellWaiterRef,
  type TaskLogPath,
} from "./docs.ts";

const waiters = new Map<string, ShellWaiter>();

export class ShellWaiter {
  readonly caller: ShellWaiterRef;
  readonly #host: object | undefined;
  readonly #request = Promise.withResolvers<"handoff" | "cancel">();
  readonly #receipt = Promise.withResolvers<boolean>();
  readonly requested = this.#request.promise;
  readonly detached = this.#receipt.promise;
  #output: ((text: string) => void) | undefined;

  constructor(
    toolTaskId: TaskId,
    mode: ShellWaiterRef["mode"],
    output: (text: string) => void,
    host?: object,
  ) {
    this.caller = { toolTaskId, mode, key: randomUUID() };
    this.#host = host;
    this.#output = output;
    waiters.set(this.caller.key, this);
  }

  static find(caller: ShellWaiterRef, host: object | undefined): ShellWaiter | undefined {
    const waiter = waiters.get(caller.key);
    if (waiter && (waiter.#host === undefined || waiter.#host === host)) return waiter;
    return undefined;
  }

  output(text: string): void {
    this.#output?.(text);
  }

  requestHandoff(): Promise<boolean> {
    this.#request.resolve("handoff");
    return this.detached;
  }

  completeHandoff(): void {
    this.#output = undefined;
    this.#receipt.resolve(true);
  }

  close(): void {
    waiters.delete(this.caller.key);
    this.#output = undefined;
    this.#request.resolve("cancel");
    this.#receipt.resolve(false);
  }
}

export async function handoffConversationTask(
  harness: Harness,
  conversationId: ConversationId,
  taskId: BackgroundTaskId,
  context: Context,
  resolveLog?: TaskLogPath,
): Promise<BackgroundTaskRecord | undefined> {
  const id = durableTaskIdOf(taskId);
  const task = await harness.getTask(id, context);
  if (!isOwnedShellTask(task, conversationId, id) || task.abortRequested || task.state.outcome)
    return;
  const { caller } = task.input;
  if (caller?.mode !== "model") return;
  if (task.state.checkpoint.detached) return backgroundTaskRecordFromTask(task, resolveLog);
  const waiter = ShellWaiter.find(caller, harness);
  if (!waiter || !(await waiter.requestHandoff())) return;
  return getConversationTask(harness, conversationId, taskId, context, resolveLog);
}
