import {
  MAX_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  type MessageAttachment,
  type Note,
  type WorkspaceFile,
} from "@eevee/protocol";
import { ArrowUp, Paperclip, Square, X } from "lucide-react";
import { type ReactNode, useCallback, useRef, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { Transcript, useConversation } from "./conversation.tsx";
import { ErrorLine } from "./ui.tsx";

type Reference = { start: number; end: number; query: string };
type Suggestion = { label: string; note: Note } | { label: string; file: WorkspaceFile };

function referenceAt(text: string, end: number): Reference | undefined {
  const match = /(?:^|\s)@([^\s@]*)$/.exec(text.slice(0, end));
  const query = match?.[1];
  return query === undefined ? undefined : { start: end - query.length - 1, end, query };
}

function encodeFile(file: File): Promise<MessageAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => {
      const data = String(reader.result).split(",")[1];
      if (!data) reject(new Error(`${file.name} is empty.`));
      else
        resolve({
          kind: "inline",
          name: file.name,
          mimeType: file.type || "application/octet-stream",
          data,
        });
    };
    reader.readAsDataURL(file);
  });
}

function Composer({
  projectId,
  notes,
  stop,
  stopping,
}: {
  projectId: string;
  notes: Note[];
  stop?: () => void;
  stopping: boolean;
}) {
  const [text, setText] = useState("");
  const [reference, setReference] = useState<Reference>();
  const [active, setActive] = useState(0);
  const [attachments, setAttachments] = useState<MessageAttachment[]>([]);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const action = useAction();
  const picker = useAction();
  const query = reference?.query;
  const load = useCallback(
    (signal: AbortSignal) =>
      query === undefined
        ? Promise.resolve({ files: [] })
        : api.listProjectFiles(projectId, { q: query, limit: 6, signal }),
    [projectId, query],
  );
  const matches = useQuery(load);
  const suggestions: Suggestion[] = reference
    ? [
        ...notes
          .filter((note) =>
            `${note.title} ${note.id}`.toLowerCase().includes(reference.query.toLowerCase()),
          )
          .slice(0, 5)
          .map((note) => ({ label: note.title, note })),
        ...(matches.data?.files ?? []).map((file) => ({ label: file.label, file })),
      ]
    : [];
  const selected = Math.min(active, suggestions.length - 1);

  function insert(item: Suggestion) {
    if (!reference) return;
    const file = "file" in item ? item.file : undefined;
    const token = "note" in item ? `@${item.note.id}` : `@"${item.file.label}"`;
    if (picker.busy || action.busy) return;
    if (file && attachments.length >= MAX_MESSAGE_ATTACHMENTS) {
      void picker.run(async () => {
        throw new Error("Remove an attachment before adding another file.");
      });
      return;
    }
    if (file && file.size > MAX_ATTACHMENT_BYTES) {
      void picker.run(async () => {
        throw new Error(`${file.name} exceeds 4 MiB.`);
      });
      return;
    }
    if (file)
      setAttachments([
        ...attachments,
        { kind: "workspace", workspace: file.workspace, path: file.path, name: file.name },
      ]);
    setText(`${text.slice(0, reference.start) + token} ${text.slice(reference.end)}`);
    const cursor = reference.start + token.length + 1;
    setReference(undefined);
    requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(cursor, cursor);
    });
  }

  function send() {
    if (action.busy || picker.busy || (!text.trim() && !attachments.length)) return;
    void action.run(async () => {
      await api.sendRouterMessage(projectId, { text: text.trim(), attachments });
      setText("");
      setReference(undefined);
      setAttachments([]);
    });
  }

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      <div className="composer-box">
        {suggestions.length > 0 && (
          <fieldset className="suggestions" aria-label="References">
            {suggestions.map((item, index) => (
              <button
                key={"note" in item ? item.note.id : `${item.file.workspace}:${item.file.path}`}
                type="button"
                className="row"
                aria-current={index === selected}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => insert(item)}
              >
                <span className="truncate">{item.label}</span>
                <span className="status">{"note" in item ? "Note" : "File"}</span>
              </button>
            ))}
          </fieldset>
        )}
        {attachments.length > 0 && (
          <div className="attachments">
            {attachments.map((attachment, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: duplicate file names are possible and attachment rows have no state.
              <span className="attachment" key={`${index}:${attachment.name}`}>
                {attachment.name}
                <button
                  type="button"
                  disabled={picker.busy || action.busy}
                  aria-label={`Remove ${attachment.name}`}
                  onClick={() => setAttachments(attachments.filter((_, i) => i !== index))}
                >
                  <X />
                </button>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={textarea}
          rows={3}
          aria-label="Message Router"
          placeholder="Message Router…"
          value={text}
          disabled={action.busy}
          onChange={(event) => {
            setText(event.target.value);
            setReference(referenceAt(event.target.value, event.target.selectionStart));
            setActive(0);
          }}
          onSelect={(event) => {
            if (reference) setReference(referenceAt(text, event.currentTarget.selectionStart));
          }}
          onBlur={() => setReference(undefined)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") setReference(undefined);
            if (suggestions.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              setActive(
                (selected + (event.key === "ArrowDown" ? 1 : -1) + suggestions.length) %
                  suggestions.length,
              );
              return;
            }
            if (!event.shiftKey && (event.key === "Enter" || event.key === "Tab")) {
              const item = suggestions[selected];
              if (item) {
                event.preventDefault();
                insert(item);
              } else if (event.key === "Enter") {
                event.preventDefault();
                send();
              }
            }
          }}
        />
        <div className="flex items-center justify-between px-2 pb-2">
          <input
            ref={files}
            type="file"
            hidden
            multiple
            onChange={(event) => {
              const chosen = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = "";
              if (!chosen.length) return;
              void picker.run(async () => {
                if (chosen.length + attachments.length > MAX_MESSAGE_ATTACHMENTS)
                  throw new Error("Attach up to four files.");
                const oversized = chosen.find((file) => file.size > MAX_ATTACHMENT_BYTES);
                if (oversized) throw new Error(`${oversized.name} exceeds 4 MiB.`);
                const encoded = await Promise.all(chosen.map(encodeFile));
                setAttachments([...attachments, ...encoded]);
              });
            }}
          />
          <button
            type="button"
            className="icon"
            aria-label="Attach files"
            disabled={picker.busy || action.busy}
            onClick={() => files.current?.click()}
          >
            <Paperclip />
          </button>
          <div className="flex items-center gap-1.5">
            {stop && (
              <button
                type="button"
                className="button icon"
                aria-label="Stop Router"
                title="Stop Router"
                disabled={stopping}
                onClick={stop}
              >
                <Square />
              </button>
            )}
            <button
              type="submit"
              className="primary icon"
              aria-label="Send message"
              title="Send message"
              disabled={picker.busy || action.busy || (!text.trim() && !attachments.length)}
            >
              <ArrowUp />
            </button>
          </div>
        </div>
      </div>
      <ErrorLine
        message={action.error || picker.error || (reference ? matches.error : undefined)}
      />
    </form>
  );
}

export function Router({
  projectId,
  notes,
  running,
  hidden,
  activity,
  start,
  end,
}: {
  projectId: string;
  notes: Note[];
  running: boolean;
  hidden: boolean;
  activity?: ReactNode;
  start?: ReactNode;
  end?: ReactNode;
}) {
  const connect = useCallback(
    (signal: AbortSignal) => api.streamRouter(projectId, { signal }),
    [projectId],
  );
  const { view, error } = useConversation(connect);
  const action = useAction();
  return (
    <section className="pane router" hidden={hidden} aria-label="Router">
      <header className="bar">
        <div className="header-lead">
          {start}
          <h1>Router</h1>
        </div>
        {end}
      </header>
      {activity}
      <ErrorLine message={action.error || error} />
      <Transcript
        key={view?.conversation.id}
        view={view}
        hidden={hidden}
        loadEarlier={async (before) => {
          const result = await api.listRouterEntries(projectId, {
            maxEntryId: before - 1,
            order: "descending",
            limit: 60,
          });
          return { entries: [...result.entries].reverse() };
        }}
      />
      <Composer
        projectId={projectId}
        notes={notes}
        stopping={action.busy}
        stop={
          running
            ? () =>
                void action.run(async () => {
                  await api.pauseRouter(projectId);
                })
            : undefined
        }
      />
    </section>
  );
}
