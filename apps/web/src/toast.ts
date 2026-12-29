import type { Problem } from "./error-messages.ts";
import type { LocaleKey } from "./i18n-core.ts";

type ToastAction = { label: LocaleKey; run: () => void };
type ToastOptions = { tone?: "error"; action?: ToastAction };
type Toast = ToastOptions & { id: number; key: LocaleKey; message?: string | Problem };

export function toastDuration(action?: ToastAction) {
  return action ? 5000 : 3000;
}

const listeners = new Set<() => void>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();
let toasts: Toast[] = [];
let nextId = 0;
let held = false;

export function currentToasts(): readonly Toast[] {
  return toasts;
}

export function watchToasts(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function dismissToast(id: number) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  toasts = toasts.filter((toast) => toast.id !== id);
  if (!toasts.length) held = false;
  for (const listener of listeners) listener();
}

export function runToastAction(id: number) {
  const action = toasts.find((toast) => toast.id === id)?.action;
  if (!action) return;
  dismissToast(id);
  action.run();
}

function schedule({ id, action }: Toast) {
  clearTimeout(timers.get(id));
  if (held) return;
  timers.set(
    id,
    setTimeout(() => dismissToast(id), toastDuration(action)),
  );
}

export function holdToasts(next: boolean) {
  if (held === next) return;
  held = next;
  for (const toast of toasts) {
    if (held) clearTimeout(timers.get(toast.id));
    else schedule(toast);
  }
}

export function showToast(
  key: LocaleKey,
  message?: string | Problem,
  { tone = typeof message === "object" ? "error" : undefined, action }: ToastOptions = {},
) {
  const same = toasts.find((toast) => toast.key === key && toast.message === message);
  if (same && !action) {
    schedule(same);
    return;
  }
  if (same) dismissToast(same.id);
  if (toasts.length === 4 && toasts[0]) dismissToast(toasts[0].id);
  const toast: Toast = { id: ++nextId, key, message, tone, action };
  toasts = [...toasts, toast];
  schedule(toast);
  for (const listener of listeners) listener();
}

export function showError(key: LocaleKey, message?: string | Problem) {
  showToast(key, message, { tone: "error" });
}
