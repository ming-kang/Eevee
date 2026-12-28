import { X } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
} from "react";
import { useAction } from "./api.ts";
import { createConfirmation } from "./confirmation.ts";
import { type Problem, problemDetail, problemText, ticketBlockerViews } from "./error-messages.ts";
import { useOverlay } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import { ProblemDetails } from "./problem-details.tsx";
import { ToastHost } from "./toast-host.tsx";

export function ErrorLine({ message }: { message?: string | Problem }) {
  const { t } = useI18n();
  const blockerViews = ticketBlockerViews(message, t);
  return message ? (
    <div role="alert" className="error">
      {problemText(message, t)}
      {blockerViews.length > 0 && (
        <ul className="mt-2 grid list-disc gap-1.5 pl-5 text-left">
          {blockerViews.map((blocker) => (
            <li key={blocker.workerId}>
              <span className="font-medium">{blocker.label}</span>
              <ul className="mt-0.5 grid list-disc gap-0.5 pl-4">
                {blocker.items.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
      <ProblemDetails detail={problemDetail(message)} />
    </div>
  ) : null;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

export function Loading({ children }: { children?: ReactNode }) {
  const { t } = useI18n();
  return <p className="empty loading">{children ?? t("Loading…")}</p>;
}

const TEXT_FIELD =
  ':is(input:not([type="checkbox"], [type="radio"], [type="file"]), textarea):enabled:read-write';
const FOCUSABLE = "a[href], button, input, select, textarea, summary, [tabindex]";

function focusFirst(candidates: Iterable<HTMLElement>) {
  for (const element of candidates) {
    element.focus();
    if (document.activeElement === element) return true;
  }
  return false;
}

function focusDialog(dialog: HTMLDialogElement) {
  const marked = dialog.querySelector<HTMLElement>("[data-autofocus]");
  const body = dialog.querySelector<HTMLElement>(".dialog-body");
  if (marked && focusFirst([marked, ...marked.querySelectorAll<HTMLElement>(FOCUSABLE)])) return;
  if (body && focusFirst(body.querySelectorAll<HTMLElement>(TEXT_FIELD))) return;
  if (body && focusFirst(body.querySelectorAll<HTMLElement>(FOCUSABLE))) return;
  dialog.focus();
}

export function useModal(
  ref: RefObject<HTMLDialogElement | null>,
  arrive?: (dialog: HTMLDialogElement) => void,
) {
  const opened = useEffectEvent((dialog: HTMLDialogElement) => arrive?.(dialog));
  useEffect(() => {
    const opener = document.activeElement;
    const dialog = ref.current;
    dialog?.showModal();
    if (dialog) opened(dialog);
    return () => {
      dialog?.close();
      if (document.activeElement === document.body && opener instanceof HTMLElement) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [ref]);
}

export function Dialog({
  title,
  onClose,
  children,
  wide = false,
  busy = false,
  className = "",
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
  busy?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useOverlay(true, onClose);
  useModal(ref, focusDialog);
  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      className={`modal ${wide ? "settings-modal" : ""} ${className}`}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
      aria-labelledby={titleId}
      aria-busy={busy || undefined}
    >
      <header className="bar">
        <h2 id={titleId}>{title}</h2>
        <button
          type="button"
          className="icon"
          aria-label={t("Close")}
          disabled={busy}
          onClick={onClose}
        >
          <X />
        </button>
      </header>
      <div className="dialog-body">{children}</div>
      <ToastHost inDialog />
    </dialog>
  );
}

function preventRepeat(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.repeat && event.key === "Enter") event.preventDefault();
}

export function ConfirmDialog({
  title,
  message,
  confirm,
  cancel,
  onConfirm,
  onClose,
}: {
  title: string;
  message?: ReactNode;
  confirm: string;
  cancel?: string;
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { busy, error, run } = useAction();
  const [gate] = useState(createConfirmation);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const close = () => gate.cancel(onClose);
  function submit() {
    const request = onConfirm();
    if (request) return run(() => request);
  }
  useEffect(() => {
    const button = cancelButton.current;
    if (busy) button?.closest("dialog")?.focus();
    else button?.focus();
  }, [busy]);
  return (
    <Dialog title={title} onClose={close} busy={busy} className="confirm-dialog">
      {message && <p>{message}</p>}
      <ErrorLine message={error} />
      <div className="dialog-actions">
        <button
          type="button"
          className="button"
          ref={cancelButton}
          data-autofocus
          disabled={busy}
          onKeyDown={preventRepeat}
          onClick={close}
        >
          {cancel ?? t("Cancel")}
        </button>
        <button
          type="button"
          className="button danger"
          disabled={busy}
          onKeyDown={preventRepeat}
          onClick={(event) => void gate.submit(event.detail, submit)}
        >
          {confirm}
        </button>
      </div>
    </Dialog>
  );
}
