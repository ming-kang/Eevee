import type { ProjectId } from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { pickLabel, useLocale } from "../../i18n.ts";
import { MarkEditor } from "./MarkEditor.tsx";
import { type Feedback, MarkFeedback } from "./MarkFeedback.tsx";
import { writeMark } from "./mark-data.ts";
import { type MarkValue, sameMark } from "./marks.ts";

type Place = { entryId: number; trigger: HTMLElement; scroll: HTMLElement | null; top: number };
type Editing = { place: Place; base: MarkValue };
type Draft = { base: MarkValue; value: MarkValue };
const drafts = new Map<string, Draft>();

type Panel = {
  editing?: Editing;
  begin: (place: Place, value: MarkValue) => void;
  close: () => void;
  notify: (next: Feedback) => void;
  follow: (id: number) => void;
};
const Context = createContext<Panel | null>(null);
export function useMarkPanel() {
  const state = useContext(Context);
  if (!state) throw new Error("Missing mark panel");
  return state;
}
export function placeAt(entryId: number, trigger: HTMLElement): Place {
  const scroll =
    trigger.closest<HTMLElement>(".hs-scroll,.ct-scroll") ??
    trigger.closest(".hs-context")?.querySelector<HTMLElement>(".hs-scroll") ??
    null;
  const button =
    trigger
      .closest("[data-mark-entry]")
      ?.querySelector<HTMLElement>(`[data-mark-id="${entryId}"]`) ??
    trigger.closest(".hs-context")?.querySelector<HTMLElement>(`[data-mark-id="${entryId}"]`);
  return { entryId, trigger: button ?? trigger, scroll, top: scroll?.scrollTop ?? 0 };
}
function restore({ trigger, scroll, top, entryId }: Place, waitForRow = false) {
  if (!scroll?.isConnected) return;
  const container = scroll;
  const controller = new AbortController();
  function stop() {
    controller.abort();
  }
  function attempt() {
    if (controller.signal.aborted || !container.clientHeight) return;
    const node = trigger.isConnected
      ? trigger
      : container.querySelector<HTMLElement>(`[data-mark-id="${entryId}"]`);
    if (waitForRow && !node) return;
    const focused = document.activeElement;
    if (
      focused === document.body ||
      focused === container ||
      focused?.closest(".hs-mark-feedback,.hs-mark-editor")
    ) {
      container.scrollTop = top;
      (node ?? container).focus({ preventScroll: true });
    }
    stop();
  }
  if (waitForRow) {
    const observer = new MutationObserver(attempt);
    observer.observe(container, { childList: true, subtree: true });
    const timer = window.setTimeout(stop, 1500);
    controller.signal.addEventListener("abort", () => {
      observer.disconnect();
      window.clearTimeout(timer);
    });
    for (const type of ["pointerdown", "wheel", "keydown"])
      document.addEventListener(type, stop, { signal: controller.signal, capture: true });
  }
  requestAnimationFrame(attempt);
}

export function MarkPanel({
  children,
  follow,
  active = true,
}: {
  children: ReactNode;
  follow: (entryId: number) => void;
  active?: boolean;
}) {
  const [editing, setEditing] = useState<Editing>();
  const [notice, setNotice] = useState<Feedback & { id: number }>();
  const serial = useRef(0);
  function notify(next: Feedback) {
    setNotice({ ...next, id: ++serial.current });
  }
  const closeNotice = useCallback(() => setNotice(undefined), []);
  function begin(place: Place, base: MarkValue) {
    if (!place.trigger.isConnected) return;
    closeNotice();
    setEditing({ place, base });
  }
  return (
    <Context.Provider
      value={{ editing, begin, close: () => setEditing(undefined), notify, follow }}
    >
      {children}
      {active && notice && <MarkFeedback key={notice.id} notice={notice} close={closeNotice} />}
    </Context.Provider>
  );
}

export function useUndo(projectId: ProjectId) {
  const { notify } = useMarkPanel();
  const locale = useLocale();
  return (place: Place, expected: MarkValue | null, previous: MarkValue | null) => {
    const undo = async () => {
      try {
        const result = await writeMark(projectId, place.entryId, expected, previous);
        if (!result) return;
        notify({
          text: previous
            ? pickLabel(locale, "已恢复标记", "Mark restored")
            : pickLabel(locale, "已撤销标记", "Mark undone"),
        });
        if (previous) restore(place, true);
      } catch (error) {
        const conflict = isApiError(error, "revision_conflict");
        notify({
          text: conflict
            ? pickLabel(locale, "标记已更改，未覆盖", "Mark changed. Nothing overwritten.")
            : pickLabel(locale, "撤销失败", "Undo failed"),
          failed: true,
          undo: conflict ? undefined : undo,
        });
      }
    };
    return undo;
  };
}

export function MarkSlot({ projectId, entryId }: { projectId: ProjectId; entryId: number }) {
  const { editing } = useMarkPanel();
  return editing?.place.entryId === entryId ? (
    <DraftEditor key={entryId} projectId={projectId} editing={editing} />
  ) : null;
}

function DraftEditor({ projectId, editing }: { projectId: ProjectId; editing: Editing }) {
  const { place } = editing;
  const { entryId } = place;
  const key = `${projectId}:${entryId}`;
  const { close, begin, notify } = useMarkPanel();
  const locale = useLocale();
  const undo = useUndo(projectId);
  const [draft, setDraft] = useState<Draft>(
    () => drafts.get(key) ?? { base: editing.base, value: editing.base },
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const pending = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  function update(value: MarkValue) {
    const next = { base: draft.base, value };
    setDraft(next);
    if (sameMark(draft.base, value)) drafts.delete(key);
    else drafts.set(key, next);
  }
  function exit(park: boolean) {
    if (pending.current) return;
    if (!park) drafts.delete(key);
    else if (drafts.has(key))
      notify({
        text: pickLabel(locale, "草稿已保留", "Draft kept"),
        edit: () => begin(place, draft.base),
      });
    close();
    restore(place);
  }
  async function commit(remove: boolean) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const next = remove ? null : draft.value;
      const marks = await writeMark(projectId, entryId, draft.base, next);
      if (!marks) return;
      if (drafts.get(key) === draft) drafts.delete(key);
      if (!mounted.current) return;
      close();
      restore(place);
      notify({
        text: remove
          ? pickLabel(locale, "已移除我的标记", "Your mark removed")
          : pickLabel(locale, "笔记已保存", "Note saved"),
        undo: remove ? undo(place, null, draft.base) : undefined,
      });
    } catch (error) {
      setError(
        isApiError(error, "revision_conflict")
          ? pickLabel(
              locale,
              "标记已更改。请保留新笔记内容，取消后重新打开。",
              "This mark changed. Copy your draft, cancel and reopen the mark.",
            )
          : error,
      );
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <MarkEditor
      projectId={projectId}
      entryId={entryId}
      value={draft.value}
      onChange={update}
      onSave={() => void commit(false)}
      onRemove={() => void commit(true)}
      onCancel={() => exit(false)}
      onPark={() => exit(true)}
      busy={busy}
      error={error}
    />
  );
}
