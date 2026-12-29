import type { StateStore } from "@eevee/genui";

type Slot = {
  value: unknown;
  initial: unknown;
  revision?: string;
  touched: boolean;
};

export type BlockChanges = {
  readonly values: Readonly<Record<string, unknown>>;
  readonly typed: ReadonlySet<string>;
};

export type BlockState = StateStore & {
  version(): number;
  typing(run: () => void): void;
  changes(): BlockChanges;
  reset(): void;
};

const same = (a: unknown, b: unknown) =>
  Object.is(a, b) ||
  (typeof a === "object" && typeof b === "object" && JSON.stringify(a) === JSON.stringify(b));

const UNCHANGED: BlockChanges = { values: {}, typed: new Set() };

export function createBlockState(saved = UNCHANGED): BlockState {
  const slots = new Map<string, Slot>();
  let typed = new Set(saved.typed);
  const listeners = new Set<() => void>();
  let version = 0;
  let batches = 0;
  let changed = false;
  let isTyping = false;

  function notify() {
    changed = false;
    version += 1;
    for (const listener of [...listeners]) listener();
  }

  return {
    version: () => version,
    get: (name) => slots.get(name)?.value,
    set(name, value) {
      const slot = slots.get(name);
      if (slot && Object.is(slot.value, value)) return;
      // Later handlers can derive any new value from a draft, even in a different slot.
      if (isTyping || typed.size) typed.add(name);
      slots.set(name, {
        value,
        initial: slot?.initial,
        revision: slot?.revision,
        touched: !slot || !same(value, slot.initial),
      });
      changed = true;
      if (batches === 0) notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => Object.fromEntries([...slots].map(([name, { value }]) => [name, value])),
    touched: () => [...slots].filter(([, slot]) => slot.touched).map(([name]) => name),
    init(name, revision, compute) {
      const slot = slots.get(name);
      if (slot?.touched && slot.revision === revision) return slot.value;
      const initial = compute();
      const kept = slot
        ? slot.touched && { value: slot.value }
        : Object.hasOwn(saved.values, name) && { value: saved.values[name] };
      const value = kept ? kept.value : initial;
      slots.set(name, { value, initial, revision, touched: Boolean(kept) });
      return value;
    },
    batch(run) {
      batches += 1;
      try {
        run();
      } finally {
        batches -= 1;
        if (batches === 0 && changed) notify();
      }
    },
    typing(run) {
      isTyping = true;
      try {
        run();
      } finally {
        isTyping = false;
      }
    },
    changes: () => ({
      values: Object.fromEntries(
        [...slots].filter(([, slot]) => slot.touched).map(([name, { value }]) => [name, value]),
      ),
      typed,
    }),
    reset() {
      typed = new Set();
      for (const slot of slots.values()) {
        slot.value = slot.initial;
        slot.touched = false;
      }
      notify();
    },
  };
}
