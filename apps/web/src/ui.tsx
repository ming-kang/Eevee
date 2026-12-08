import { X } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef } from "react";
import { useEscapeLayer } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import { ToastHost } from "./toast.tsx";

export function ErrorLine({ message }: { message?: string }) {
  return message ? (
    <p role="alert" className="error">
      {message}
    </p>
  ) : null;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

export function Dialog({
  title,
  onClose,
  children,
  wide = false,
  className = "",
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEscapeLayer(true, onClose);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={`modal ${wide ? "settings-modal" : ""} ${className}`}
      onCancel={onClose}
      aria-labelledby={titleId}
    >
      <header className="bar">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="icon" aria-label={t("Close")} onClick={onClose}>
          <X />
        </button>
      </header>
      <div className="dialog-body">{children}</div>
      <ToastHost inDialog />
    </dialog>
  );
}

export function ConfirmDialog({
  title,
  message,
  confirm,
  onConfirm,
  onClose,
}: {
  title: string;
  message: string;
  confirm: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog title={title} onClose={onClose} className="confirm-dialog">
      <p>{message}</p>
      <div className="dialog-actions">
        <button type="button" className="button" onClick={onClose}>
          {t("Cancel")}
        </button>
        <button type="button" className="button danger" onClick={onConfirm}>
          {confirm}
        </button>
      </div>
    </Dialog>
  );
}
