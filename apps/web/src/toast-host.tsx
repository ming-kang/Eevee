import { Check, CircleAlert, Copy, LoaderCircle, X } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";
import { appUpdate, dismissAppUpdate, watchAppUpdate } from "./app-update.ts";
import { isOffline, watchConnection } from "./connection.ts";
import { useCopyText } from "./copy-text.ts";
import { problemText } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import { currentToasts, dismissToast, holdToasts, watchToasts } from "./toast.ts";

function CopyCommand({ command }: { command: string }) {
  const { t } = useI18n();
  const { copied, copy } = useCopyText();
  return (
    <button
      type="button"
      className="toast-command"
      aria-label={copied ? t("Copied") : t("Copy {command}", { command })}
      onClick={() => void copy(command)}
    >
      <code>{command}</code>
      {copied ? <Check /> : <Copy />}
    </button>
  );
}

export function ToastHost({ inDialog = false }: { inDialog?: boolean }) {
  const items = useSyncExternalStore(watchToasts, currentToasts);
  const offline = useSyncExternalStore(watchConnection, isOffline);
  const update = useSyncExternalStore(watchAppUpdate, appUpdate);
  const { t } = useI18n();
  useEffect(() => () => holdToasts(false), []);
  return (
    <div
      className="toast-stack"
      data-in-dialog={inDialog}
      role="log"
      aria-live="polite"
      aria-label={t("Notifications")}
      onPointerEnter={() => holdToasts(true)}
      onPointerLeave={() => holdToasts(false)}
      onFocus={() => holdToasts(true)}
      onBlur={() => holdToasts(false)}
    >
      {offline && (
        <div className="toast connection-toast">
          <LoaderCircle className="toast-mark" aria-hidden="true" />
          <span>{t("Eevee isn’t responding")}</span>
          <CopyCommand command="ev start" />
        </div>
      )}
      {update === "available" && (
        <div className="toast">
          <span>{t("Eevee was updated")}</span>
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
                dismissToast(id);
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
            onClick={() => dismissToast(id)}
          >
            <X />
          </button>
        </div>
      ))}
    </div>
  );
}
