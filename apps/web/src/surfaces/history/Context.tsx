import { isHistoryMessage, type TreeRow, type TreeToolSummary } from "@eevee/protocol";
import { ArrowLeft, ArrowRight, ArrowUpRight, Bookmark, ChevronRight, Images } from "lucide-react";
import { lazy, Suspense, useLayoutEffect, useMemo, useRef, useState } from "react";
import { addAnnotation } from "../../composer/draft-actions.ts";
import { useLocale } from "../../i18n.ts";
import { toolName } from "../../lib/tool-name.ts";
import { MarkdownView } from "../../render/MarkdownView.tsx";
import type { ProjectRoute } from "../../route.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { sourceJumpRoute } from "../../tool-inspector/route.ts";
import type { ToolInspectorRequest } from "../../tool-inspector/ToolInspectorDialog.tsx";
import { Button } from "../../ui/index.ts";
import { QuoteIcon } from "../../ui/QuoteIcon.tsx";
import { messageAnnotation } from "../chat/locations.ts";
import { CopyText, MarkedText, Notice, PageButton } from "./Content.tsx";
import { SummaryDetails } from "./Details.tsx";
import { contextItems, dayGroups, matches, rowKey, termsOf } from "./history.ts";
import { useLabels } from "./labels.ts";
import { MarkButton } from "./MarkButton.tsx";
import { useTree } from "./use-tree.ts";

const LazyToolInspector = lazy(() =>
  import("../../tool-inspector/ToolInspectorDialog.tsx").then((mod) => ({
    default: mod.ToolInspectorDialog,
  })),
);

const contextPositions = new Map<string, number>();

function rememberContextPosition(key: string, top: number) {
  contextPositions.delete(key);
  contextPositions.set(key, top);
  const oldest = contextPositions.keys().next().value;
  if (contextPositions.size > 60 && oldest !== undefined) contextPositions.delete(oldest);
}

type Session = {
  route: ProjectRoute;
  active: boolean;
  conversationId: number;
  terms: string[];
  openTool: (request: ToolInspectorRequest) => void;
};

function original(route: ProjectRoute, entryId: number) {
  navigate(sourceJumpRoute(route, { owner: { kind: "router" }, entryId }));
}

function ChatLink({ route, entryId }: { route: ProjectRoute; entryId: number }) {
  const t = useLabels();
  return (
    <Button
      className="hs-original"
      size="sm"
      variant="outline"
      onClick={() => original(route, entryId)}
    >
      <span>{t.chat}</span>
      <ArrowRight size={14} />
    </Button>
  );
}

function Message({
  session,
  row,
  selected,
}: {
  session: Session;
  row: TreeRow;
  selected: boolean;
}) {
  const t = useLabels();
  const locale = useLocale();
  const { route, conversationId, terms } = session;
  const { projectId } = route;
  const { entryId, marks } = row;
  const text = row.text ?? row.preview;
  const user = row.source === "user";
  const quote = user ? t.quoteMessage : t.quote;
  return (
    <article
      className="hs-message"
      data-source={row.source}
      data-hs-focus={selected || undefined}
      aria-label={t.sources[row.source]}
    >
      <div className="hs-body" data-entry-id={entryId} data-conversation-id={conversationId}>
        {row.quote && (
          <blockquote>
            <MarkedText text={row.quote} terms={terms} />
          </blockquote>
        )}
        {!!row.imageCount && (
          <span className="hs-images">
            <Images size={15} />
            {t.images(row.imageCount)}
          </span>
        )}
        {user ? (
          <div className="hs-prompt">
            <MarkedText text={text} terms={terms} />
          </div>
        ) : (
          <MarkdownView projectId={projectId} text={text} />
        )}
      </div>
      {marks.map((mark) => (
        <div className="hs-note" key={mark.author}>
          <Bookmark size={13} aria-hidden="true" />
          <span>
            {mark.author === "router" ? "Router" : t.sources.user} ·{" "}
            <MarkedText text={mark.text || t.marked} terms={terms} />
          </span>
          {mark.references.map((id) => (
            <Button
              key={id}
              size="sm"
              title={`${t.linked} m-${id}`}
              onClick={() => navigate({ ...route, entry: String(id) })}
            >
              <span>m-{id}</span>
            </Button>
          ))}
        </div>
      ))}
      <footer className="hs-actions">
        {!selected && (
          <time dateTime={new Date(row.at).toISOString()}>
            {new Date(row.at).toLocaleTimeString(locale, {
              hour: "2-digit",
              minute: "2-digit",
              hourCycle: "h23",
            })}
          </time>
        )}
        {!!text && <CopyText text={text} />}
        {!selected && <MarkButton projectId={projectId} entryId={entryId} marks={marks} />}
        {!!text.trim() && (
          <Button
            size="sm"
            aria-label={quote}
            title={quote}
            onClick={() =>
              addAnnotation(
                projectId,
                messageAnnotation({ kind: "router" }, conversationId, entryId, text),
              )
            }
          >
            <QuoteIcon />
            {selected && <span>{quote}</span>}
          </Button>
        )}
        <ChatLink route={route} entryId={entryId} />
      </footer>
    </article>
  );
}

function Activity({
  session,
  row,
  selected,
}: {
  session: Session;
  row: TreeRow;
  selected: boolean;
}) {
  const t = useLabels();
  const { route, active, conversationId, terms } = session;
  const { projectId } = route;
  const { ticketId, workerId, entryId } = row;
  const [open, setOpen] = useState(selected);
  const title = [t.sources[row.source], workerId, ticketId].filter(Boolean).join(" · ");
  return (
    <div className="hs-activity" data-hs-focus={selected || undefined}>
      <button
        type="button"
        className="hs-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <ChevronRight size={13} />
        <strong>{title}</strong>
        {!open && <span>{row.preview}</span>}
      </button>
      {open && (
        <div className="hs-indent">
          {row.source === "compaction" ? (
            <SummaryDetails
              projectId={projectId}
              target={{ entryId, conversationId }}
              active={active}
            />
          ) : (
            <p data-entry-id={entryId} data-conversation-id={conversationId}>
              <MarkedText text={row.preview} terms={terms} />
            </p>
          )}
          <div className="hs-actions">
            {ticketId && (
              <Button
                size="sm"
                onClick={() => navigate({ projectId, view: "ticket", ticketId, workerId })}
              >
                <span>{workerId ? t.worker : t.ticket}</span>
                <ArrowUpRight size={14} />
              </Button>
            )}
            {row.source !== "dispatch" && <ChatLink route={route} entryId={entryId} />}
          </div>
        </div>
      )}
    </div>
  );
}

type Call = { row: TreeRow; tool: TreeToolSummary };
function Tools({
  session,
  calls,
  target,
  callId,
}: {
  session: Session;
  calls: Call[];
  target?: TreeRow;
  callId?: string;
}) {
  const { terms } = session;
  const t = useLabels();
  const focused = calls.find(
    ({ row, tool }) => row === target && (callId ? tool.id === callId : row.source === "tool"),
  );
  const [expanded, setExpanded] = useState(!!focused);
  return (
    <div className="hs-activity hs-tools">
      <button
        type="button"
        className="hs-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronRight size={13} />
        <span>{t.toolCount(calls.length)}</span>
      </button>
      {expanded && (
        <div className="hs-indent">
          {calls.map((call) => {
            const { tool, row } = call;
            const key = `${row.entryId}:${tool.id}`;
            return (
              <div key={key} data-hs-focus={focused === call || undefined}>
                <button
                  type="button"
                  className="hs-toggle hs-call"
                  data-hs-call-entry={row.entryId}
                  aria-haspopup="dialog"
                  onClick={() =>
                    session.openTool({
                      owner: { kind: "router" },
                      conversationId: session.conversationId,
                      toolCallId: tool.id,
                      callEntryId: row.entryId,
                      toolName: tool.name,
                    })
                  }
                >
                  <ChevronRight size={13} />
                  <strong title={tool.name || undefined}>
                    {tool.name ? toolName(tool.name) : t.sources.tool}
                  </strong>
                  <span>
                    <MarkedText text={tool.preview} terms={terms} />
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function highlight(container: HTMLElement, terms: string[]) {
  if (!terms.length || !CSS.highlights || typeof Highlight === "undefined") return;
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const ranges: Range[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.textContent) continue;
    for (const { start, end } of matches(node.textContent, terms)) {
      const range = new Range();
      range.setStart(node, start);
      range.setEnd(node, end);
      ranges.push(range);
    }
  }
  if (ranges.length) CSS.highlights.set("hs-hit", new Highlight(...ranges));
  return ranges[0];
}

export function HistoryContext({
  entryId,
  hint,
  active,
  back,
}: {
  entryId: number;
  hint?: TreeRow;
  active: boolean;
  back: (search?: boolean) => void;
}) {
  const route = useProjectRoute();
  const { projectId, q } = route;
  const locale = useLocale();
  const t = useLabels();
  const [toolRequest, setToolRequest] = useState<ToolInspectorRequest>();
  const dialogue = route.mode === "dialogue";
  const tree = useTree(
    projectId,
    { around: entryId, mode: dialogue ? "dialogue" : "all", limit: dialogue ? 80 : 40 },
    active,
  );
  const { page, scroll } = tree;
  const terms = useMemo(() => termsOf(q?.slice(0, 256)), [q]);
  const rows = useMemo(() => page?.rows.toSorted((a, b) => a.entryId - b.entryId) ?? [], [page]);
  const callId = hint?.source === "tool" ? (hint.toolCallId ?? hint.tools?.[0]?.id) : undefined;
  const target =
    (hint && rows.find((row) => rowKey(row) === rowKey(hint))) ??
    rows.find(
      (row) =>
        row.entryId === entryId && (!callId || row.tools?.some((tool) => tool.id === callId)),
    );
  const session = page
    ? {
        route,
        active,
        conversationId: page.conversationId,
        terms,
        openTool: (next: ToolInspectorRequest) => setToolRequest(next),
      }
    : undefined;
  const positionKey = `${projectId}:${entryId}`;
  const header = useRef<HTMLButtonElement>(null);
  const located = useRef(false);
  useLayoutEffect(() => {
    if (active) header.current?.focus({ preventScroll: true });
  }, [active]);
  useLayoutEffect(() => {
    return () => {
      const element = scroll.current;
      if (element) rememberContextPosition(positionKey, element.scrollTop);
    };
  }, [positionKey, scroll]);
  useLayoutEffect(() => {
    const container = scroll.current;
    if (!active || !container || !target) return;
    const element = container.querySelector<HTMLElement>("[data-hs-focus]");
    if (!element) return;
    const content = element.querySelector<HTMLElement>(".hs-body");
    const hit = content && highlight(content, terms);
    const cleanup = new AbortController();
    if (!located.current) {
      located.current = true;
      const saved = contextPositions.get(positionKey);
      if (saved !== undefined) {
        container.scrollTop = saved;
      } else {
        const position = () => {
          const anchor = hit ?? element.querySelector(".hs-block mark") ?? element;
          container.scrollTop +=
            anchor.getBoundingClientRect().top -
            container.getBoundingClientRect().top -
            Math.min(145, container.clientHeight * 0.24);
        };
        position();
        if (element.querySelector(".ui-spinner")) {
          const observer = new ResizeObserver(() => {
            if (element.querySelector(".ui-spinner")) return;
            position();
            cleanup.abort();
          });
          observer.observe(element);
          cleanup.signal.addEventListener("abort", () => observer.disconnect());
          for (const type of ["wheel", "pointerdown", "keydown"])
            container.addEventListener(type, () => cleanup.abort(), {
              signal: cleanup.signal,
              passive: true,
            });
        }
      }
    }
    return () => {
      cleanup.abort();
      CSS.highlights?.delete("hs-hit");
    };
  }, [active, scroll, target, terms, positionKey]);

  return (
    <section
      className="hs-stack hs-context"
      aria-label={t.context}
      onKeyDown={(event) => {
        if (
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229 ||
          !(event.target instanceof HTMLElement) ||
          event.target.closest("dialog")
        )
          return;
        if (event.key === "Escape") {
          event.preventDefault();
          back();
        } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
          event.preventDefault();
          back(true);
        }
      }}
    >
      <header className="hs-sheet hs-back">
        <Button ref={header} onClick={() => back()}>
          <ArrowLeft size={15} />
          <span>{t.back}</span>
        </Button>
        {target && (
          <time dateTime={new Date(target.at).toISOString()}>
            {new Date(target.at).toLocaleString(locale, {
              month: "short",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
              hourCycle: "h23",
            })}
          </time>
        )}
        {target && isHistoryMessage(target) && (
          <MarkButton projectId={projectId} entryId={entryId} marks={target.marks} />
        )}
      </header>
      <div className="hs-scroll" ref={scroll}>
        <div className="hs-sheet hs-reading">
          <Notice window={tree} />
          {page && !target && <p role="status">{t.missing}</p>}
          <PageButton window={tree} direction="older" label={t.older} />
          {session &&
            dayGroups(rows).map(({ day, rows }) => (
              <section className="hs-day" key={day}>
                <h2>
                  <time dateTime={day}>
                    {new Date(`${day}T12:00`).toLocaleDateString(locale, {
                      year: "numeric",
                      month: "short",
                      day: "numeric",
                    })}
                  </time>
                </h2>
                {contextItems(rows).map((item) => {
                  if (item.calls)
                    return (
                      <Tools
                        key={item.key}
                        calls={item.calls}
                        target={target}
                        callId={callId}
                        session={session}
                      />
                    );
                  const { row } = item;
                  const selected = target === row && !callId;
                  return isHistoryMessage(row) ? (
                    <Message key={item.key} session={session} row={row} selected={selected} />
                  ) : (
                    <Activity key={item.key} session={session} row={row} selected={selected} />
                  );
                })}
              </section>
            ))}
          <PageButton window={tree} direction="newer" label={t.newer} />
        </div>
      </div>
      {toolRequest && (
        <Suspense fallback={null}>
          <LazyToolInspector
            open
            projectId={projectId}
            request={toolRequest}
            terms={terms}
            onClose={() => setToolRequest(undefined)}
          />
        </Suspense>
      )}
    </section>
  );
}
