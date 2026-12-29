import { errorDetail } from "../lib/errors.ts";

export type ToastInput = {
  title: string;
  detail?: string;
  tone?: "info" | "success" | "error";
  durationMs?: number;
  action?: { label: string; run(): void };
};
export type Toast = ToastInput & { id: number };
const listeners = new Set<() => void>();
let notifications: readonly Toast[] = [];
let sequence = 0;

function update(items: readonly Toast[]) {
  notifications = items;
  for (const listener of listeners) listener();
}

export const getToasts = () => notifications;
export function subscribeToasts(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function dismissToast(id: number) {
  update(notifications.filter((item) => item.id !== id));
}
export function pushToast(input: ToastInput) {
  const id = ++sequence;
  update([...notifications.slice(-3), { ...input, id }]);
  return id;
}
export function errorToast(title: string, error: unknown) {
  return pushToast({ title, tone: "error", detail: errorDetail(error) });
}
