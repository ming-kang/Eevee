import type { ProjectId, ProjectSummary } from "@eevee/protocol";
import {
  ChevronDown,
  CircleAlert,
  Command,
  MessageCircleQuestionMark,
  Moon,
  PanelLeft,
  Pencil,
  Plus,
  Settings,
  SquareTerminal,
  Sun,
} from "lucide-react";
import { runAction } from "../lib/workbench-actions.ts";
import { navigate } from "../router-store.ts";
import { useProjects } from "../store/projects-store.ts";
import { useThemeSettings } from "../store/settings-store.ts";
import { Button, IconButton, MenuButton, type MenuItem } from "../ui/index.ts";
import { projectAlerts, useLabels } from "./labels.ts";
import { openAlert } from "./open-alert.ts";
import { ProjectAvatar } from "./project-icons.tsx";
import { historyFor } from "./tabs.ts";

export function focusProjectButtonWhenIdle() {
  requestAnimationFrame(() => {
    if (document.querySelector("dialog[open]")) return;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    const button = Array.from(document.querySelectorAll<HTMLElement>(".wb-project")).find(
      (el) => el.getClientRects().length > 0,
    );
    button?.focus({ preventScroll: true });
  });
}

export function ProjectMenu({
  project,
  chatVisible = false,
  compactTrigger = false,
}: {
  project?: ProjectSummary;
  chatVisible?: boolean;
  compactTrigger?: boolean;
}) {
  const t = useLabels();
  const state = useProjects();
  const { projects, unreadable, error, refresh } = state;
  const { alerts, pending, failures } = projectAlerts(state, project?.id, !chatVisible);
  const hint =
    pending && failures
      ? t.attention(pending + failures)
      : pending
        ? t.pending(pending)
        : failures
          ? t.failedProjects(failures)
          : undefined;
  const items: MenuItem[] = alerts.map((alert) => {
    const { projectId, kind } = alert;
    const question = kind === "question";
    const reason = question ? t.pending(alert.count) : t.routerFailure;
    return {
      id: `${kind}:${projectId}`,
      label: `${reason} · ${alert.title}`,
      icon: question ? <MessageCircleQuestionMark size={16} /> : <CircleAlert size={16} />,
      onSelect: () => {
        openAlert(projectId, question ? alert.questionId : undefined);
        focusProjectButtonWhenIdle();
      },
    };
  });
  if (items.length) items.push("separator");
  for (const { id, title } of projects)
    items.push({
      id,
      label: title,
      current: id === project?.id,
      icon: <ProjectAvatar projectId={id} />,
      onSelect: () => {
        navigate(historyFor(id).latest());
        focusProjectButtonWhenIdle();
      },
    });
  for (const id of unreadable)
    items.push({ id, label: `${t.loadFailed} · ${id}`, disabled: true, onSelect: () => {} });
  if (error || unreadable.length) items.push({ label: t.retry, onSelect: refresh });
  if (items.length) items.push("separator");
  items.push({
    label: t.newProject,
    icon: <Plus size={16} />,
    onSelect: () => runAction("new-project"),
  });
  if (project)
    items.push({
      label: t.projectSettings,
      icon: <Pencil size={15} />,
      onSelect: () => navigate({ projectId: project.id, view: "settings", section: "project" }),
    });
  return (
    <MenuButton
      label={hint ? `${t.switchProject} · ${hint}` : t.switchProject}
      className={compactTrigger ? "wb-project wb-project-inline" : "wb-project"}
      items={items}
    >
      <ProjectAvatar projectId={project?.id} logo={!project} />
      {compactTrigger ? (
        hint && <span className="wb-project-attention">{hint}</span>
      ) : (
        <span className="wb-project-name">
          <span className="wb-truncate" title={project?.title}>
            {project?.title ?? "Eevee"}
          </span>
          {hint && <span className="wb-project-attention">{hint}</span>}
        </span>
      )}
      <ChevronDown size={14} aria-hidden="true" />
    </MenuButton>
  );
}

export function SidebarHeader({
  project,
  compact,
  chatVisible,
}: {
  project: ProjectSummary;
  compact: boolean;
  chatVisible: boolean;
}) {
  const t = useLabels();
  return (
    <header className="wb-brand">
      <ProjectMenu project={project} chatVisible={chatVisible} />
      {!compact && (
        <IconButton aria-label={t.hideSidebar} onClick={() => runAction("toggle-sidebar")}>
          <PanelLeft size={17} />
        </IconButton>
      )}
    </header>
  );
}

export function Tools({ projectId }: { projectId?: ProjectId }) {
  const t = useLabels();
  const { scheme, setPreference } = useThemeSettings();
  const dark = scheme === "dark";
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const modifier = mac ? "⌘" : "Ctrl+";
  const Terminal = mac ? Command : SquareTerminal;
  return (
    <footer className="wb-tools">
      <Button
        title={`${t.settings} (${modifier},)`}
        onClick={() => navigate({ projectId, view: "settings", section: "appearance" })}
      >
        <Settings size={16} aria-hidden="true" />
        {t.settings}
      </Button>
      <IconButton
        aria-label={t.commands}
        title={`${t.commands} (${modifier}K)`}
        onClick={() => runAction("commands")}
      >
        <Terminal size={16} />
      </IconButton>
      <IconButton
        aria-label={dark ? t.light : t.dark}
        onClick={() => setPreference(dark ? "light" : "dark")}
      >
        {dark ? <Sun size={16} /> : <Moon size={16} />}
      </IconButton>
    </footer>
  );
}
