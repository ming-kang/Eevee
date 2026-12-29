import { Folder, MessageSquare, PanelsTopLeft, SquareTerminal } from "lucide-react";
import { type CSSProperties, useEffect, useState, useSyncExternalStore } from "react";
import { useAction } from "../lib/workbench-actions.ts";
import type { ProjectRoute } from "../route.ts";
import { getRoute, navigate } from "../router-store.ts";
import { useLabels } from "./labels.ts";
import { columns, panelRoute, preferences, type Side, singlePane } from "./layout.ts";
import { recall, remember } from "./storage.ts";
import { historyFor } from "./tabs.ts";

const key = "eevee:workbench-layout";
function subscribe(listener: () => void) {
  window.addEventListener("resize", listener);
  return () => window.removeEventListener("resize", listener);
}

export function usePanes(route: ProjectRoute) {
  const width = useSyncExternalStore(subscribe, () => window.innerWidth);
  const compact = width <= singlePane;
  const [prefs, save] = useState(() => preferences(recall(key)));
  const [dragging, drag] = useState<Side>();
  const selected = route.panel ?? (route.view === "board" && route.entry ? "chat" : undefined);
  const hidden = {
    hideSidebar: prefs.hideSidebar && selected !== "sidebar",
    hideChat: prefs.hideChat && selected !== "chat",
  };
  const sizes = columns(width, { ...prefs, ...hidden });
  const visible = {
    sidebar: compact ? selected === "sidebar" : !hidden.hideSidebar,
    chat: compact ? selected === "chat" : !hidden.hideChat,
    center: !compact || !selected,
  };
  useEffect(() => {
    if (!dragging) remember(key, JSON.stringify(prefs));
  }, [prefs, dragging]);
  function show(side: Side, enabled: boolean) {
    const live = getRoute();
    const current = live.projectId === route.projectId ? (live as ProjectRoute) : route;
    if (compact) {
      if (visible[side] !== enabled)
        navigate(panelRoute(current, enabled ? side : undefined), {
          replace: Boolean(current.panel),
        });
      return;
    }
    const liveSelected =
      current.panel ?? (current.view === "board" && current.entry ? "chat" : undefined);
    if (!enabled && liveSelected === side)
      navigate({ ...current, panel: undefined, entry: undefined }, { replace: true });
    const pref = side === "sidebar" ? "hideSidebar" : "hideChat";
    save((prev) => (prev[pref] === !enabled ? prev : { ...prev, [pref]: !enabled }));
  }
  useAction("toggle-chat", () => show("chat", !visible.chat));
  useAction("show-chat", () => show("chat", true));
  useAction("toggle-sidebar", () => show("sidebar", !visible.sidebar));
  useAction("show-sidebar", () => show("sidebar", true));
  const style = {
    "--wb-left": `${sizes.sidebar.size}px`,
    "--wb-right": `${sizes.chat.size}px`,
  } as CSSProperties;
  const resize = (side: Side, requested?: number) => {
    const { min, max } = sizes[side];
    const size =
      requested === undefined ? undefined : Math.max(min, Math.min(max, Math.round(requested)));
    save((prev) => (prev[side] === size ? prev : { ...prev, [side]: size }));
  };
  return { visible, compact, style, dragging, drag, sizes, resize, selected };
}

export function Divider({ side, panes }: { side: Side; panes: ReturnType<typeof usePanes> }) {
  const t = useLabels();
  if (panes.compact || !panes.visible[side]) return null;
  const left = side === "sidebar";
  const { size, min, max } = panes.sizes[side];
  return (
    <hr
      className="wb-divider"
      aria-orientation="vertical"
      aria-label={left ? t.sidebar : t.chatPanel}
      title={t.resize}
      aria-controls={side}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={size}
      tabIndex={0}
      data-side={side}
      data-dragging={panes.dragging === side}
      onPointerDown={(e) => {
        if (e.button !== 0 || !e.isPrimary) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        panes.drag(side);
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId))
          panes.resize(side, left ? e.clientX : window.innerWidth - e.clientX);
      }}
      onLostPointerCapture={() => panes.drag(undefined)}
      onDoubleClick={() => panes.resize(side)}
      onKeyDown={(e) => {
        if (e.key === "Home" || e.key === "End") panes.resize(side, e.key === "Home" ? min : max);
        else if (e.key === "ArrowLeft" || e.key === "ArrowRight")
          panes.resize(side, size + ((e.key === "ArrowRight") === left ? 12 : -12));
        else return;
        e.preventDefault();
      }}
    />
  );
}

export function MobileNav({ route, selected }: { route: ProjectRoute; selected?: Side }) {
  const t = useLabels();
  const { projectId, view } = route;
  const work =
    view === "tasks" ? historyFor(projectId).snapshot().open[0]?.route : panelRoute(route);
  const fileName =
    view === "file" && route.path ? route.path.split(/[\\/]/).at(-1) || t.file : t[view];
  const tabs = [
    ["sidebar", t.fileTree, Folder, panelRoute(route, "sidebar")],
    ["work", view === "tasks" ? t.board : fileName, PanelsTopLeft, work],
    [
      "tasks",
      t.tasks,
      SquareTerminal,
      view === "tasks" ? panelRoute(route) : { projectId, view: "tasks" as const },
    ],
    ["chat", t.chat, MessageSquare, panelRoute(route, "chat")],
  ] as const;
  const active = selected ?? (view === "tasks" ? "tasks" : "work");
  return (
    <nav className="app-bottom" aria-label={t.navigation}>
      {tabs.map(([id, label, Icon, target]) => (
        <button
          key={id}
          type="button"
          aria-current={id === active ? "page" : undefined}
          onClick={() => target && navigate(target, { replace: Boolean(route.panel) })}
        >
          <Icon size={17} aria-hidden="true" />
          <span>{label}</span>
        </button>
      ))}
    </nav>
  );
}
