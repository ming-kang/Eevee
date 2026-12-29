import type { ProjectId, TicketId } from "@eevee/protocol";
import {
  createContext,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { ticketAddress } from "./address.ts";
import { useOverlay } from "./escape-stack.ts";
import { useFindShortcut } from "./find-shortcut.ts";
import { selectionText } from "./genui/selection.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import type { Place } from "./place.ts";
import { PlaceLink } from "./place-link.tsx";
import type { MessageFocus, Quote } from "./quote.ts";
import { useRichMarkdown } from "./rich-markdown.tsx";
import { SelectionQuote } from "./selection-quote.tsx";
import type { TranscriptItem } from "./transcript.ts";
import {
  compactionMatchFold,
  compactionSectionLabelKey,
  compactionSectionParts,
  orderedCompactionSections,
  summaryPage,
} from "./transcript-compaction.ts";
import type { useTranscriptFind } from "./transcript-find.tsx";
import { highlightMatch } from "./transcript-viewport.ts";

function CompactionTicketRef({
  projectId,
  ticketId,
}: {
  projectId: ProjectId;
  ticketId: TicketId;
}) {
  const rich = useRichMarkdown();
  return (
    <div className="compaction-ticket-ref" data-find-skip>
      {rich ? (
        <PlaceLink
          href={ticketAddress(projectId, { id: ticketId })}
          open={() => rich.openBoardRef({ kind: "ticket", ticketId, selection: { id: ticketId } })}
        >
          {ticketId}
        </PlaceLink>
      ) : (
        <span>{ticketId}</span>
      )}
    </div>
  );
}

type Summary = Extract<TranscriptItem, { kind: "compaction" }>;
type Preview = {
  owner: string;
  item: ReturnType<typeof summaryPage>;
  origin: HTMLElement;
};

export function useSummaryTab(place: Place) {
  const [preview, setPreview] = useState<Preview & { place: Place }>();
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const restore = useRef<HTMLElement>(null);
  if (preview && preview.place !== place) setPreview(undefined);
  const open = useCallback((next: Preview) => setPreview({ ...next, place }), [place]);
  const dismiss = useCallback(() => setPreview(undefined), []);
  const close = useCallback(() => {
    restore.current = preview?.origin ?? null;
    setPreview(undefined);
  }, [preview]);
  useOverlay(!!preview, close);
  useLayoutEffect(() => {
    if (!preview && restore.current) {
      restore.current.focus({ preventScroll: true });
      restore.current = null;
    }
  }, [preview]);
  const value = useMemo(() => ({ preview, host, open, dismiss }), [preview, host, open, dismiss]);
  return { value, setHost, active: !!preview, close };
}

export const SummaryContext = createContext<ReturnType<typeof useSummaryTab>["value"] | null>(null);

export function useSummaryReader({
  projectId,
  items,
  find,
  chat,
  hidden,
  quote,
  source,
}: {
  projectId: ProjectId;
  items: readonly TranscriptItem[];
  find: ReturnType<typeof useTranscriptFind>;
  chat: boolean;
  hidden: boolean;
  quote?: Quote;
  source: (key: string) => MessageFocus | undefined;
}) {
  const { bar, frame, openFind, match, query } = find;
  const tab = useContext(SummaryContext);
  const owner = useId();
  const active = tab?.preview?.owner === owner ? tab.preview : undefined;
  const open = tab?.open;
  const show = useCallback(
    (item: Summary, origin: HTMLElement) => open?.({ owner, item: summaryPage(item), origin }),
    [owner, open],
  );
  const locate = useEffectEvent(() => {
    const item = items.find((row) => row.key === match?.key);
    if (item?.kind === "compaction") {
      const origin = frame.current?.querySelector<HTMLElement>(
        `[data-transcript-key="${CSS.escape(item.key)}"]`,
      );
      if (origin) show(item, origin);
    } else if (active) tab?.dismiss();
  });
  const key = match?.key;
  const occurrence = match?.occurrence;
  useLayoutEffect(() => {
    if (key && query && occurrence !== undefined) locate();
  }, [key, query, occurrence]);
  const moveBar = !!active && (!chat || hidden);
  const reader =
    active &&
    tab?.host &&
    createPortal(
      <SummaryReader
        key={active.item.key}
        projectId={projectId}
        item={active.item}
        occurrence={key === active.item.key ? occurrence : undefined}
        query={query}
        bar={moveBar ? bar : null}
        openFind={openFind}
        quote={quote}
        source={source(active.item.key)}
      />,
      tab.host,
    );
  return { show, activeKey: active?.item.key, reader, findBar: moveBar ? null : bar };
}

function SummaryReader({
  item,
  projectId,
  occurrence,
  query,
  quote,
  source,
  bar,
  openFind,
}: {
  item: ReturnType<typeof summaryPage>;
  projectId: ProjectId;
  occurrence?: number;
  query: string;
  quote?: Quote;
  source?: MessageFocus;
  bar: ReactNode;
  openFind: () => void;
}) {
  const { t } = useI18n();
  const scope = useRef<HTMLElement>(null);
  const body = useRef<HTMLDivElement>(null);
  useFindShortcut(scope, true, openFind);
  const searching = !!bar;
  useLayoutEffect(() => {
    if (!searching && !document.activeElement?.closest(".transcript-find"))
      body.current?.focus({ preventScroll: true });
  }, [searching]);
  return (
    <section className="summary-reader pane" ref={scope} aria-label={t("Conversation summary")}>
      {bar}
      <div className="summary-scroll scroll" tabIndex={-1} ref={body}>
        <SummaryContent
          item={item}
          projectId={projectId}
          occurrence={occurrence}
          query={query}
          quote={quote}
          source={source}
          panel={body}
        />
      </div>
    </section>
  );
}

export function SummaryContent({
  item,
  projectId,
  occurrence,
  query,
  quote,
  source,
  panel,
}: {
  item: ReturnType<typeof summaryPage>;
  projectId: ProjectId;
  occurrence?: number;
  query: string;
  quote?: Quote;
  source?: MessageFocus;
  panel?: RefObject<HTMLDivElement | null>;
}) {
  const { t, locale } = useI18n();
  const body = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (occurrence === undefined || !query || !body.current) return;
    return highlightMatch(body.current, query, occurrence, panel?.current ?? undefined);
  }, [occurrence, query, panel]);
  const openFold =
    occurrence === undefined ? undefined : compactionMatchFold(item, occurrence, query, locale);
  const sections = orderedCompactionSections(item.sections);
  return (
    <>
      {" "}
      {quote && (
        <SelectionQuote
          scope={body}
          quote={quote}
          format={(range, text) => ({ text: selectionText(range, text), source })}
        />
      )}
      <article ref={body} className="summary-prose">
        {item.text.trim() && <Markdown source={item.text} />}
        {sections.length > 0 && (
          <div className="compaction-folds">
            {sections.map(({ id, section }, foldIndex) => {
              const parts = compactionSectionParts(section.kind, section.text, locale);
              return (
                <details
                  key={id}
                  className="compaction-fold"
                  open={openFold === foldIndex || undefined}
                >
                  <summary data-find-skip>{t(compactionSectionLabelKey(section.kind))}</summary>
                  <div className="compaction-fold-content">
                    {section.kind === "ticket" && section.ticketId && (
                      <CompactionTicketRef projectId={projectId} ticketId={section.ticketId} />
                    )}
                    {parts.map((part, offset) => {
                      const key = `${part.kind}:${offset}`;
                      if (part.kind === "markdown")
                        return <Markdown key={key} source={part.text} />;
                      if (part.kind === "note")
                        return (
                          <p key={key} className="compaction-note" data-find-skip>
                            {t(part.textKey)}
                          </p>
                        );
                      return (
                        <div key={key} className="compaction-source-meta" data-find-skip>
                          {t("Router")} {part.label}
                        </div>
                      );
                    })}
                  </div>
                </details>
              );
            })}
          </div>
        )}
      </article>
    </>
  );
}
