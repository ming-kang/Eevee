export interface StateStore {
  get(name: string): unknown;
  set(name: string, value: unknown): void;
  subscribe(listener: () => void): () => void;
  snapshot(): Record<string, unknown>;
  touched(): string[];
  init(name: string, revision: string, compute: () => unknown): unknown;
  batch(run: () => void): void;
}

interface Slot {
  value: unknown;
  revision: string | undefined;
  touched: boolean;
}

export function createStateStore(initial: Record<string, unknown> = {}): StateStore {
  const slots = new Map<string, Slot>();
  const listeners = new Set<() => void>();
  let depth = 0;
  let changed = false;
  for (const [name, value] of Object.entries(initial)) {
    slots.set(name, { value, revision: undefined, touched: false });
  }

  const notify = () => {
    changed = false;
    for (const listener of [...listeners]) listener();
  };

  return {
    get: (name) => slots.get(name)?.value,
    set(name, value) {
      const slot = slots.get(name);
      if (slot && Object.is(slot.value, value)) {
        slot.touched = true;
        return;
      }
      slots.set(name, { value, revision: slot?.revision, touched: true });
      changed = true;
      if (depth === 0) notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot: () => Object.fromEntries([...slots].map(([name, slot]) => [name, slot.value])),
    touched: () => [...slots].filter(([, slot]) => slot.touched).map(([name]) => name),
    init(name, revision, compute) {
      const slot = slots.get(name);
      if (slot && (slot.touched || slot.revision === undefined)) {
        slot.revision ??= revision;
        return slot.value;
      }
      const value = compute();
      slots.set(name, { value, revision, touched: false });
      return value;
    },
    batch(run) {
      depth += 1;
      try {
        run();
      } finally {
        depth -= 1;
        if (depth === 0 && changed) notify();
      }
    },
  };
}
