import { TicketId } from "@eevee/protocol";
import { Plus } from "lucide-react";
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { SelectionPreview } from "../annotations/SelectionPreview.tsx";
import { useAction } from "../lib/workbench-actions.ts";
import { FilePicker } from "../path-picker/PathPicker.tsx";
import { useAgent } from "../store/agent-store.ts";
import type { ComposerProps } from "../surfaces/contracts.ts";
import { IconButton, pushToast } from "../ui/index.ts";
import { BackLayer } from "./BackLayer.tsx";
import { Clips } from "./Clips.tsx";
import { quoteLinks } from "./completion-model.ts";
import { hasContent, isLongPaste, readyFile } from "./draft-model.ts";
import { draftStore } from "./draft-store.ts";
import {
  applyTextEdit,
  composing,
  enterAction,
  recall,
  rememberSelection,
  restoreSelection,
} from "./input-model.ts";
import { useLabels } from "./labels.ts";
import { Mentions } from "./Mentions.tsx";
import { Primary } from "./Primary.tsx";
import { useQueue } from "./Queue.tsx";
import { readSendShortcut } from "./send-shortcut.ts";
import { useCompletions } from "./use-completions.tsx";
import { useLayout } from "./use-layout.ts";
import { useSend } from "./use-send.tsx";
import { useUploads } from "./use-uploads.ts";
import "./composer.css";

export function Composer(props: ComposerProps & { spirit?: ReactNode }): ReactNode {
  return <Dock key={props.projectId} {...props} />;
}

function Dock({ projectId, active, spirit }: ComposerProps & { spirit?: ReactNode }) {
  const t = useLabels();
  const store = draftStore(projectId);
  const { draft, loading, focus } = useSyncExternalStore(store.subscribe, store.snapshot);
  const { text } = draft;
  const area = useRef<HTMLTextAreaElement>(null);
  const [local, setLocal] = useState<string>();
  const [drag, setDrag] = useState(false);
  const [history, setHistory] = useState<{ at: number; text: string }>();
  const ime = useRef(false);
  const ended = useRef(0);
  const disabled = !active || !!loading;
  const { view, live, connection } = useAgent(projectId, { kind: "router" }, { active });
  const queue = useQueue(projectId, active, store, view, connection === "open", area);
  const send = useSend(projectId, active, store, queue, live);
  const completions = useCompletions(projectId, store, active);
  const uploads = useUploads(projectId, store);
  const extras = !!(draft.attachments.length || draft.pastes.length);
  const { probe, expanded } = useLayout(area, text, extras, active);
  useAction("focus-composer", () => store.focus(true));
  useLayoutEffect(() => {
    const node = area.current;
    if (disabled || !node) return;
    restoreSelection(store.snapshot().draft, node);
    return () => rememberSelection(store.snapshot().draft, node);
  }, [disabled, store]);
  useLayoutEffect(() => {
    if (!disabled && focus && area.current) {
      restoreSelection(draft, area.current, true);
      store.focus(false);
    }
  }, [disabled, focus, store, draft]);
  function insert(value: string) {
    const node = area.current;
    if (!node || disabled) return;
    const start = text.slice(0, node.selectionStart) + value;
    applyTextEdit(store, { text: start + text.slice(node.selectionEnd), cursor: start.length });
    completions.close();
  }
  function paste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (disabled) return;
    const value = event.clipboardData.getData("text/plain");
    const files = Array.from(event.clipboardData.files);
    if (files.length) {
      if (
        value
          .split(/\r\n?|\n/)
          .every(
            (line) =>
              !line.trim() ||
              files.some((file) => line === file.name || line.endsWith(`/${file.name}`)),
          )
      ) {
        event.preventDefault();
        completions.close();
        uploads.attach(files);
        return;
      }
      pushToast({
        title: t.textOnly,
        action: { label: t.attachAlso, run: () => uploads.attach(files) },
      });
    }
    const pasted = quoteLinks(value, projectId, location.origin);
    if (isLongPaste(pasted)) {
      event.preventDefault();
      completions.close();
      store.change((draft) => {
        let n = draft.pastes.length + 1;
        while (draft.pastes.some((item) => item.name === `${t.paste} ${n}`)) n++;
        return {
          ...draft,
          pastes: [
            ...draft.pastes,
            { localId: crypto.randomUUID(), name: `${t.paste} ${n}`, text: pasted },
          ],
        };
      });
    } else if (pasted !== value) {
      event.preventDefault();
      insert(pasted);
    }
  }
  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (disabled || composing(event.nativeEvent, ime.current)) return;
    const justEnded = performance.now() - ended.current < 500 && ended.current > 0;
    ended.current = 0;
    if (event.key === "Enter" && justEnded) {
      event.preventDefault();
      return;
    }
    const mod =
      event.key === "Enter" &&
      (readSendShortcut() === "mod_enter" || matchMedia("(pointer: coarse)").matches);
    if (completions.handle(event, mod)) return;
    if (event.key === "Escape" && send.leave) {
      event.preventDefault();
      event.stopPropagation();
      send.leave();
      return;
    }
    if (event.key === "Enter") {
      const action = enterAction(event, mod);
      if (action === "newline") {
        if (event.shiftKey && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          insert("\n");
        }
        return;
      }
      event.preventDefault();
      if (!event.repeat) send.submit(action);
      return;
    }
    if (
      event.shiftKey ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      !["ArrowUp", "ArrowDown"].includes(event.key)
    )
      return;
    const node = event.currentTarget;
    if (
      node.selectionStart !== node.selectionEnd ||
      (node.selectionStart !== 0 && node.selectionStart !== text.length) ||
      extras ||
      draft.returned ||
      draft.annotations.length ||
      (!text && hasContent(draft))
    )
      return;
    const previous = history?.text === text ? history.at : undefined;
    if (previous === undefined && (text || event.key === "ArrowDown")) return;
    const messages = recall(view?.entries ?? []);
    const at = (previous ?? messages.length) + (event.key === "ArrowUp" ? -1 : 1);
    if (at < 0 || at > messages.length) return;
    event.preventDefault();
    const value = messages[at] ?? "";
    setHistory({ at, text: value });
    store.change((draft) => ({ ...draft, text: value }));
    store.focus(true);
  }
  const ticketType = "application/x-eevee-ticket";
  return (
    <form
      className="cmp-root"
      aria-label={t.input}
      onSubmit={(event) => event.preventDefault()}
      onDragOver={(event) => {
        if (
          disabled ||
          !event.dataTransfer.types.some((type) => type === "Files" || type === ticketType)
        )
          return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setDrag(true);
      }}
      onDragLeave={(event) => {
        if (
          !(
            event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)
          )
        )
          setDrag(false);
      }}
      onDrop={(event) => {
        setDrag(false);
        if (disabled) return;
        const ticket = event.dataTransfer.getData(ticketType);
        if (TicketId.is(ticket)) {
          event.preventDefault();
          insert(`@${ticket} `);
        } else if (event.dataTransfer.files.length) {
          event.preventDefault();
          uploads.attach(Array.from(event.dataTransfer.files));
          area.current?.focus();
        }
      }}
    >
      <div className="cmp-notices">
        {queue.notice}
        {send.notices}
        <SelectionPreview projectId={projectId} area={area} />
      </div>
      <div className="cmp-dock" data-menu={completions.menu ? true : undefined}>
        {completions.menu}
        {spirit}
        <BackLayer
          key={draft.returned?.id ?? "draft"}
          projectId={projectId}
          queue={queue}
          store={store}
        />
        <div
          className="cmp-box"
          data-expanded={expanded}
          data-over={drag}
          data-touch={send.touch ? "true" : undefined}
        >
          <IconButton
            className="cmp-add"
            disabled={disabled}
            aria-label={t.local}
            title={t.local}
            onClick={() => setLocal("")}
          >
            <Plus size={20} strokeWidth={1.65} />
          </IconButton>
          <div className="cmp-measure" ref={probe} aria-hidden="true">
            {text.length < 1000 ? text : "\n\n"}
          </div>
          <Mentions area={area} text={text} />
          <textarea
            className="cmp-text"
            ref={area}
            name="routerMessage"
            aria-label={t.input}
            placeholder={loading ? t.loading : send.running ? t.running : t.input}
            rows={1}
            disabled={disabled}
            value={text}
            {...completions.attrs}
            onBlur={completions.close}
            onPaste={paste}
            onKeyDown={keyDown}
            onChange={(event) => {
              const node = event.currentTarget;
              const next = node.value;
              store.change((draft) => ({ ...draft, text: next }));
              setHistory(undefined);
              if (!ime.current) completions.update(next, node.selectionStart);
            }}
            onSelect={(event) => {
              const node = event.currentTarget;
              if (!completions.menu || ime.current) return;
              if (node.selectionStart !== node.selectionEnd) completions.close();
              else completions.update(node.value, node.selectionStart);
            }}
            onCompositionStart={() => {
              ime.current = true;
              completions.close();
            }}
            onCompositionEnd={(event) => {
              ime.current = false;
              if (/Apple/.test(navigator.vendor)) ended.current = performance.now();
              completions.update(event.currentTarget.value, event.currentTarget.selectionStart);
            }}
          />
          <Clips store={store} projectId={projectId} uploads={uploads} reference={setLocal} />
          {send.touch}
          <Primary
            projectId={projectId}
            active={active}
            view={view}
            busy={send.busy}
            label={send.buttonLabel}
            disabled={send.disabled}
            stop={send.stop}
            onClick={() => (send.stop ? void queue.stop() : send.submit())}
          />
          {drag && <span className="cmp-drop">{t.drop}</span>}
        </div>
      </div>
      {active && local !== undefined && (
        <FilePicker
          onClose={() => setLocal(undefined)}
          onSelect={(files) => {
            store.change((draft) => ({
              ...draft,
              attachments: [
                ...draft.attachments.filter((a) => a.localId !== local),
                ...files.map((file) => readyFile(file)),
              ],
            }));
            setLocal(undefined);
            store.focus(true);
          }}
        />
      )}
    </form>
  );
}
