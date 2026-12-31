import { isHistoryMessage, type TreeRow, type TreeToolSummary } from "@eevee/protocol";
import {
  ArrowLeft,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Wrench,
} from "lucide-react";
import { lazy, Suspense, useLayoutEffect, useMemo, useRef, useState } from "react";
import { addAnnotation } from "../../composer/draft-actions.ts";
import { useLocale } from "../../i18n.ts";
import { toolName } from "../../lib/tool-name.ts";
import { UserText } from "../../render/MarkdownLink.tsx";
import type { ProjectRoute } from "../../route.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { sourceJumpRoute } from "../../tool-inspector/route.ts";
import type { ToolInspectorRequest } from "../../tool-inspector/ToolInspectorDialog.tsx";
import { Button, ErrorBanner, IconButton } from "../../ui/index.ts";
import { QuoteIcon } from "../../ui/QuoteIcon.tsx";
import { messageAnnotation } from "../chat/locations.ts";
import { CopyText, MarkedText, Notice, PageButton } from "./Content.tsx";
import { SummaryDetails } from "./Details.tsx";
import { HistoryMarkdown, HistoryMedia } from "./HistoryMedia.tsx";
import { contextItems, dayGroups, matches, rowKey, type Step, termsOf } from "./history.ts";
import { labels, useLabels } from "./labels.ts";
import { MarkButton, MarkNotes } from "./MarkButton.tsx";
import { MarkSlot } from "./MarkPanel.tsx";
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
      aria-label={t.chat}
      title={t.chat}
      onClick={() => original(route, entryId)}
    >
      <span>{t.chat}</span>
      <ArrowUpRight size={14} />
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
      data-mark-entry={entryId}
      data-source={row.source}
      data-hs-focus={selected || undefined}
      aria-label={t.sources[row.source]}
    >
      <time className="hs-stamp" dateTime={new Date(row.at).toISOString()}>
        {new Date(row.at).toLocaleTimeString(locale, {
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        })}
      </time>
      {!selected && <MarkButton projectId={projectId} entryId={entryId} marks={marks} />}
      {selected && <div className="hs-author">{t.sources[row.source]}</div>}
      <div className="hs-body" data-entry-id={entryId} data-conversation-id={conversationId}>
        {row.quote && (
          <blockquote>
            <MarkedText text={row.quote} terms={terms} />
          </blockquote>
        )}
        {user ? (
          <div className="hs-prompt">
            <UserText
              projectId={projectId}
              entryId={entryId}
              text={text}
              render={(part) => <MarkedText text={part} terms={terms} />}
            />
          </div>
        ) : (
          <HistoryMarkdown entryId={entryId} projectId={projectId} text={text} />
        )}
        <HistoryMedia
          projectId={projectId}
          conversationId={conversationId}
          row={row}
          variant="context"
        />
      </div>
      <MarkNotes projectId={projectId} entryId={entryId} marks={marks} terms={terms} />
      <MarkSlot projectId={projectId} entryId={entryId} />
      <footer className="hs-actions">
        {!!text && <CopyText text={text} />}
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
        {!selected && <ChatLink route={route} entryId={entryId} />}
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
  const locale = useLocale();
  const t = labels[locale];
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
                    {tool.name ? toolName(tool.name, locale) : t.sources.tool}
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
  navigation,
  resume,
}: {
  resume?: { top: number; origin: string; to: number };
  entryId: number;
  hint?: TreeRow;
  active: boolean;
  back: (search?: boolean) => void;
  navigation?: {
    count: string;
    previous: boolean;
    next: boolean;
    move: (step: Step) => void;
    busy: boolean;
    error?: unknown;
    retry: () => void;
  };
}) {
  const route = useProjectRoute();
  const { projectId, q } = route;
  const locale = useLocale();
  const t = useLabels();
  const [showTools, setShowTools] = useState(false);
  const [toolRequest, setToolRequest] = useState<ToolInspectorRequest>();
  const dialogue =
    route.mode === "dialogue" || route.mode === "messages" || route.mode === "images";
  const tree = useTree(
    projectId,
    { around: entryId, mode: dialogue ? "dialogue" : "all", limit: dialogue ? 80 : 40 },
    active,
    "reading",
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
  const canHideTools = dialogue && !!target && isHistoryMessage(target) && !callId;
  const toolsVisible = !canHideTools || showTools;
  const session = page
    ? {
        route,
        active,
        conversationId: page.conversationId,
        terms,
        openTool: (next: ToolInspectorRequest) => setToolRequest(next),
      }
    : undefined;
  const browsing = !!navigation;
  const positionKey = `${projectId}:${entryId}:${q ?? ""}:${callId ?? ""}`;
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
      const saved = resume?.top ?? (browsing ? undefined : contextPositions.get(positionKey));
      if (saved !== undefined) {
        container.scrollTop = saved;
        if (resume && document.activeElement === header.current)
          container
            .querySelector<HTMLElement>(
              `[data-mark-entry="${resume.origin}"] [data-hs-ref="${resume.to}"]`,
            )
            ?.focus({ preventScroll: true });
      } else {
        const position = () => {
          const height = container.clientHeight;
          const top = element.getBoundingClientRect().top;
          const match = hit ?? element.querySelector("mark");
          const anchor = match?.getBoundingClientRect().top ?? top;
          const previous = element.previousElementSibling;
          const start = previous?.matches(".hs-message")
            ? previous.getBoundingClientRect().top
            : top;
          const nearby = top - start <= Math.min(170, height * 0.3);
          const offset = (nearby ? start : top) - 46;
          const desired = anchor - offset < height * 0.68 ? offset : anchor - height * 0.3;
          container.scrollTop += desired - container.getBoundingClientRect().top;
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
  }, [active, scroll, target, terms, positionKey, browsing, resume]);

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
          event.target.closest("dialog,input,textarea,select,[contenteditable=true],[role=dialog]")
        )
          return;
        if (
          navigation &&
          !navigation.busy &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          !event.shiftKey &&
          ((event.key === "ArrowLeft" && navigation.previous) ||
            (event.key === "ArrowRight" && navigation.next))
        ) {
          event.preventDefault();
          navigation.move(event.key === "ArrowLeft" ? -1 : 1);
        } else if (event.key === "Escape") {
          event.preventDefault();
          back();
        } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
          event.preventDefault();
          back(true);
        }
      }}
    >
      <header className="hs-sheet hs-back">
        <Button ref={header} aria-label={t.back} title={t.back} onClick={() => back()}>
          <ArrowLeft size={15} />
          <span>{t.back}</span>
        </Button>
        {navigation && (
          <div className="hs-steps">
            <IconButton
              size="sm"
              aria-label={t.prevHit}
              disabled={!navigation.previous || navigation.busy}
              onClick={() => navigation.move(-1)}
            >
              <ChevronUp size={16} />
            </IconButton>
            <span aria-live="polite">{navigation.count}</span>
            <IconButton
              size="sm"
              aria-label={t.nextHit}
              disabled={!navigation.next || navigation.busy}
              onClick={() => navigation.move(1)}
            >
              <ChevronDown size={16} />
            </IconButton>
          </div>
        )}
        {canHideTools && rows.some((row) => row.tools?.length || row.source === "tool") && (
          <IconButton
            size="sm"
            aria-label={t.showTools}
            aria-pressed={showTools}
            onClick={() => setShowTools(!showTools)}
          >
            <Wrench size={15} />
          </IconButton>
        )}
        {target && isHistoryMessage(target) && !callId && (
          <>
            <MarkButton projectId={projectId} entryId={entryId} marks={target.marks} />
            <ChatLink route={route} entryId={entryId} />
          </>
        )}
      </header>
      {navigation?.error !== undefined && (
        <ErrorBanner error={navigation.error} onRetry={navigation.retry} />
      )}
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
                      toolsVisible && (
                        <Tools
                          key={item.key}
                          calls={item.calls}
                          target={target}
                          callId={callId}
                          session={session}
                        />
                      )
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
