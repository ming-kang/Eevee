import { InboxIcon, ViewSidebarIcon } from "@earendil-works/elanor-icons-react";
import { IconButton, SegmentedControl } from "@earendil-works/elanor-react";
import type { InboxItem, ProjectId, ProjectState, TicketId, TicketView } from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../lib/i18n.ts";
import { SHORTCUT_PRIORITY, useShortcutLayer } from "../../lib/shortcut-stack.ts";
import {
  countInboxKinds,
  filterInboxItemsByKind,
  type InboxKindFilter,
  partitionInboxItems,
} from "../../lib/workbench-state.ts";
import { EvTooltip } from "../EvTooltip.tsx";
import {
  QuestionInboxCard,
  ResolvedInboxCard,
  ReviewOrFailureInboxCard,
} from "./InboxItemCards.tsx";

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function InboxStage({
  projectId,
  projectState,
  inspectorOpen,
  onToggleInspector,
  onInboxUpdated,
  onTicketUpdated,
  onOpenTicket,
  onInspectTicket,
}: {
  readonly projectId: ProjectId;
  readonly projectState: ProjectState | undefined;
  readonly inspectorOpen: boolean;
  readonly onToggleInspector: () => void;
  readonly onInboxUpdated: (updated: InboxItem) => void;
  readonly onTicketUpdated: (updated: TicketView) => void;
  readonly onOpenTicket: (ticketId: TicketId) => void;
  readonly onInspectTicket: (ticketId: TicketId) => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<"pending" | "resolved">("pending");
  const [kindFilter, setKindFilter] = useState<InboxKindFilter>("all");
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const { pending, resolved } = useMemo(
    () => partitionInboxItems(projectState?.inbox ?? []),
    [projectState],
  );

  const kindCounts = useMemo(() => countInboxKinds(pending), [pending]);

  useEffect(() => {
    if (kindFilter !== "all" && kindCounts[kindFilter] === 0) {
      setKindFilter("all");
    }
  }, [kindCounts, kindFilter]);

  const visiblePending = useMemo(
    () => filterInboxItemsByKind(pending, kindFilter),
    [pending, kindFilter],
  );

  const ticketsById = useMemo(
    () => new Map((projectState?.tickets ?? []).map((tv) => [tv.ticket.id, tv])),
    [projectState],
  );

  const effectiveFocusedId = useMemo(() => {
    if (visiblePending.length === 0) return null;
    if (focusedId && visiblePending.some((item) => item.id === focusedId)) {
      return focusedId;
    }
    return visiblePending[0]?.id ?? null;
  }, [focusedId, visiblePending]);

  const focusedIndex = useMemo(() => {
    if (!effectiveFocusedId) return -1;
    return visiblePending.findIndex((item) => item.id === effectiveFocusedId);
  }, [effectiveFocusedId, visiblePending]);

  const scrollCardIntoView = useCallback((id: string) => {
    const node = cardRefs.current.get(id);
    if (!node) return;
    node.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, []);

  const moveFocus = useCallback(
    (delta: number) => {
      if (visiblePending.length === 0) return;
      const start = Math.max(focusedIndex, 0);
      const nextIndex = Math.max(0, Math.min(visiblePending.length - 1, start + delta));
      const next = visiblePending[nextIndex];
      if (!next) return;
      setFocusedId(next.id);
      scrollCardIntoView(next.id);
    },
    [focusedIndex, scrollCardIntoView, visiblePending],
  );

  const handleInboxHandled = useCallback(
    (updated: InboxItem) => {
      const idx = visiblePending.findIndex((item) => item.id === updated.id);
      if (idx !== -1 && updated.status !== "pending") {
        const nextItem = visiblePending[idx + 1] ?? visiblePending[idx - 1];
        setFocusedId(nextItem?.id ?? null);
        if (nextItem) {
          requestAnimationFrame(() => scrollCardIntoView(nextItem.id));
        }
      }
      onInboxUpdated(updated);
    },
    [onInboxUpdated, scrollCardIntoView, visiblePending],
  );

  useShortcutLayer({
    id: `inbox-stage:${projectId}`,
    active: tab === "pending" && visiblePending.length > 0,
    priority: SHORTCUT_PRIORITY.PAGE,
    onKeyDown: (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return false;
      if (isEditableElement(event.target)) return false;
      const key = event.key.toLowerCase();
      if (key === "j") {
        event.preventDefault();
        moveFocus(1);
        return true;
      }
      if (key === "k") {
        event.preventDefault();
        moveFocus(-1);
        return true;
      }
      return false;
    },
  });

  const showKindFilter = tab === "pending" && kindCounts.distinctKinds > 1;
  const showProgress = tab === "pending" && visiblePending.length > 0 && focusedIndex >= 0;

  return (
    <section className="ev-page">
      <header className="ev-stage-header">
        <div className="ev-stage-header-lead">
          <InboxIcon width={17} height={17} />
          <h1 className="ev-page-title">{t("nav.inbox")}</h1>
          {showProgress && (
            <span className="ev-inbox-progress ev-num">
              {focusedIndex + 1} / {visiblePending.length}
            </span>
          )}
        </div>

        <div className="ev-stage-header-actions">
          <SegmentedControl.Root
            density="compact"
            value={[tab]}
            onValueChange={(vals) => {
              const next = vals[0];
              if (next === "pending" || next === "resolved") setTab(next);
            }}
          >
            <SegmentedControl.Item value="pending">
              {t("inbox.tab.pending", { count: pending.length })}
            </SegmentedControl.Item>
            <SegmentedControl.Item value="resolved">
              {t("inbox.tab.resolved", { count: resolved.length })}
            </SegmentedControl.Item>
          </SegmentedControl.Root>

          <EvTooltip
            content={inspectorOpen ? t("app.collapseInspector") : t("app.expandInspector")}
            side="bottom"
          >
            <IconButton
              aria-label={inspectorOpen ? t("app.collapseInspector") : t("app.expandInspector")}
              aria-pressed={inspectorOpen}
              className={inspectorOpen ? "ev-icon-btn-active" : undefined}
              onClick={onToggleInspector}
            >
              <ViewSidebarIcon width={17} height={17} />
            </IconButton>
          </EvTooltip>
        </div>
      </header>

      {showKindFilter && (
        <div className="ev-inbox-filter-bar" role="toolbar" aria-label={t("inbox.filterLabel")}>
          {(
            [
              { key: "all", label: t("inbox.filter.all"), count: pending.length },
              { key: "question", label: t("inbox.filter.question"), count: kindCounts.question },
              { key: "review", label: t("inbox.filter.review"), count: kindCounts.review },
              { key: "failure", label: t("inbox.filter.failure"), count: kindCounts.failure },
            ] as const
          )
            .filter((entry) => entry.key === "all" || entry.count > 0)
            .map((entry) => (
              <button
                key={entry.key}
                type="button"
                className="ev-inbox-filter-pill"
                data-active={kindFilter === entry.key || undefined}
                onClick={() => setKindFilter(entry.key)}
              >
                <span>{entry.label}</span>
                <span className="ev-num">{entry.count}</span>
              </button>
            ))}
          <span className="ev-inbox-kbd-hint ev-push-end">{t("inbox.keyboardHint")}</span>
        </div>
      )}

      <div className="ev-page-scroll">
        <div className="ev-inbox-stage-list">
          {tab === "pending" ? (
            visiblePending.length === 0 ? (
              <div className="ev-stage-empty">
                <span className="ev-inline-muted">{t("inbox.emptyPendingTitle")}</span>
              </div>
            ) : (
              visiblePending.map((item) => {
                const tv = item.ticketId ? ticketsById.get(item.ticketId) : undefined;
                const focused = item.id === effectiveFocusedId;
                return (
                  <div
                    key={item.id}
                    ref={(node) => {
                      if (node) cardRefs.current.set(item.id, node);
                      else cardRefs.current.delete(item.id);
                    }}
                    onFocusCapture={() => setFocusedId(item.id)}
                    onPointerDownCapture={() => setFocusedId(item.id)}
                  >
                    {item.payload.kind === "question" ? (
                      <QuestionInboxCard
                        projectId={projectId}
                        item={
                          item as InboxItem & { readonly payload: { readonly kind: "question" } }
                        }
                        ticketView={tv}
                        focused={focused}
                        onInboxUpdated={handleInboxHandled}
                        onOpenTicket={onOpenTicket}
                        onInspectTicket={onInspectTicket}
                      />
                    ) : (
                      <ReviewOrFailureInboxCard
                        projectId={projectId}
                        item={
                          item as InboxItem & {
                            readonly payload:
                              | { readonly kind: "review" }
                              | { readonly kind: "failure" };
                          }
                        }
                        ticketView={tv}
                        focused={focused}
                        onInboxUpdated={handleInboxHandled}
                        onTicketUpdated={onTicketUpdated}
                        onOpenTicket={onOpenTicket}
                        onInspectTicket={onInspectTicket}
                      />
                    )}
                  </div>
                );
              })
            )
          ) : resolved.length === 0 ? (
            <div className="ev-empty-box">{t("inbox.emptyResolved")}</div>
          ) : (
            resolved.map((item) => (
              <ResolvedInboxCard
                key={item.id}
                item={item}
                ticketView={item.ticketId ? ticketsById.get(item.ticketId) : undefined}
                onOpenTicket={onOpenTicket}
                onInspectTicket={onInspectTicket}
              />
            ))
          )}
        </div>
      </div>
    </section>
  );
}
