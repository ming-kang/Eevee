import type { Dreamer, MemoryStore } from "@eevee/memory";
import type { MemoryPulse } from "@eevee/protocol";

export type MemoryPulseListener = (pulse: MemoryPulse) => void;

export function readMemoryPulse(store: MemoryStore, dreamer: Dreamer): MemoryPulse {
  const status = dreamer.status();
  const view = store.activeView();
  return {
    leafCount: store.leafCount(),
    nodeCount: store.nodeCount(),
    pendingLeaves: store.pendingLeaves().length,
    pendingMerges: store.pendingMerges().length,
    ...(view === undefined ? {} : { viewId: view.compactionEntryId }),
    inFlight: status.inFlight,
    retrying: status.retrying,
    failing: status.failing,
  };
}

function fingerprint(pulse: MemoryPulse): string {
  return [
    pulse.leafCount,
    pulse.nodeCount,
    pulse.pendingLeaves,
    pulse.pendingMerges,
    pulse.viewId ?? -1,
    pulse.inFlight,
    pulse.retrying,
    pulse.failing ? 1 : 0,
  ].join(":");
}

/** Fans out the memory store's shape whenever it actually changes. */
export class MemoryPulseFeed {
  readonly #listeners = new Set<MemoryPulseListener>();
  readonly #read: () => MemoryPulse;
  #last: MemoryPulse | undefined;
  #lastPrint: string | undefined;

  constructor(read: () => MemoryPulse) {
    this.#read = read;
  }

  get current(): MemoryPulse {
    if (this.#last === undefined) {
      this.#last = this.#read();
      this.#lastPrint = fingerprint(this.#last);
    }
    return this.#last;
  }

  changed(): void {
    const next = this.#read();
    const print = fingerprint(next);
    if (print === this.#lastPrint) return;
    this.#last = next;
    this.#lastPrint = print;
    for (const listener of [...this.#listeners]) {
      try {
        listener(next);
      } catch {
        // A listener's failure must not stop the others or the Dreamer.
      }
    }
  }

  subscribe(listener: MemoryPulseListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  close(): void {
    this.#listeners.clear();
  }
}
