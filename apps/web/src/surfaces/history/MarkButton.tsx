import {
  type HistoryMark,
  isHistoryMessage,
  MARK_REFERENCE_LIMIT,
  MARK_TEXT_LIMIT,
  type ProjectId,
  type TreeRow,
} from "@eevee/protocol";
import { Bookmark, BookmarkCheck, Check, Link, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import { useQuery } from "../../lib/use-query.ts";
import { Button, Dialog, ErrorBanner, IconButton, pushToast, Spinner } from "../../ui/index.ts";
import { listHistory, snippet } from "./history.ts";
import { applyMark, knownMarks, messageAt, observeMarks, shareMarks, toggleLink } from "./marks.ts";
import "./mark.css";

const labels = {
  "zh-CN": {
    mark: "标记消息",
    edit: "编辑标记",
    missing: "找不到这条消息，无法修改标记。",
    note: "添加备注（可选）",
    related: "关联其他消息",
    search: "搜索消息或输入 m-编号",
    empty: "没有匹配的消息",
    removeLink: "移除关联",
    cancel: "取消",
    save: "保存",
    remove: "移除标记",
    saved: "已保存标记",
    removed: "已移除标记",
    error: "未能更新标记",
    user: "你",
    attachment: "附件",
  },
  en: {
    mark: "Mark message",
    edit: "Edit mark",
    missing: "This message is unavailable. The mark cannot be edited.",
    note: "Add a note (optional)",
    related: "Link other messages",
    search: "Search messages or enter m-ID",
    empty: "No matching messages",
    removeLink: "Unlink",
    cancel: "Cancel",
    save: "Save",
    remove: "Remove mark",
    saved: "Mark saved",
    removed: "Mark removed",
    error: "Could not update mark",
    user: "You",
    attachment: "Attachment",
  },
};

type Props = { projectId: ProjectId; entryId: number; marks?: HistoryMark[] };

function Links({
  projectId,
  row,
  links,
  toggle,
  disabled,
}: {
  projectId: ProjectId;
  row: TreeRow;
  links: number[];
  toggle: (entryId: number) => void;
  disabled: boolean;
}) {
  const t = labels[useLocale()];
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [composing, setComposing] = useState(false);
  useEffect(() => {
    if (composing) return;
    const timeout = setTimeout(() => setQuery(text.trim()), 250);
    return () => clearTimeout(timeout);
  }, [text, composing]);
  const id = Number(/^(?:eevee:)?m-([1-9]\d*)$/.exec(query)?.[1]);
  const byId = Number.isSafeInteger(id);
  const { data, error, refresh } = useQuery(
    JSON.stringify([projectId, row.entryId, query]),
    true,
    (signal) =>
      listHistory(
        (params) => client.getRouterTree(projectId, params, signal),
        byId
          ? { around: id, limit: 1 }
          : { mode: "dialogue", query: query || undefined, limit: 20 },
      ),
  );
  const choices = data?.rows.filter(
    (item) =>
      isHistoryMessage(item) && item.entryId !== row.entryId && (!byId || item.entryId === id),
  );
  return (
    <>
      <input
        type="search"
        maxLength={256}
        aria-label={t.search}
        placeholder={t.search}
        value={text}
        disabled={disabled}
        onChange={(event) => setText(event.target.value)}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && text && !event.nativeEvent.isComposing) {
            event.preventDefault();
            setText("");
          }
        }}
      />
      {error !== undefined ? (
        <ErrorBanner error={error} onRetry={refresh} />
      ) : !choices || query !== text.trim() ? (
        <Spinner />
      ) : !choices.length ? (
        <p>{t.empty}</p>
      ) : (
        <div className="hs-mark-matches">
          {choices.map((item) => {
            const linked = links.includes(item.entryId);
            return (
              <button
                type="button"
                className="hs-mark-match"
                key={item.entryId}
                disabled={disabled || (!linked && links.length >= MARK_REFERENCE_LIMIT)}
                aria-pressed={linked}
                onClick={() => toggle(item.entryId)}
              >
                {linked ? <Check size={14} /> : <Link size={14} />}
                <small>
                  {item.source === "user" ? t.user : "Router"} · m-{item.entryId}
                </small>
                <span>{item.preview || item.quote || t.attachment}</span>
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}

function MarkForm({
  projectId,
  row,
  busy,
  setBusy,
  close,
}: {
  projectId: ProjectId;
  row: TreeRow;
  busy: boolean;
  setBusy: (value: boolean) => void;
  close: () => void;
}) {
  const t = labels[useLocale()];
  const existing = row.marks.find((mark) => mark.author === "user");
  const router = row.marks.find((mark) => mark.author === "router");
  const [text, setText] = useState(existing?.text ?? "");
  const [links, setLinks] = useState(existing?.references ?? []);
  const [linking, setLinking] = useState(false);
  const [error, setError] = useState<unknown>();
  const note = useRef<HTMLTextAreaElement>(null);
  const { entryId } = row;
  const toggle = (id: number) => setLinks((previous) => toggleLink(entryId, previous, id));
  useEffect(() => {
    note.current?.focus({ preventScroll: true });
  }, []);
  async function save(remove: boolean) {
    if (busy) return;
    const input = remove ? { entryId, remove } : { entryId, text, references: links };
    setBusy(true);
    setError(undefined);
    try {
      await client.markRouterMessage(projectId, input);
      shareMarks(projectId, entryId, applyMark(row.marks, input));
      pushToast({ title: remove ? t.removed : t.saved, tone: "success" });
      close();
    } catch (reason) {
      setError(reason);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="hs-mark-form">
      <p>
        {row.source === "user" ? t.user : "Router"} · m-{entryId} ·{" "}
        {snippet(row, [], 105) || t.attachment}
      </p>
      {router && (
        <p>
          Router · {router.text || t.mark} {router.references.map((id) => `m-${id}`).join(" · ")}
        </p>
      )}
      <textarea
        ref={note}
        rows={3}
        maxLength={MARK_TEXT_LIMIT}
        aria-label={t.note}
        placeholder={t.note}
        value={text}
        onChange={(event) => setText(event.target.value)}
        disabled={busy}
      />
      <div className="hs-mark-refs">
        <Button
          size="sm"
          disabled={busy}
          aria-expanded={linking}
          onClick={() => setLinking(!linking)}
        >
          <Link size={14} />
          <span>{t.related}</span>
        </Button>
        {links.map((id) => (
          <Button
            variant="subtle"
            size="sm"
            key={id}
            aria-label={`${t.removeLink} m-${id}`}
            disabled={busy}
            onClick={() => toggle(id)}
          >
            <span>m-{id}</span>
            <X size={13} />
          </Button>
        ))}
      </div>
      {linking && (
        <Links projectId={projectId} row={row} links={links} toggle={toggle} disabled={busy} />
      )}
      {error !== undefined && <ErrorBanner error={error} title={t.error} />}
      <div className="hs-mark-actions">
        {existing && (
          <Button className="hs-remove" disabled={busy} onClick={() => void save(true)}>
            <span>{t.remove}</span>
          </Button>
        )}
        <Button disabled={busy} onClick={close}>
          <span>{t.cancel}</span>
        </Button>
        <Button variant="solid" loading={busy} onClick={() => void save(false)}>
          <span>{t.save}</span>
        </Button>
      </div>
    </div>
  );
}

function MarkDialog({ projectId, entryId, close }: Props & { close: () => void }) {
  const t = labels[useLocale()];
  const [busy, setBusy] = useState(false);
  const { data, error, refresh } = useQuery(`${projectId}:${entryId}`, true, (signal) =>
    client.getRouterTree(projectId, { mode: "all", around: entryId, limit: 1 }, signal),
  );
  const row = data && messageAt(data.rows, entryId);
  useEffect(() => {
    if (row) shareMarks(projectId, entryId, row.marks, "read");
  }, [projectId, entryId, row]);
  const existing = row?.marks.some((mark) => mark.author === "user");
  return (
    <Dialog
      open
      title={existing ? t.edit : t.mark}
      onClose={() => {
        if (!busy) close();
      }}
    >
      {error !== undefined ? (
        <ErrorBanner error={error} onRetry={refresh} />
      ) : !data ? (
        <Spinner />
      ) : !row ? (
        <ErrorBanner error={t.missing} onRetry={refresh} />
      ) : (
        <MarkForm projectId={projectId} row={row} busy={busy} setBusy={setBusy} close={close} />
      )}
    </Dialog>
  );
}

export function MarkButton({ projectId, entryId, marks }: Props) {
  const t = labels[useLocale()];
  const [open, setOpen] = useState(false);
  const updated = useSyncExternalStore(observeMarks, () => knownMarks(projectId, entryId));
  const mine = (marks ?? updated)?.some((mark) => mark.author === "user");
  return (
    <>
      <IconButton
        className="hs-mark"
        aria-label={mine ? t.edit : t.mark}
        aria-haspopup="dialog"
        aria-pressed={mine}
        size="sm"
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          setOpen(true);
        }}
      >
        {mine ? <BookmarkCheck size={14} /> : <Bookmark size={14} />}
      </IconButton>
      {open && (
        <MarkDialog
          key={`${projectId}:${entryId}`}
          projectId={projectId}
          entryId={entryId}
          close={() => setOpen(false)}
        />
      )}
    </>
  );
}
