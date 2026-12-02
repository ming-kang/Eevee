import { ArrowDownwardIcon } from "@earendil-works/elanor-icons-react";
import { Button } from "@earendil-works/elanor-react";
import type { EntryRecordPayload, ParsedConversationLive, TicketId } from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../lib/i18n.ts";
import { buildDisplayItems, findMatches, foldTurns, outlineEntries } from "../lib/transcript.ts";
import { ConversationOutline } from "./ConversationOutline.tsx";
import { EvTooltip } from "./EvTooltip.tsx";
import { FindBar } from "./FindBar.tsx";
import { TranscriptItemView } from "./TranscriptItemView.tsx";
import { ActivityDots } from "./transcript/ActivityDots.tsx";
import { deriveLiveActivity } from "./transcript/activity-state.ts";
import {
  computeScrollIndicators,
  didConversationTargetChange,
  nextScrollTopForContentUpdate,
} from "./transcript/scroll-state.ts";

export type TranscriptViewProps = {
  readonly targetKey: string;
  readonly entries: readonly EntryRecordPayload[];
  readonly live: ParsedConversationLive;
  readonly hasMoreOlder: boolean;
  readonly loadingOlder: boolean;
  readonly onLoadOlder: () => void;
  readonly onInspectTicket?: (ticketId: TicketId) => void;
  readonly onOpenTasks?: () => void;
  readonly findOpen?: boolean;
  readonly onCloseFind?: () => void;
  readonly needsAttention?: boolean;
  readonly emptyState?: React.ReactNode;
};

export function TranscriptView({
  targetKey,
  entries,
  live,
  hasMoreOlder,
  loadingOlder,
  onLoadOlder,
  onInspectTicket,
  onOpenTasks,
  findOpen = false,
  onCloseFind,
  needsAttention = false,
  emptyState,
}: TranscriptViewProps) {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const itemNodesRef = useRef(new Map<string, HTMLElement>());
  const stickRef = useRef(true);
  const [query, setQuery] = useState("");
  const [matchIdx, setMatchIdx] = useState(0);
  const [activeOutline, setActiveOutline] = useState(0);
  const [fadeTop, setFadeTop] = useState(false);
  const [fadeBottom, setFadeBottom] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const registerItemNode = useCallback((key: string, el: HTMLElement | null) => {
    if (el) itemNodesRef.current.set(key, el);
    else itemNodesRef.current.delete(key);
  }, []);

  const displayItems = useMemo(() => {
    const raw = buildDisplayItems(entries, live);
    return foldTurns(raw, live.busy);
  }, [entries, live]);

  const outline = useMemo(() => outlineEntries(displayItems), [displayItems]);
  const matches = useMemo(
    () => (findOpen ? findMatches(displayItems, query) : []),
    [displayItems, findOpen, query],
  );

  useEffect(() => {
    if (!findOpen) {
      setQuery("");
      setMatchIdx(0);
    }
  }, [findOpen]);

  useEffect(() => {
    void query;
    setMatchIdx(0);
  }, [query]);

  const activeMatchKey = matches[matchIdx]?.key;

  const jumpToKey = useCallback((key: string) => {
    const el = itemNodesRef.current.get(key);
    if (!el) return;
    stickRef.current = false;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
  }, []);

  const jumpToHeading = useCallback((headingId: string) => {
    const el = scrollRef.current?.querySelector<HTMLElement>(`[id="${CSS.escape(headingId)}"]`);
    if (!el) return;
    stickRef.current = false;
    el.scrollIntoView({ block: "start", behavior: "smooth" });
  }, []);

  useEffect(() => {
    if (activeMatchKey) jumpToKey(activeMatchKey);
  }, [activeMatchKey, jumpToKey]);

  const outlineRef = useRef(outline);
  outlineRef.current = outline;

  const syncScrollIndicators = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const indicators = computeScrollIndicators(el);
    setFadeTop(indicators.fadeTop);
    setFadeBottom(indicators.fadeBottom);
    setShowScrollBottom(indicators.showScrollBottom);
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = computeScrollIndicators(el).stick;
    syncScrollIndicators();
    const currentOutline = outlineRef.current;
    if (currentOutline.length >= 3) {
      const line = el.scrollTop + 120;
      let current = 0;
      currentOutline.forEach((entry, idx) => {
        const node = itemNodesRef.current.get(entry.key);
        if (node && node.offsetTop <= line) current = idx;
      });
      setActiveOutline(current);
    }
  }, [syncScrollIndicators]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior });
    setShowScrollBottom(false);
  }, []);

  const prevTargetRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!didConversationTargetChange(prevTargetRef.current, targetKey)) return;
    prevTargetRef.current = targetKey;
    stickRef.current = true;
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      syncScrollIndicators();
    }
  }, [targetKey, syncScrollIndicators]);

  useEffect(() => {
    const scrollEl = scrollRef.current;
    const innerEl = innerRef.current;
    if (!scrollEl || !innerEl) return;

    const keepAtBottom = () => {
      if (stickRef.current) {
        scrollEl.scrollTop = nextScrollTopForContentUpdate(true, scrollEl);
      }
      syncScrollIndicators();
    };

    const mo =
      typeof MutationObserver !== "undefined" ? new MutationObserver(keepAtBottom) : undefined;
    mo?.observe(innerEl, { childList: true, subtree: true, characterData: true });

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(keepAtBottom) : undefined;
    ro?.observe(innerEl);
    ro?.observe(scrollEl);

    keepAtBottom();

    return () => {
      mo?.disconnect();
      ro?.disconnect();
    };
  }, [syncScrollIndicators]);

  const scrollSignal = `${targetKey}:${displayItems.length}:${live.partialText.length}:${live.partialThinking.length}:${live.activeTools.length}`;
  useEffect(() => {
    void scrollSignal;
    const el = scrollRef.current;
    if (!el) return;
    if (stickRef.current) {
      el.scrollTop = nextScrollTopForContentUpdate(true, el);
    }
    syncScrollIndicators();
  }, [scrollSignal, syncScrollIndicators]);

  const isEmpty = displayItems.length === 0 && !live.busy && !hasMoreOlder;
  const liveActivity = useMemo(() => (live.busy ? deriveLiveActivity(live) : undefined), [live]);

  return (
    <div
      className="ev-transcript-wrap"
      data-fade-top={fadeTop || undefined}
      data-fade-bottom={fadeBottom || undefined}
    >
      {findOpen && onCloseFind && (
        <FindBar
          query={query}
          onQueryChange={setQuery}
          index={matchIdx}
          total={matches.length}
          onNext={() => matches.length > 0 && setMatchIdx((prev) => (prev + 1) % matches.length)}
          onPrev={() =>
            matches.length > 0 &&
            setMatchIdx((prev) => (prev - 1 + matches.length) % matches.length)
          }
          onClose={onCloseFind}
        />
      )}

      <ConversationOutline
        entries={outline}
        activeIndex={activeOutline}
        onPick={jumpToKey}
        onPickHeading={jumpToHeading}
      />

      <div ref={scrollRef} className="ev-transcript-scroll" onScroll={handleScroll}>
        <div ref={innerRef} className="ev-transcript-inner">
          {hasMoreOlder && (
            <div style={{ display: "flex", justifyContent: "center" }}>
              <Button
                hierarchy="secondary"
                density="compact"
                pending={loadingOlder}
                onClick={onLoadOlder}
              >
                {t("transcript.loadOlder")}
              </Button>
            </div>
          )}

          {isEmpty && emptyState}

          {displayItems.map((item) => (
            <TranscriptItemView
              key={item.key}
              item={item}
              onInspectTicket={onInspectTicket}
              onOpenTasks={onOpenTasks}
              highlightKey={activeMatchKey}
              registerItemNode={registerItemNode}
            />
          ))}

          {liveActivity && (
            <div className="ev-live-status" role="status" aria-live="polite">
              <ActivityDots pose={liveActivity.pose} className="ev-live-status-dots" />
              <span className="ev-shiny ev-truncate">{liveActivity.label}</span>
            </div>
          )}

          {live.runFailure && !live.busy && (
            <div className="ev-error-banner">
              {t("transcript.runInterrupted", { reason: live.runFailure.reason })}
              {live.runFailure.detail ? `: ${live.runFailure.detail}` : ""}
            </div>
          )}
        </div>
      </div>

      {showScrollBottom && (
        <div className="ev-scroll-bottom-wrap">
          <EvTooltip
            content={
              needsAttention
                ? t("transcript.scrollToBottomNeedsYou")
                : live.busy
                  ? t("transcript.scrollToBottomStreaming")
                  : t("transcript.scrollToBottom")
            }
            side="left"
          >
            <button
              type="button"
              className="ev-scroll-bottom-btn"
              data-streaming={live.busy || undefined}
              data-tone={needsAttention ? "accent" : undefined}
              aria-label={
                needsAttention
                  ? t("transcript.scrollToBottomNeedsYou")
                  : live.busy
                    ? t("transcript.scrollToBottomStreaming")
                    : t("transcript.scrollToBottom")
              }
              onClick={() => scrollToBottom("smooth")}
            >
              {needsAttention ? (
                <span className="ev-scroll-bottom-label">
                  {t("transcript.scrollToBottomNeedsYou")}
                </span>
              ) : liveActivity ? (
                <>
                  <ActivityDots pose={liveActivity.pose} compact />
                  <span className="ev-scroll-bottom-label">
                    {t("transcript.scrollToBottomLive")}
                  </span>
                </>
              ) : null}
              <ArrowDownwardIcon width={15} height={15} />
            </button>
          </EvTooltip>
        </div>
      )}
    </div>
  );
}
