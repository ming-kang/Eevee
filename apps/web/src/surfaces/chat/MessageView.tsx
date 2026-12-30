import { type Annotation, assetUrl, type MessageAttachment, type ProjectId } from "@eevee/protocol";
import { ChevronRight, Clipboard, Copy, Download, FileText, Quote } from "lucide-react";
import { type RefObject, useState } from "react";
import { useTextSelection } from "../../annotations/use-selection.ts";
import { addAnnotation } from "../../composer/draft-actions.ts";
import { useLocale } from "../../i18n.ts";
import { sourceRoute } from "../../lib/annotation-route.ts";
import { ImageGallery } from "../../render/ImageGallery.tsx";
import { MarkdownView } from "../../render/MarkdownView.tsx";
import { navigate } from "../../router-store.ts";
import { Button, Dialog, errorToast, IconButton, pushToast } from "../../ui/index.ts";
import { MarkButton } from "../history/MarkButton.tsx";
import type { Context } from "./Evidence.tsx";
import { ExecutionAction } from "./Execution.tsx";
import { labels, timeOf } from "./labels.ts";
import { messageAnnotation } from "./locations.ts";
import { messageAttachments, type Paste } from "./messages.ts";
import type { ReplyRow, UserRow } from "./timeline.ts";

async function copyText(text: string, t: (typeof labels)[keyof typeof labels]) {
  try {
    await navigator.clipboard.writeText(text);
    pushToast({ title: t.copied, tone: "success" });
  } catch (error) {
    errorToast(t.copyFailed, error);
  }
}

function PasteButton({ paste }: { paste: Paste }) {
  const [open, setOpen] = useState(false);
  const t = labels[useLocale()];
  const lines = paste.text.match(/\r\n?|\n/g)?.length ?? 0;
  const preview = paste.text
    .trimStart()
    .slice(0, 120)
    .split(/[\r\n]/, 1)[0];
  function download() {
    const link = document.createElement("a");
    const url = URL.createObjectURL(new Blob([paste.text], { type: "text/plain;charset=utf-8" }));
    link.download = /\.txt$/i.test(paste.name) ? paste.name : `${paste.name}.txt`;
    link.href = url;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <>
      <Button
        className="ct-paste"
        aria-haspopup="dialog"
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          setOpen(true);
        }}
      >
        <Clipboard size={15} aria-hidden="true" />
        <span>
          <strong>{paste.name}</strong>
          <small>{lines ? t.lines(lines + 1) : t.chars(Array.from(paste.text).length)}</small>
          <span>{preview}</span>
        </span>
        <ChevronRight size={14} aria-hidden="true" />
      </Button>
      {open && (
        <Dialog
          open
          onClose={() => setOpen(false)}
          title={paste.name}
          width="lg"
          footer={
            <>
              <Button onClick={download}>
                <Download size={14} />
                {t.download}
              </Button>
              <Button variant="solid" onClick={() => void copyText(paste.text, t)}>
                <Copy size={14} />
                {t.copyAll}
              </Button>
            </>
          }
        >
          <pre className="ct-paste-text">{paste.text}</pre>
        </Dialog>
      )}
    </>
  );
}

function FileChip({ projectId, file }: { projectId: ProjectId; file: MessageAttachment }) {
  const content = (
    <>
      <FileText size={14} aria-hidden="true" />
      <span>{file.name ?? (file.kind === "workspace" && file.path.split("/").at(-1))}</span>
    </>
  );
  switch (file.kind) {
    case "asset":
      return (
        <a className="ct-file" href={assetUrl(projectId, file.assetId)} download={file.name}>
          {content}
        </a>
      );
    case "local":
      return (
        <span className="ct-file" title={file.path}>
          {content}
        </span>
      );
    case "workspace":
      return (
        <Button
          size="sm"
          className="ct-file"
          title={file.path}
          onClick={() => navigate({ projectId, view: "file", ws: file.workspace, path: file.path })}
        >
          {content}
        </Button>
      );
  }
}

function SentQuote({ projectId, item }: { projectId: ProjectId; item: Annotation }) {
  const t = labels[useLocale()];
  const { source, excerpt, feedback } = item;
  const target = sourceRoute(projectId, item);
  const title =
    source?.kind === "file"
      ? `${source.path}${source.start ? `:${source.start}` : ""}`
      : source?.kind === "ticket"
        ? source.title
        : (item.replyTo ?? t.original);
  return (
    <div className="ct-sent-quote">
      {target ? (
        <Button size="sm" className="ct-original" title={title} onClick={() => navigate(target)}>
          <Quote size={13} /> <span>{title}</span> <ChevronRight size={13} />
        </Button>
      ) : (
        <span>{t.excerpt}</span>
      )}
      {excerpt && <blockquote>{excerpt}</blockquote>}
      {feedback && <p>{feedback}</p>}
    </div>
  );
}

function UserBubble({ row, projectId }: { row: UserRow; projectId: ProjectId }) {
  const t = labels[useLocale()];
  const { files, images } = messageAttachments(projectId, row.input, row.content, t.image);
  const occurrences = new Map<string, number>();
  function unique(name: string) {
    const ordinal = (occurrences.get(name) ?? 0) + 1;
    occurrences.set(name, ordinal);
    return `${name}:${ordinal}`;
  }
  return (
    <article className="ct-bubble" aria-label={t.user}>
      {row.input?.annotations?.map((item) => (
        <SentQuote key={unique(item.replyTo ?? "quote")} projectId={projectId} item={item} />
      ))}
      {row.bodyText && <div data-ct-quote={row.entryId}>{row.bodyText}</div>}
      {row.items.map((item) => (
        <PasteButton key={unique(item.name)} paste={item} />
      ))}
      {files.length > 0 && (
        <div className="ct-files">
          {files.map((file) => (
            <FileChip
              key={unique(file.kind === "asset" ? file.assetId : file.path)}
              file={file}
              projectId={projectId}
            />
          ))}
        </div>
      )}
      <ImageGallery images={images} />
    </article>
  );
}

function messageText(row: UserRow | ReplyRow) {
  if (row.kind === "assistant") return row.text;
  const parts =
    row.input?.annotations?.map((item) =>
      [item.excerpt, item.feedback].filter(Boolean).join("\n"),
    ) ?? [];
  const files = (row.input?.files ?? row.input?.attachments ?? []).map((file) =>
    file.kind === "asset" ? file.name : file.path,
  );
  return [...parts, row.input?.text ?? row.bodyText, ...files].filter(Boolean).join("\n\n");
}

export function MessageView({
  row,
  context,
  compactSender = false,
}: {
  row: UserRow | ReplyRow;
  context: Context;
  compactSender?: boolean;
}) {
  const locale = useLocale();
  const t = labels[locale];
  const { projectId, owner, conversationId } = context;
  const { entryId, at } = row;
  const worker = owner.kind === "worker";
  const user = row.kind === "user";
  const text = messageText(row);
  const time = timeOf(locale, at);
  const meta = user
    ? undefined
    : [
        row.model,
        row.durationMs != null ? `${(row.durationMs / 1000).toFixed(1)} s` : "",
        row.tokens != null ? `${row.tokens.toLocaleString(locale)} tokens` : "",
      ]
        .filter(Boolean)
        .join(" · ");
  const dateTime = at === undefined ? undefined : new Date(at).toISOString();
  return (
    <>
      {user ? (
        <>
          <div className="ct-sender" data-side="end">
            <time dateTime={dateTime}>{time}</time>
            <strong>{t.user}</strong>
          </div>
          <UserBubble row={row} projectId={projectId} />
        </>
      ) : (
        <>
          {!compactSender && (
            <div className="ct-sender">
              <strong>{worker ? (row.report ? t.workerMessage : t.workerReply) : t.router}</strong>
              <time dateTime={dateTime} title={meta || undefined}>
                {time}
              </time>
            </div>
          )}
          {row.text && (
            <div data-ct-quote={entryId}>
              <MarkdownView projectId={projectId} text={row.text} />
            </div>
          )}
          {row.completion && <div className="ct-meta">{t.completion[row.completion]}</div>}
        </>
      )}
      {entryId && (text || row.markable || (!worker && user)) && (
        <footer className="ct-actions" data-side={user ? "end" : "start"}>
          {text && (
            <IconButton aria-label={t.copy} size="sm" onClick={() => void copyText(text, t)}>
              <Copy size={14} />
            </IconButton>
          )}
          {!worker && row.markable && <MarkButton projectId={projectId} entryId={entryId} />}
          {text && (
            <IconButton
              aria-label={t.quote}
              size="sm"
              onClick={() =>
                addAnnotation(projectId, messageAnnotation(owner, conversationId, entryId, text))
              }
            >
              <Quote size={14} />
            </IconButton>
          )}
          {!worker && <ExecutionAction rowKey={row.key} />}
          {compactSender && (
            <time dateTime={dateTime} title={meta || undefined}>
              {time}
            </time>
          )}
        </footer>
      )}
    </>
  );
}

export function SelectionQuote({
  context,
  scrollRef,
}: {
  context: Context;
  scrollRef: RefObject<HTMLDivElement | null>;
}) {
  useTextSelection(context.projectId, (element, excerpt) => {
    if (!scrollRef.current?.contains(element)) return;
    const root = element.closest<HTMLElement>("[data-ct-quote]");
    const id = Number(root?.dataset.ctQuote);
    if (id) return messageAnnotation(context.owner, context.conversationId, id, excerpt);
  });
  return null;
}
