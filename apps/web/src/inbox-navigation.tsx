import type { InboxItem, TicketSummary } from "@eevee/protocol";
import { Inbox as InboxIcon } from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import { type BoardSelection, ticketNoticeSelection } from "./board.ts";
import { shortcutLabel } from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import { inboxReviewRun } from "./inbox-index.ts";
import { InboxPanel } from "./inbox-panel.tsx";

export function useInboxNavigation({
  items,
  tickets,
  disabled,
  connectionError,
  closeMenu,
  navigate,
}: {
  items: readonly InboxItem[];
  tickets: readonly TicketSummary[];
  disabled: boolean;
  connectionError?: string;
  closeMenu: () => void;
  navigate: (selection?: BoardSelection) => void;
}) {
  const { t } = useI18n();
  const anchor = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(false);
  const [focus, setFocus] = useState<{ id: string }>();
  const pending = useMemo(
    () => items.reduce((count, item) => count + (item.status === "pending" ? 1 : 0), 0),
    [items],
  );
  const open = useCallback(() => {
    if (disabled) return;
    closeMenu();
    setVisible(true);
  }, [closeMenu, disabled]);

  function select(item: InboxItem) {
    setVisible(false);
    setFocus({ id: item.id });
    navigate(
      item.kind === "question" || !item.ticketId
        ? undefined
        : ticketNoticeSelection(item.ticketId, tickets, inboxReviewRun(item)),
    );
  }

  const indicator = useMemo(
    () =>
      pending > 0 &&
      !disabled && (
        <button
          type="button"
          className="icon relative"
          aria-haspopup="dialog"
          aria-expanded={visible}
          aria-label={t("{count} pending Inbox items", { count: pending })}
          title={t("{count} pending Inbox items", { count: pending })}
          onClick={open}
        >
          <InboxIcon />
          <span className="attention-dot absolute top-1 right-1" />
        </button>
      ),
    [pending, disabled, visible, open, t],
  );

  const trigger = (
    <button
      className="row"
      type="button"
      ref={anchor}
      aria-expanded={visible}
      aria-haspopup="dialog"
      aria-keyshortcuts="Alt+2"
      title={`${t("Inbox")} · ${shortcutLabel("Alt+2")}`}
      disabled={disabled}
      onClick={open}
    >
      <InboxIcon /> {t("Inbox")}
      {pending > 0 && <span className="badge">{pending}</span>}
    </button>
  );
  const panel = visible && !disabled && (
    <InboxPanel
      items={items}
      tickets={tickets}
      anchor={anchor}
      select={select}
      close={() => setVisible(false)}
      connectionError={connectionError}
    />
  );
  return { open, select, focus, trigger, indicator, panel };
}
