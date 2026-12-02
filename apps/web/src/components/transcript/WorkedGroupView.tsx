import { ChevronRightIcon } from "@earendil-works/elanor-icons-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { formatClock, formatDurationMs, formatTime, shortPath } from "../../lib/format.ts";
import { useI18n } from "../../lib/i18n.ts";
import {
  activitySummary,
  closedWorkedItems,
  type DisplayItem,
  editSummary,
  workedWorkItems,
} from "../../lib/transcript.ts";
import { EvTooltip } from "../EvTooltip.tsx";
import { ChatDuration } from "./ChatDuration.tsx";
import { useAutoExpandDisclosure } from "./useAutoExpandDisclosure.ts";
import { InsideWorkedContext } from "./WorkedContext.ts";

export function WorkedGroupView({
  item,
  highlightKey,
  registerNode,
  renderChild,
}: {
  readonly item: Extract<DisplayItem, { kind: "worked" }>;
  readonly highlightKey?: string;
  readonly registerNode?: (el: HTMLElement | null) => void;
  readonly renderChild: (
    child: DisplayItem,
    revealedEditKey?: string,
    flashEditKey?: string,
  ) => ReactNode;
}) {
  const { t } = useI18n();
  const isLive = item.live === true;
  const fallbackStartRef = useRef<number>(item.startedAt ?? Date.now());
  if (item.startedAt !== undefined && item.startedAt < fallbackStartRef.current) {
    fallbackStartRef.current = item.startedAt;
  }
  const startMs = item.startedAt ?? fallbackStartRef.current;

  const [revealedEditKey, setRevealedEditKey] = useState<string | undefined>(undefined);
  const [flashEditKey, setFlashEditKey] = useState<string | undefined>(undefined);
  const [pathsOpen, setPathsOpen] = useState(false);

  const [open, setOpen] = useAutoExpandDisclosure(isLive, {
    initialOpen: isLive,
    forceOpen: revealedEditKey !== undefined,
  });

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickChildrenRef = useRef(true);
  const [topFade, setTopFade] = useState(false);

  useEffect(() => {
    if (flashEditKey === undefined) return;
    const timer = window.setTimeout(() => {
      setFlashEditKey(undefined);
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [flashEditKey]);

  const workItems = workedWorkItems(item);
  const visibleOutside = closedWorkedItems(item);
  const summaryText = activitySummary(item.activity);
  const edits = editSummary(item.items);

  const syncChildrenScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    setTopFade(el.scrollTop > 8);
    stickChildrenRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
  };

  const childCount = workItems.length;
  useEffect(() => {
    void childCount;
    if (!open) return;
    const el = scrollRef.current;
    if (!el) return;
    if (isLive && stickChildrenRef.current) {
      el.scrollTop = el.scrollHeight;
    }
    setTopFade(el.scrollTop > 8);
  }, [open, isLive, childCount]);

  const toggleOpen = () => {
    const next = !open;
    if (!next) {
      setRevealedEditKey(undefined);
      setFlashEditKey(undefined);
    }
    setOpen(next);
  };

  const revealEdit = (key: string) => {
    setRevealedEditKey(key);
    setFlashEditKey(key);
    setOpen(true);
  };

  const clock = item.startedAt !== undefined ? formatClock(item.startedAt) : "";
  const fullClock = item.startedAt !== undefined ? formatTime(item.startedAt) : "";

  return (
    <div
      ref={registerNode}
      className={`ev-worked${highlightKey === item.key ? " ev-find-current" : ""}`}
      data-item-key={item.key}
      data-live={isLive || undefined}
      data-open={open || undefined}
    >
      <div className="ev-worked-head">
        <button
          type="button"
          className="ev-worked-toggle"
          aria-expanded={open}
          onClick={toggleOpen}
        >
          <ChevronRightIcon width={15} height={15} className="ev-proc-chev" />
          <span className={`ev-proc-label${isLive ? " ev-shiny" : ""}`}>
            {isLive ? (
              <>
                {t("transcript.worked.workingFor")}{" "}
                <ChatDuration startMs={startMs} className="ev-worked-timer" />
              </>
            ) : item.ms !== undefined && item.ms >= 1000 ? (
              t("transcript.worked.elapsed", { duration: formatDurationMs(item.ms) })
            ) : (
              t("transcript.worked.done")
            )}
          </span>
          {summaryText && <span className="ev-truncate ev-worked-sub">· {summaryText}</span>}
        </button>

        {!open && edits && (
          <EvTooltip
            content={t("transcript.worked.filesEditedTitle", { count: edits.files })}
            side="top"
          >
            <button
              type="button"
              className="ev-diffstat ev-num"
              aria-expanded={pathsOpen}
              onClick={() => setPathsOpen((prev) => !prev)}
            >
              {edits.added > 0 && <span className="ev-plus">+{edits.added}</span>}
              {edits.removed > 0 && <span className="ev-minus">−{edits.removed}</span>}
              <ChevronRightIcon
                width={13}
                height={13}
                className={`ev-worked-paths-chev${pathsOpen ? " open" : ""}`}
              />
            </button>
          </EvTooltip>
        )}

        {clock && (
          <EvTooltip content={fullClock} side="top">
            <time className="ev-worked-time ev-mono ev-num">{clock}</time>
          </EvTooltip>
        )}
      </div>

      {!open && pathsOpen && edits && (
        <div className="ev-worked-paths">
          {edits.paths.map((p) => (
            <EvTooltip key={p.key} content={p.path} side="top">
              <button
                type="button"
                className="ev-tab-link ev-worked-path-btn"
                onClick={() => revealEdit(p.key)}
              >
                <span className="ev-mono ev-truncate ev-proc-summary-mono">
                  {shortPath(p.path)}
                </span>
                <span className="ev-mono ev-num ev-worked-path-counts">
                  {p.added > 0 && <span className="ev-plus">+{p.added}</span>}
                  {p.removed > 0 && <span className="ev-minus">−{p.removed}</span>}
                </span>
              </button>
            </EvTooltip>
          ))}
        </div>
      )}

      {open && workItems.length > 0 && (
        <div className="ev-worked-body">
          <button
            type="button"
            className="ev-collapse-rail-btn"
            data-tone={item.hasError ? "danger" : undefined}
            aria-label={t("transcript.worked.collapseRail")}
            onClick={toggleOpen}
          >
            <span className="ev-collapse-rail-line" aria-hidden="true" />
          </button>
          <div
            ref={scrollRef}
            className="ev-worked-children-scroll"
            data-top-fade={topFade || undefined}
            onScroll={syncChildrenScroll}
          >
            <InsideWorkedContext.Provider value={true}>
              <div className="ev-worked-children-list">
                {workItems.map((child) => renderChild(child, revealedEditKey, flashEditKey))}
              </div>
            </InsideWorkedContext.Provider>
          </div>
        </div>
      )}

      {visibleOutside.map((child) => renderChild(child, revealedEditKey, flashEditKey))}
    </div>
  );
}
