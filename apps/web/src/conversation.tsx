import {
  type ConversationViewPayload,
  type EntryModelMessagePayload,
  type EntryRecordPayload,
  extractContentText,
  extractContentToolCalls,
  parseConversationView,
} from "@eevee/protocol";
import type { ConversationStreamEvent } from "@eevee/protocol/client";
import { ChevronRight, ChevronUp, Wrench } from "lucide-react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAction, useStream } from "./api.ts";
import { Markdown } from "./markdown.tsx";
import { Empty, ErrorLine } from "./ui.tsx";

type Connection = (signal: AbortSignal) => AsyncIterable<ConversationStreamEvent>;
export function useConversation(connect: Connection) {
  const [view, setView] = useState<ConversationViewPayload>();
  const [failed, setFailed] = useState("");
  const error = useStream(
    connect,
    useCallback((event: ConversationStreamEvent) => {
      if (event.type === "snapshot" || event.type === "patch") {
        setView(event.view);
        setFailed("");
      } else if (event.type === "failed") {
        setFailed(event.message);
      } else if (event.reason === "terminal" || event.reason === "completed") {
        if (event.message) setFailed(event.message);
        return true;
      }
      return undefined;
    }, []),
  );
  return { view, error: failed || error };
}

function Tool({ name, status, output }: { name: string; status?: string; output?: string }) {
  return (
    <details className="tool">
      <summary>
        <ChevronRight aria-hidden="true" /> <Wrench aria-hidden="true" /> {name}
        {status && <span className="status">{status}</span>}
      </summary>
      {output && <pre>{output}</pre>}
    </details>
  );
}

function Message({ message, notice }: { message: EntryModelMessagePayload; notice: boolean }) {
  const text = extractContentText(message.content);
  const calls = extractContentToolCalls(message.content);
  if (notice)
    return text ? (
      <div className="notice">
        <Markdown source={text} />
      </div>
    ) : null;
  if (message.role === "toolResult" || message.role === "tool") {
    return (
      <Tool
        name={message.toolName ?? "Tool"}
        status={message.isError ? "Failed" : "Result"}
        output={text}
      />
    );
  }
  if (message.role !== "user" && message.role !== "assistant") return null;
  if (!text && !calls.length && !message.errorMessage) return null;
  return (
    <div className={message.role === "user" ? "message user-message" : "message"}>
      {text &&
        (message.role === "user" ? (
          <p className="whitespace-pre-wrap">{text}</p>
        ) : (
          <Markdown source={text} />
        ))}
      {calls.map((call) => (
        <Tool key={call.id} name={call.name} output={JSON.stringify(call.arguments, null, 2)} />
      ))}
      <ErrorLine message={message.errorMessage} />
    </div>
  );
}

export function Transcript({
  view,
  loadEarlier,
  empty = "No messages yet.",
}: {
  view?: ConversationViewPayload;
  loadEarlier: (before: number) => Promise<{ entries: EntryRecordPayload[] }>;
  empty?: string;
}) {
  const [older, setOlder] = useState<EntryRecordPayload[]>([]);
  const [exhausted, setExhausted] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const nearEnd = useRef(true);
  const previousHeight = useRef<number>(0);
  const history = useAction();
  const live = useMemo(() => view && parseConversationView(view).live, [view]);
  const failure = live?.runFailure?.reason === "aborted" ? undefined : live?.runFailure;
  const entries = useMemo(() => {
    const current = view?.entries ?? [];
    const seen = new Set(current.map((entry) => entry.id));
    return [...older.filter((entry) => !seen.has(entry.id)), ...current];
  }, [view, older]);
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!panel) return;
    if (previousHeight.current) {
      panel.scrollTop += panel.scrollHeight - previousHeight.current;
      previousHeight.current = 0;
    } else if (nearEnd.current) {
      panel.scrollTop = panel.scrollHeight;
    }
  });
  const before = older[0]?.id ?? view?.entries[0]?.id;
  return (
    <div
      className="transcript scroll"
      ref={ref}
      onScroll={(event) => {
        const panel = event.currentTarget;
        nearEnd.current = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 80;
      }}
    >
      <div className="transcript-inner">
        {view?.before && before && !exhausted ? (
          <button
            className="button self-center"
            type="button"
            disabled={history.busy}
            onClick={() =>
              void history.run(async () => {
                const result = await loadEarlier(before);
                previousHeight.current = ref.current?.scrollHeight ?? 0;
                if (!result.entries.length) setExhausted(true);
                setOlder((current) => [...result.entries, ...current]);
              })
            }
          >
            <ChevronUp /> Earlier messages
          </button>
        ) : null}
        <ErrorLine message={history.error} />
        {!entries.length && !live?.busy && <Empty>{view ? empty : "Connecting…"}</Empty>}
        {entries.map((entry) => {
          const notice = entry.kind === "eevee.notice";
          return entry.model?.map((message, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: each durable entry owns an ordered message array.
            <Message key={`${entry.id}:${index}`} message={message} notice={notice} />
          ));
        })}
        {live?.partialText && (
          <div className="message">
            <Markdown source={live.partialText} />
          </div>
        )}
        {live?.partialToolCalls
          .filter((call) => !live.activeTools.some((tool) => tool.callId === call.id))
          .map((call) => (
            <Tool
              key={call.id}
              name={call.name}
              status="Preparing"
              output={JSON.stringify(call.arguments, null, 2)}
            />
          ))}
        {live?.activeTools.map((tool) => (
          <Tool key={tool.callId} name={tool.name} status={tool.status} output={tool.output} />
        ))}
        {live?.busy && (
          <p className="activity" role="status">
            <span className="ev-dot" aria-hidden="true" />
            {live.compacting ? "Compacting" : "Working"}
          </p>
        )}
        <ErrorLine message={failure?.detail ?? failure?.reason ?? live?.retryError} />
      </div>
    </div>
  );
}
