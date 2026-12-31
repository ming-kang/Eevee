import { projectFileRoots, type TicketId, ticketTitle } from "@eevee/protocol";
import {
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
import { useProjects } from "../store/projects-store.ts";
import { useTicket } from "../store/ticket-store.ts";
import { TasksHeaderButton } from "../surfaces/tasks/TasksHeaderButton.tsx";
import { IconButton, MenuButton } from "../ui/index.ts";
import { projectAlerts, useLabels } from "./labels.ts";
import { ProjectMenu } from "./Sidebar.tsx";
import {
  historyFor,
  type Tab,
  tabDetail,
  tabId,
  tabLabels,
  tabTitle,
  visibleTabs,
} from "./tabs.ts";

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

function WorkTab({
  tab,
  current,
  label,
  caption,
  full,
  onClose,
}: {
  tab: Tab;
  current: boolean;
  label: string;
  caption: string;
  full: string;
  onClose?: () => void;
}) {
  const t = useLabels();
  return (
    <div className="wb-tab" data-current={current} data-tab-id={tab.id}>
      <button
        type="button"
        className="wb-tab-select"
        title={full}
        aria-label={label}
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
          aria-label={`${t.close} ${label}`}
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
  const measurer = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  const [widths, setWidths] = useState<ReadonlyMap<string, number>>(() => new Map());
  const history = historyFor(route.projectId);
  const tabs = useSyncExternalStore(history.subscribe, history.snapshot);
  const project = useProjects().projects.find((item) => item.id === route.projectId);
  const roots = project ? projectFileRoots(project) : undefined;
  const current = tabId(route);
  const { visible, overflow } = visibleTabs(tabs, current, available, widths, 36);
  const board = tabs.open[0];
  const active = tabs.open.find((tab) => tab.id === current);
  const names = tabLabels(tabs.open, t, roots);
  const parts = (tab: Tab) => {
    const label = names.get(tab.id) ?? tabTitle(tab, t);
    const caption = tab.route.view === "ticket" ? tab.title || t.ticket : label;
    return { label, caption, full: tabDetail(tab, t, roots) };
  };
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
  const measured = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const node = measurer.current;
    if (!node) return;
    const openIds = new Set(tabs.open.map((tab) => tab.id));
    for (const id of measured.current.keys()) {
      if (!openIds.has(id)) measured.current.delete(id);
    }
    const read = (items: Iterable<Element>) => {
      const next = new Map(measured.current);
      for (const item of items) {
        if (!(item instanceof HTMLElement)) continue;
        const id = item.dataset.measureId;
        const tab = item.querySelector<HTMLElement>(".wb-tab");
        if (id && tab) next.set(id, tab.getBoundingClientRect().width);
      }
      measured.current = next;
      setWidths((prev) =>
        prev.size === next.size &&
        [...next].every(([id, width]) => Math.abs((prev.get(id) ?? 0) - width) < 1)
          ? prev
          : next,
      );
    };
    const readEverything = () => read(node.querySelectorAll("[data-measure-id]"));
    readEverything();
    const observer = new ResizeObserver((entries) => {
      read(entries.map((entry) => entry.target));
    });
    for (const item of Array.from(node.children)) observer.observe(item);
    let live = true;
    if (document.fonts)
      void document.fonts.ready
        .then(() => {
          if (live) readEverything();
        })
        .catch(() => {});
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [tabs.open]);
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
    const itemsBefore = Array.from(
      holder.current?.querySelectorAll<HTMLElement>("[data-tab-id]") ?? [],
    );
    const index = itemsBefore.findIndex((item) => item.dataset.tabId === tab.id);
    const hadFocus = itemsBefore[index]?.contains(document.activeElement) ?? false;
    history.close(tab.id);
    if (current === tab.id) navigate(history.latest(), { replace: true });
    if (!hadFocus && document.activeElement !== document.body) return;
    requestAnimationFrame(() => {
      const items = Array.from(
        holder.current?.querySelectorAll<HTMLElement>("[data-tab-id]") ?? [],
      );
      const target = items[Math.min(Math.max(index, 0), items.length - 1)];
      const button = target
        ? target.querySelector<HTMLButtonElement>(".wb-tab-select")
        : holder.current
            ?.closest("nav")
            ?.querySelector<HTMLButtonElement>('[aria-current="page"], .wb-tab-select');
      button?.focus({ preventScroll: true });
    });
  }
  return (
    <>
      <nav className="wb-tabs" aria-label={t.tabs}>
        {board && <WorkTab tab={board} current={current === "board"} {...parts(board)} />}
        <div className="wb-tab-space" ref={holder}>
          {visible.map((tab) => (
            <WorkTab
              tab={tab}
              key={tab.id}
              current={current === tab.id}
              {...parts(tab)}
              onClose={() => close(tab)}
            />
          ))}
          {overflow && (
            <MenuButton
              className="wb-overflow"
              menuClassName="wb-tab-menu"
              label={t.moreTabs}
              items={tabs.open.slice(1).map((tab) => ({
                label: tabDetail(tab, t, roots),
                current: current === tab.id,
                onSelect: () => navigate(tab.route),
              }))}
            >
              <ChevronDown size={16} />
            </MenuButton>
          )}
        </div>
      </nav>
      <div className="wb-tab-measure" ref={measurer} aria-hidden="true">
        {tabs.open.slice(1).map((tab) => (
          <div
            key={tab.id}
            data-measure-id={tab.id}
            data-measure-current={current === tab.id || undefined}
          >
            <WorkTab tab={tab} current={false} {...parts(tab)} onClose={() => {}} />
          </div>
        ))}
      </div>
    </>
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

function ProjectEntry({
  route,
  visible,
  compact,
}: {
  route: ProjectRoute;
  visible: { sidebar: boolean; chat: boolean };
  compact: boolean;
}) {
  const state = useProjects();
  const project = state.projects.find((item) => item.id === route.projectId);
  const { alerts } = projectAlerts(state, route.projectId, !visible.chat);
  if (compact) {
    if (route.panel === "sidebar" || alerts.length === 0) return null;
  } else if (visible.sidebar) return null;
  return <ProjectMenu project={project} chatVisible={visible.chat} compactTrigger />;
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
      <ProjectEntry route={route} visible={visible} compact={compact} />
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
