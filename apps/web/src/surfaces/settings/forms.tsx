import { deepEqualJson } from "@eevee/protocol";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { client } from "../../lib/client.ts";
import { useQuery } from "../../lib/use-query.ts";
import { Button, Dialog, ErrorBanner, errorToast, pushToast } from "../../ui/index.ts";
import { useLabels } from "./labels.ts";

export function settingsChanged() {
  window.dispatchEvent(new Event("eevee:settings-changed"));
}

export function useSettings(active: boolean) {
  const result = useQuery("settings", active, client.getSettings);
  const refresh = result.refresh;
  useEffect(() => {
    if (!active) return;
    window.addEventListener("eevee:settings-changed", refresh);
    return () => window.removeEventListener("eevee:settings-changed", refresh);
  }, [refresh, active]);
  return result;
}

export function useTask() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const running = useRef(false);
  async function run(task: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await task();
    } catch (error) {
      setError(error);
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  return { busy, error, run, clear: () => setError(undefined) };
}

type Edit<T> = { base: T; value: T; busy: boolean; error?: unknown };

export function createEditor<T>() {
  const pending = new Map<string, Edit<T>>();
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  function warn(event: BeforeUnloadEvent) {
    event.preventDefault();
    event.returnValue = true;
  }
  function publish(key: string, edit?: Edit<T>) {
    if (edit) pending.set(key, edit);
    else pending.delete(key);
    if (pending.size) window.addEventListener("beforeunload", warn);
    else window.removeEventListener("beforeunload", warn);
    for (const listener of listeners) listener();
  }
  return { pending, subscribe, publish };
}

export function useEditor<T>(
  store: ReturnType<typeof createEditor<T>>,
  key: string,
  saved: T,
  refresh: () => void,
  successTitle?: string,
) {
  const { pending, subscribe, publish } = store;
  const t = useLabels();
  const edit = useSyncExternalStore(subscribe, () => pending.get(key));
  const base = edit?.base ?? saved;
  function change(value: T) {
    if (pending.get(key)?.busy) return;
    publish(key, deepEqualJson(value, base) ? undefined : { base, value, busy: false });
  }
  function discard() {
    if (pending.get(key)?.busy) return;
    publish(key);
    refresh();
  }
  async function save(commit: () => Promise<void>) {
    if (!edit || edit.busy || pending.get(key) !== edit) return;
    const saving = { ...edit, busy: true, error: undefined };
    publish(key, saving);
    try {
      await commit();
      if (pending.get(key) !== saving) return;
      publish(key);
      refresh();
      pushToast({ tone: "success", title: successTitle ?? t.saved });
    } catch (error) {
      if (pending.get(key) !== saving) return;
      publish(key, { ...edit, error });
      errorToast(t.saveFailed, error);
    }
  }
  return {
    base,
    value: edit?.value ?? saved,
    busy: !!edit?.busy,
    dirty: !!edit,
    error: edit?.error,
    change,
    discard,
    save,
  };
}

export function Setting({
  label,
  hint,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="st-row">
      <div className="st-label">
        {label}
        {hint && <small>{hint}</small>}
      </div>
      {children}
    </div>
  );
}

export function Confirm({
  title,
  children,
  confirm,
  onClose,
  onConfirm,
  icon,
  busy,
  error,
  disabled,
  danger,
}: {
  title: string;
  confirm: string;
  children: ReactNode;
  onClose: () => void;
  onConfirm: () => void;
  icon?: ReactNode;
  busy?: boolean;
  disabled?: boolean;
  error?: unknown;
  danger?: boolean;
}) {
  const t = useLabels();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const wasBusy = useRef(busy);
  useLayoutEffect(() => {
    const ended = wasBusy.current && !busy;
    wasBusy.current = busy;
    if (ended && document.activeElement === document.body)
      cancelRef.current?.focus({ preventScroll: true });
  }, [busy]);
  return (
    <Dialog
      open
      danger={danger}
      initialFocusRef={cancelRef}
      title={title}
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <>
          <Button ref={cancelRef} variant="outline" disabled={busy} onClick={onClose}>
            {t.cancel}
          </Button>
          <Button
            danger={danger}
            variant="solid"
            loading={busy}
            disabled={disabled}
            onClick={onConfirm}
          >
            {icon}
            {confirm}
          </Button>
        </>
      }
    >
      <div className="st-confirm">
        {children}
        {error != null && <ErrorBanner error={error} />}
      </div>
    </Dialog>
  );
}

export function SaveControls({
  editor,
  onSave,
  disabled,
  saveLabel,
}: {
  editor: { busy: boolean; dirty: boolean; error?: unknown; discard: () => void };
  onSave: () => void;
  disabled?: boolean;
  saveLabel?: string;
}) {
  const [discarding, setDiscarding] = useState(false);
  const t = useLabels();
  return (
    <>
      {editor.error != null && <ErrorBanner title={t.saveFailed} error={editor.error} />}
      <div className="st-actions">
        {editor.dirty && (
          <Button variant="outline" disabled={editor.busy} onClick={() => setDiscarding(true)}>
            {t.discard}
          </Button>
        )}
        <Button
          variant="solid"
          disabled={!editor.dirty || disabled}
          loading={editor.busy}
          onClick={onSave}
        >
          {saveLabel ?? t.save}
        </Button>
      </div>
      {discarding && (
        <Confirm
          title={t.discard}
          confirm={t.discard}
          danger
          onClose={() => setDiscarding(false)}
          onConfirm={() => {
            setDiscarding(false);
            editor.discard();
          }}
        >
          {t.discardNote}
        </Confirm>
      )}
    </>
  );
}
