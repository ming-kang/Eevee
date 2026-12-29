import { type TicketId, ticketTitle } from "@eevee/protocol";
import {
  Check,
  ChevronDown,
  FileText,
  History,
  PanelLeftOpen,
  PanelRightOpen,
  PanelsTopLeft,
  Settings,
  SquareTerminal,
  X,
} from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { runAction, useAction } from "../lib/workbench-actions.ts";
import type { ProjectRoute } from "../route.ts";
import { getRoute, navigate } from "../router-store.ts";
import { useTicket } from "../store/ticket-store.ts";
import { TasksHeaderButton } from "../surfaces/tasks/TasksHeaderButton.tsx";
import { IconButton, MenuButton } from "../ui/index.ts";
import { useLabels } from "./labels.ts";
import { historyFor, type Tab, tabId, tabTitle, visibleTabs } from "./tabs.ts";

function TicketName({
  route,
  ticketId,
  active,
}: {
  route: ProjectRoute;
  ticketId: TicketId;
  active: boolean;
}) {
  const { ticket } = useTicket(route.projectId, ticketId, { active });
  const title = ticket && ticketTitle(ticket.content);
  useLayoutEffect(() => {
    if (title && route === getRoute()) historyFor(route.projectId).visit(route, title);
  }, [route, title]);
  return null;
}

function tabIcon(route: ProjectRoute) {
  if (route.view === "ticket")
    return <span className="wb-ticket-no">#{route.ticketId.slice(2)}</span>;
  const Icon = {
    board: PanelsTopLeft,
    file: FileText,
    history: History,
    tasks: SquareTerminal,
    settings: Settings,
  }[route.view];
  return <Icon size={16} aria-hidden="true" />;
}

function displayPath(tab: Tab, title: string) {
  const { view, ws, path } = tab.route;
  return view === "file" && path ? [ws, path].filter(Boolean).join(" · ") : title;
}

function WorkTab({ tab, current, onClose }: { tab: Tab; current: boolean; onClose?: () => void }) {
  const t = useLabels();
  const title = tabTitle(tab, t);
  const caption = tab.route.view === "ticket" ? tab.title || t.ticket : title;
  const full = displayPath(tab, title);
  return (
    <div className="wb-tab" data-current={current}>
      <button
        type="button"
        className="wb-tab-select"
        title={full}
        aria-label={title}
        aria-current={current ? "page" : undefined}
        onClick={() => navigate(tab.route)}
        onAuxClick={(e) => {
          if (e.button === 1) onClose?.();
        }}
        onKeyDown={(e) => {
          if (e.key === "Delete" && onClose) {
            e.preventDefault();
            onClose();
          }
        }}
      >
        {tabIcon(tab.route)}
        <span className="wb-truncate">{caption}</span>
      </button>
      {onClose && (
        <IconButton
          size="sm"
          className="wb-close"
          aria-label={`${t.close} ${title}`}
          onClick={onClose}
        >
          <X size={13} aria-hidden="true" />
        </IconButton>
      )}
    </div>
  );
}

function OpenTabs({ route, projectTitle }: { route: ProjectRoute; projectTitle: string }) {
  const t = useLabels();
  const holder = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  const history = historyFor(route.projectId);
  const tabs = useSyncExternalStore(history.subscribe, history.snapshot);
  const current = tabId(route);
  const { visible, overflow } = visibleTabs(tabs, current, available);
  const board = tabs.open[0];
  const active = tabs.open.find((tab) => tab.id === current);
  useLayoutEffect(() => {
    const node = holder.current;
    if (!node) return;
    const measure = () => {
      if (node.clientWidth) setAvailable(node.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (getRoute() === route) history.visit(route);
  }, [history, route]);
  useLayoutEffect(() => {
    if (active) document.title = `${tabTitle(active, t)} · ${projectTitle} · Eevee`;
  }, [active, t, projectTitle]);
  useAction("reopen-tab", () => {
    const tab = history.snapshot().closed[0];
    if (tab) navigate(tab.route);
  });
  function close(tab: Tab) {
    if (getRoute() !== route) return;
    history.close(tab.id);
    if (current === tab.id) navigate(history.latest());
    requestAnimationFrame(() => {
      if (document.activeElement === document.body)
        holder.current
          ?.closest("nav")
          ?.querySelector<HTMLButtonElement>("[aria-current=page]")
          ?.focus({ preventScroll: true });
    });
  }
  return (
    <nav className="wb-tabs" aria-label={t.tabs}>
      {board && <WorkTab tab={board} current={current === "board"} />}
      <div className="wb-tab-space" ref={holder}>
        {visible.map((tab) => (
          <WorkTab tab={tab} key={tab.id} current={current === tab.id} onClose={() => close(tab)} />
        ))}
        {overflow && (
          <MenuButton
            className="wb-overflow"
            label={t.tabs}
            items={tabs.open.slice(1).map((tab) => ({
              label: displayPath(tab, tabTitle(tab, t)),
              icon: current === tab.id ? <Check size={16} /> : tabIcon(tab.route),
              onSelect: () => navigate(tab.route),
            }))}
          >
            <ChevronDown size={16} />
          </MenuButton>
        )}
      </div>
    </nav>
  );
}

function Restore({ side, children }: { side: "sidebar" | "chat"; children: ReactNode }) {
  const t = useLabels();
  return (
    <IconButton
      aria-label={side === "sidebar" ? t.showSidebar : t.showChat}
      onClick={() => runAction(side === "sidebar" ? "show-sidebar" : "show-chat")}
    >
      {children}
    </IconButton>
  );
}

export function TabBar({
  route,
  title,
  visible,
  compact,
}: {
  route: ProjectRoute;
  title: string;
  visible: { sidebar: boolean; chat: boolean; center: boolean };
  compact: boolean;
}) {
  return (
    <header className="app-heading">
      {!compact && !visible.sidebar && (
        <Restore side="sidebar">
          <PanelLeftOpen size={17} />
        </Restore>
      )}
      <OpenTabs route={route} projectTitle={title} />
      {route.view === "ticket" && (
        <TicketName route={route} ticketId={route.ticketId} active={visible.center} />
      )}
      {visible.center && <TasksHeaderButton projectId={route.projectId} />}
      {!compact && !visible.chat && (
        <Restore side="chat">
          <PanelRightOpen size={17} />
        </Restore>
      )}
    </header>
  );
}
