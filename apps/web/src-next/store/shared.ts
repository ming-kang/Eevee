import type { AgentRef, ProjectId } from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import { useSyncExternalStore } from "react";

export type Connection = "connecting" | "open" | "closed" | "error";
export type StreamStatus = { connection: Connection; error?: unknown };
export type Activity = { active?: boolean };
export type Listener = () => void;

export function agentKey(projectId: ProjectId, owner: AgentRef) {
  return owner.kind === "router"
    ? `${projectId}/router`
    : [projectId, owner.ticketId, owner.workerId].join("/");
}

export abstract class SharedStore<S> {
  #state: S;
  #listeners = new Set<Listener>();
  #controller?: AbortController;
  #release?: ReturnType<typeof setTimeout>;
  #grace: number;

  constructor(initial: S, grace = 0) {
    this.#state = initial;
    this.#grace = grace;
  }

  get retained() {
    return !!this.#controller;
  }
  getSnapshot = () => this.#state;
  subscription(active = true): (listener: Listener) => () => void {
    return active ? this.subscribe : paused;
  }
  protected patch(change: Partial<S>) {
    this.#state = { ...this.#state, ...change };
    for (const listener of this.#listeners) listener();
  }
  protected abstract start(signal: AbortSignal): void;

  subscribe = (notify: Listener) => {
    const listener = () => notify();
    this.#listeners.add(listener);
    clearTimeout(this.#release);
    if (!this.#controller) {
      this.#controller = new AbortController();
      this.start(this.#controller.signal);
    }
    return () => {
      if (!this.#listeners.delete(listener) || this.#listeners.size) return;
      const release = () => {
        this.#controller?.abort();
        this.#controller = undefined;
      };
      if (this.#grace) this.#release = setTimeout(release, this.#grace);
      else release();
    };
  };
}

export class StoreCache<S extends { readonly retained: boolean }> {
  #cache = new Map<string, S>();
  #limit: number;
  constructor(limit: number) {
    this.#limit = limit;
  }
  get(key: string, create: () => S): S {
    const found = this.#cache.get(key);
    if (found) this.#cache.delete(key);
    const store = found ?? create();
    this.#cache.set(key, store);
    if (this.#cache.size > this.#limit) {
      for (const [id, item] of this.#cache) {
        if (id !== key && !item.retained) this.#cache.delete(id);
        if (this.#cache.size <= this.#limit) break;
      }
    }
    return store;
  }
}

const paused = () => () => {};
export function useShared<S>(store: SharedStore<S>, active = true) {
  return useSyncExternalStore(store.subscription(active), store.getSnapshot);
}

export async function followStream<T>(
  signal: AbortSignal,
  connect: () => AsyncIterable<T>,
  receive: (event: T, first: boolean) => "done" | undefined,
  fail: (error: unknown) => void,
) {
  let delay = 1000;
  while (!signal.aborted) {
    let first = true;
    try {
      for await (const event of connect()) {
        if (signal.aborted || receive(event, first) === "done") return;
        first = false;
      }
      if (!signal.aborted) throw new Error("Stream disconnected");
    } catch (error) {
      if (signal.aborted) return;
      fail(error);
      if (error instanceof EeveeApiError && error.status >= 400 && error.status < 500) return;
    }
    if (signal.aborted) return;
    if (!first) delay = 1000;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(finish, delay);
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      }
      signal.addEventListener("abort", finish, { once: true });
    });
    delay = Math.min(delay * 2, 30_000);
  }
}
