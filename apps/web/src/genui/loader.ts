type Runtime = typeof import("./runtime.ts");

let runtime: Runtime | "failed" | undefined;
let loading: Promise<void> | undefined;
const listeners = new Set<() => void>();

function settle(next: typeof runtime) {
  runtime = next;
  for (const listener of listeners) listener();
}

export const genuiRuntime = () => runtime;

export function subscribeGenui(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function loadGenui(): Promise<void> {
  if (typeof runtime === "object") return Promise.resolve();
  loading ??= import("./runtime.ts")
    .then(settle, () => settle("failed"))
    .finally(() => {
      loading = undefined;
    });
  return loading;
}
