import { Check, CircleAlert, Copy, LoaderCircle, X } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";
import { appUpdate, dismissAppUpdate, watchAppUpdate } from "./app-update.ts";
import { isOffline, watchConnection } from "./connection.ts";
import { useCopyText } from "./copy-text.ts";
import { type Problem, problemText } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";

type ToastAction = { label: LocaleKey; run: () => void };
type ToastOptions = { tone?: "error"; action?: ToastAction };
type Toast = ToastOptions & { id: number; key: LocaleKey; message?: string | Problem };

const NOTICE_MS = 3500;
const LASTING_MS = 8000;

const listeners = new Set<() => void>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();
let toasts: Toast[] = [];
let nextId = 0;
let held = false;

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
  if (!toasts.length) held = false;
  for (const listener of listeners) listener();
}

function schedule({ id, tone, action }: Toast) {
  clearTimeout(timers.get(id));
  if (held) return;
  timers.set(
    id,
    setTimeout(() => dismiss(id), tone || action ? LASTING_MS : NOTICE_MS),
  );
}

function hold(next: boolean) {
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
  if (same) dismiss(same.id);
  if (toasts.length === 4 && toasts[0]) dismiss(toasts[0].id);
  const toast: Toast = { id: ++nextId, key, message, tone, action };
  toasts = [...toasts, toast];
  schedule(toast);
  for (const listener of listeners) listener();
}

export function showError(key: LocaleKey, message?: string | Problem) {
  showToast(key, message, { tone: "error" });
}

function CopyCommand({ command }: { command: string }) {
  const { t } = useI18n();
  const { copied, copy } = useCopyText();
  const label = copied ? t("Copied") : t("Copy {command}", { command });
  return (
    <button
      type="button"
      className="icon"
      aria-label={label}
      title={label}
      onClick={() => void copy(command)}
    >
      {copied ? <Check /> : <Copy />}
    </button>
  );
}

export function ToastHost({ inDialog = false }: { inDialog?: boolean }) {
  const items = useSyncExternalStore(subscribe, () => toasts);
  const offline = useSyncExternalStore(watchConnection, isOffline);
  const update = useSyncExternalStore(watchAppUpdate, appUpdate);
  const { t } = useI18n();
  useEffect(() => () => hold(false), []);
  return (
    <div
      className="toast-stack"
      data-in-dialog={inDialog}
      role="log"
      aria-live="polite"
      aria-label={t("Notifications")}
      onPointerEnter={() => hold(true)}
      onPointerLeave={() => hold(false)}
      onFocus={() => hold(true)}
      onBlur={() => hold(false)}
    >
      {offline && (
        <div className="toast connection-toast">
          <div>
            <p>
              <LoaderCircle aria-hidden="true" />
              {t("Eevee isn’t responding. Reconnecting…")}
            </p>
            <p>{t("Everything saved is safe. If this takes long, run ev start in a terminal.")}</p>
          </div>
          <CopyCommand command="ev start" />
        </div>
      )}
      {update === "available" && (
        <div className="toast">
          <span>{t("Eevee was updated. Reload the page to use the new version.")}</span>
          <button type="button" className="toast-action" onClick={() => location.reload()}>
            {t("Reload page")}
          </button>
          <button
            type="button"
            className="icon"
            aria-label={t("Dismiss notification")}
            onClick={dismissAppUpdate}
          >
            <X />
          </button>
        </div>
      )}
      {items.map(({ id, key, message, tone, action }) => (
        <div className="toast" data-tone={tone} key={id}>
          {tone === "error" && <CircleAlert className="toast-mark" aria-hidden="true" />}
          <span>
            {t(key, message === undefined ? undefined : { message: problemText(message, t) })}
          </span>
          {action && (
            <button
              type="button"
              className="toast-action"
              onClick={() => {
                dismiss(id);
                action.run();
              }}
            >
              {t(action.label)}
            </button>
          )}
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
