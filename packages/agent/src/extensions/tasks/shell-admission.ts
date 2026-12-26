import type { ConversationId } from "@earendil-works/pi-durable";

type Release = () => void;
type Request = {
  taskId: number;
  conversationId: ConversationId;
  signal: AbortSignal;
  cancel: () => void;
  grant: (release: Release) => void;
};

function limit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : fallback;
}

export class ShellAdmission {
  readonly #maxTotal: number;
  readonly #maxPerConversation: number;
  readonly #waiting = new Set<Request>();
  readonly #running = new Map<ConversationId, number>();
  #total = 0;

  constructor(options: { maxTotal?: number; maxPerConversation?: number } = {}) {
    this.#maxTotal = limit(options.maxTotal, 32);
    this.#maxPerConversation = limit(options.maxPerConversation, 8);
  }

  acquire(
    taskId: number,
    conversationId: ConversationId,
    signal: AbortSignal,
  ): Promise<Release | undefined> {
    if (signal.aborted) return Promise.resolve(undefined);
    const { promise, resolve } = Promise.withResolvers<Release | undefined>();
    const cancel = () => {
      signal.removeEventListener("abort", cancel);
      this.#waiting.delete(request);
      resolve(undefined);
    };
    const request: Request = {
      taskId,
      conversationId,
      signal,
      cancel,
      grant: (release) => {
        signal.removeEventListener("abort", cancel);
        resolve(release);
      },
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) {
      cancel();
      return promise;
    }
    this.#waiting.add(request);
    this.#admitNext();
    return promise;
  }

  #admitNext(): void {
    if (this.#total >= this.#maxTotal) return;
    let next: Request | undefined;
    for (const request of this.#waiting) {
      if (request.signal.aborted) {
        request.cancel();
        continue;
      }
      if (next && next.taskId < request.taskId) continue;
      const count = this.#running.get(request.conversationId) ?? 0;
      if (count < this.#maxPerConversation) next = request;
    }
    if (!next) return;
    this.#waiting.delete(next);
    const owner = next.conversationId;
    this.#running.set(owner, (this.#running.get(owner) ?? 0) + 1);
    this.#total++;
    let released = false;
    next.grant(() => {
      if (released) return;
      released = true;
      const remaining = (this.#running.get(owner) ?? 0) - 1;
      if (remaining > 0) this.#running.set(owner, remaining);
      else this.#running.delete(owner);
      this.#total--;
      this.#admitNext();
    });
  }
}
