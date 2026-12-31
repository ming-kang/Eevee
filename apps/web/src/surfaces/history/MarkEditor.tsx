import { MARK_REFERENCE_LIMIT, MARK_TEXT_LIMIT, type ProjectId } from "@eevee/protocol";
import { Bookmark, Check, Link2, Plus, Search, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { composing } from "../../composer/input-model.ts";
import { useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import { useQuery } from "../../lib/use-query.ts";
import { Button, ErrorBanner, IconButton, Spinner } from "../../ui/index.ts";
import { MarkedText, PageButton } from "./Content.tsx";
import { termsOf } from "./history.ts";
import { useLabels } from "./labels.ts";
import { MarkLinks } from "./MarkLinks.tsx";
import { editorShortcut, linkCandidates, linkPreview, referenceId } from "./mark-editor.ts";
import { type MarkValue, toggleLink } from "./marks.ts";
import { useTree } from "./use-tree.ts";
import "./mark-editor.css";

const labels = {
  "zh-CN": {
    note: "我的笔记",
    placeholder: "记下以后要找的关键词…",
    remove: "移除标记",
    link: "关联消息",
    search: "搜索想关联的消息",
    close: "结束选择",
    cancel: "取消",
    save: "保存",
    failed: "未能更新标记",
  },
  en: {
    note: "My note",
    placeholder: "Keywords to find this later…",
    remove: "Remove mark",
    link: "Link message",
    search: "Search messages to link",
    close: "Close message search",
    cancel: "Cancel",
    save: "Save",
    failed: "Could not update mark",
  },
};

type Props = {
  projectId: ProjectId;
  entryId: number;
  value: MarkValue;
  onChange: (next: MarkValue) => void;
  onSave: () => void;
  onCancel: () => void;
  onPark: () => void;
  onRemove: () => void;
  busy: boolean;
  error?: unknown;
};

type ChoiceProps = Pick<Props, "projectId" | "entryId" | "busy"> & {
  ids: number[];
  toggle: (id: number) => void;
};

function Choices({
  projectId,
  entryId,
  busy,
  ids,
  toggle,
  query,
}: ChoiceProps & { query: string }) {
  const locale = useLocale();
  const t = useLabels();
  const exact = referenceId(query);
  const tree = useTree(
    projectId,
    { mode: "messages", query: query || undefined, limit: 20 },
    !exact,
    "list",
  );
  const lookup = useQuery(`${projectId}:${exact}`, exact !== undefined, (signal) =>
    client.lookupRouterMessages(projectId, { entryIds: [Number(exact)] }, signal),
  );
  if (lookup.error !== undefined)
    return <ErrorBanner error={lookup.error} onRetry={lookup.refresh} />;
  if (tree.failure && !tree.failure.request.direction)
    return <ErrorBanner error={tree.failure.error} onRetry={tree.retry} />;
  const rows = exact ? lookup.data?.rows : tree.page?.rows;
  if (!rows) return <Spinner />;
  const choices = linkCandidates(rows, entryId, exact);
  if (!choices.length && !tree.page?.older) return <span>{t.noMatches}</span>;
  const stamp = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const terms = exact ? [] : termsOf(query);
  return (
    <>
      {choices.map((row) => {
        const linked = ids.includes(row.entryId);
        return (
          <Button
            key={row.entryId}
            className="hs-mark-choice"
            aria-pressed={linked}
            disabled={busy || (!linked && ids.length >= MARK_REFERENCE_LIMIT)}
            onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              toggle(row.entryId);
            }}
          >
            <span>
              <small>
                {t.sources[row.source]} · {stamp.format(row.at)}
              </small>
              <span>
                <MarkedText text={linkPreview(row, terms) || t.attachment} terms={terms} />
              </span>
            </span>
            {linked ? <Check size={15} /> : <Plus size={15} />}
          </Button>
        );
      })}
      {!exact && <PageButton window={tree} direction="older" label={t.older} />}
    </>
  );
}

function Chooser({
  close,
  composingText,
  ...props
}: ChoiceProps & { close: () => void; composingText: boolean }) {
  const t = labels[useLocale()];
  const [text, setText] = useState("");
  const query = text.trim();
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => input.current?.focus({ preventScroll: true }), []);
  return (
    <section
      aria-label={t.link}
      className="hs-mark-chooser"
      onKeyDown={(event) => {
        if (
          !["ArrowDown", "ArrowUp", "Enter"].includes(event.key) ||
          composing(event.nativeEvent, composingText) ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey ||
          props.busy
        )
          return;
        const search = event.target === input.current;
        const buttons = Array.from(
          event.currentTarget.querySelectorAll<HTMLButtonElement>(".hs-mark-choice:enabled"),
        );
        const index =
          event.target instanceof HTMLButtonElement ? buttons.indexOf(event.target) : -1;
        if (search && event.key === "Enter") {
          event.preventDefault();
          if (!event.repeat) {
            buttons[0]?.scrollIntoView({ block: "nearest" });
            buttons[0]?.click();
          }
        } else if ((search || index >= 0) && event.key === "ArrowDown") {
          event.preventDefault();
          buttons[index + 1]?.focus();
        } else if (index >= 0 && event.key === "ArrowUp") {
          event.preventDefault();
          (buttons[index - 1] ?? input.current)?.focus();
        }
      }}
    >
      <div className="hs-mark-search">
        <Search size={14} />
        <input
          ref={input}
          aria-label={t.search}
          placeholder={t.search}
          value={text}
          maxLength={256}
          disabled={props.busy}
          onChange={(event) => setText(event.target.value)}
        />
        <IconButton size="sm" aria-label={t.close} disabled={props.busy} onClick={close}>
          <X size={14} />
        </IconButton>
      </div>
      <div className="hs-mark-choices" key={query}>
        {!composingText && <Choices {...props} query={query} />}
      </div>
    </section>
  );
}

export function MarkEditor({
  projectId,
  entryId,
  value,
  onChange,
  onSave,
  onCancel,
  onPark,
  onRemove,
  busy,
  error,
}: Props) {
  const t = labels[useLocale()];
  const [choosing, setChoosing] = useState(false);
  const [composition, setComposition] = useState<"note" | "search">();
  const root = useRef<HTMLElement>(null);
  const note = useRef<HTMLTextAreaElement>(null);
  const link = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const box = root.current;
    if (!box) return;
    note.current?.focus({ preventScroll: true });
    const observer = new ResizeObserver(() => {
      if (box.contains(document.activeElement))
        box.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, []);
  function toggle(id: number) {
    onChange({ ...value, references: toggleLink(entryId, value.references, id) });
  }
  function close() {
    setChoosing(false);
    note.current?.focus({ preventScroll: true });
  }
  return (
    <section
      aria-label={t.note}
      ref={root}
      className="hs-mark-editor"
      onClick={(event) => event.stopPropagation()}
      onCompositionStart={(event) =>
        setComposition(event.target === note.current ? "note" : "search")
      }
      onCompositionEnd={() => setComposition(undefined)}
      onKeyDown={(event) => {
        event.stopPropagation();
        const action = editorShortcut(event.nativeEvent, !!composition, choosing);
        if (!action) return;
        event.preventDefault();
        if (busy || event.repeat) return;
        if (action === "save") onSave();
        else if (action === "close") close();
        else onPark();
      }}
    >
      <div className="hs-mark-heading">
        <Bookmark size={14} fill="currentColor" />
        {t.note}
        <Button size="sm" className="hs-mark-remove" disabled={busy} onClick={onRemove}>
          {t.remove}
        </Button>
      </div>
      <textarea
        ref={note}
        aria-label={t.note}
        placeholder={t.placeholder}
        rows={2}
        maxLength={MARK_TEXT_LIMIT}
        value={value.text}
        disabled={busy}
        onChange={(event) => onChange({ ...value, text: event.target.value })}
      />
      <MarkLinks
        projectId={projectId}
        ids={value.references}
        disabled={busy}
        onRemove={(id) => {
          link.current?.focus({ preventScroll: true });
          toggle(id);
        }}
      />
      {choosing && (
        <Chooser
          projectId={projectId}
          entryId={entryId}
          busy={busy}
          ids={value.references}
          toggle={toggle}
          close={close}
          composingText={composition === "search"}
        />
      )}
      {error !== undefined && <ErrorBanner title={t.failed} error={error} />}
      <div className="hs-mark-footer">
        <Button
          ref={link}
          className="hs-mark-link-toggle"
          aria-expanded={choosing}
          disabled={busy}
          onClick={() => (choosing ? close() : setChoosing(true))}
        >
          <Link2 size={15} />
          {t.link}
        </Button>
        <Button className="hs-mark-cancel" disabled={busy} onClick={onCancel}>
          {t.cancel}
        </Button>
        <Button
          className="hs-mark-save"
          variant="solid"
          loading={busy}
          title={`${t.save} · Ctrl / ⌘ + Enter`}
          aria-keyshortcuts="Control+Enter Meta+Enter"
          onClick={onSave}
        >
          {t.save}
        </Button>
      </div>
    </section>
  );
}
