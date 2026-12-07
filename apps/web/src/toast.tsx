import { X } from "lucide-react";
import { useSyncExternalStore } from "react";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";

type Toast = { id: number; key: LocaleKey; message?: string };
const listeners = new Set<() => void>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();
let toasts: Toast[] = [];
let nextId = 0;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function dismiss(id: number) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  toasts = toasts.filter((toast) => toast.id !== id);
  for (const listener of listeners) listener();
}

export function showToast(key: LocaleKey, message?: string) {
  if (toasts.some((toast) => toast.key === key && toast.message === message)) return;
  if (toasts.length === 4 && toasts[0]) dismiss(toasts[0].id);
  const id = ++nextId;
  toasts = [...toasts, { id, key, message }];
  timers.set(
    id,
    setTimeout(() => dismiss(id), 3500),
  );
  for (const listener of listeners) listener();
}

export function ToastHost({ inDialog = false }: { inDialog?: boolean }) {
  const items = useSyncExternalStore(subscribe, () => toasts);
  const { t } = useI18n();
  return (
    <div
      className="toast-stack"
      data-in-dialog={inDialog}
      role="log"
      aria-live="polite"
      aria-label={t("Notifications")}
    >
      {items.map(({ id, key, message }) => (
        <div className="toast" data-error={message !== undefined} key={id}>
          <span>{t(key, message === undefined ? undefined : { message })}</span>
          <button
            type="button"
            className="icon"
            aria-label={t("Dismiss notification")}
            onClick={() => dismiss(id)}
          >
            <X />
          </button>
        </div>
      ))}
    </div>
  );
}
