import type { ProjectId, ProjectSummary } from "@eevee/protocol";
import { ChevronDown, Plus } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useEscapeLayer } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import { hasOtherPendingQuestions, type ProjectActivity } from "./project-activity.ts";
import { ProjectAvatar } from "./project-avatar.tsx";
import { getProjectIcon } from "./project-client.ts";

function ProjectBadges({ summary }: { summary: ProjectActivity[string] | undefined }) {
  const { t } = useI18n();
  if (!summary) return null;
  const { runningTicketCount, pendingQuestionCount } = summary;
  if (!runningTicketCount && !pendingQuestionCount) return null;
  return (
    <span className="ml-auto flex shrink-0 items-center gap-2 text-xs tabular-nums">
      {runningTicketCount > 0 && (
        <span
          className="flex items-center gap-1 text-muted"
          title={t("{count} tickets running", { count: runningTicketCount })}
        >
          <span className="size-1.5 rounded-full bg-accent" aria-hidden="true" />
          {runningTicketCount}
        </span>
      )}
      {pendingQuestionCount > 0 && (
        <span
          className="rounded bg-[var(--ev-warning-soft)] px-1.5 text-[var(--ev-warning-fg)]"
          title={t("{count} pending questions", { count: pendingQuestionCount })}
        >
          {pendingQuestionCount}
        </span>
      )}
    </span>
  );
}

export function useProjectMenu({
  project,
  projects,
  activity,
  select,
  create,
}: {
  project: ProjectSummary;
  projects: readonly ProjectSummary[];
  activity: ProjectActivity;
  select: (id: ProjectId) => void;
  create: () => void;
}) {
  const { t } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const [titleWidth, setTitleWidth] = useState(0);
  const menu = useRef<HTMLDetailsElement>(null);
  const measure = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const title = measure.current;
    if (!title || !project.title) return;
    function report() {
      if (title) setTitleWidth(title.getBoundingClientRect().width);
    }
    report();
    const observer = new ResizeObserver(report);
    observer.observe(title);
    let cancelled = false;
    void document.fonts.ready.then(() => {
      if (!cancelled) report();
    });
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [project.title]);

  const closeMenu = useCallback(() => {
    if (menu.current) menu.current.open = false;
  }, []);
  useEffect(() => {
    if (!menuOpen) return;
    function onPointerDown(event: PointerEvent) {
      if (menu.current && event.target instanceof Node && !menu.current.contains(event.target)) {
        menu.current.open = false;
      }
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [menuOpen]);

  useEscapeLayer(menuOpen, closeMenu);
  const projectMenu = (
    <details
      className="project-menu"
      ref={menu}
      onToggle={(event) => setMenuOpen(event.currentTarget.open)}
    >
      <summary>
        <ProjectAvatar icon={getProjectIcon(project.id)} />
        <span className="truncate" title={project.title}>
          {project.title}
        </span>
        <span ref={measure} className="project-name-measure" aria-hidden="true">
          {project.title}
        </span>
        <span className="relative size-1.5 shrink-0">
          {hasOtherPendingQuestions(activity, projects, project.id) && (
            <span
              className="attention-dot absolute inset-0"
              role="img"
              aria-label={t("Pending question in another project")}
              title={t("Pending question in another project")}
            />
          )}
        </span>
        <ChevronDown />
      </summary>
      <div className="project-popover">
        {projects.map((item) => (
          <button
            className="row"
            type="button"
            key={item.id}
            aria-current={project.id === item.id}
            onClick={() => {
              closeMenu();
              select(item.id);
            }}
          >
            <ProjectAvatar icon={getProjectIcon(item.id)} />
            <span className="truncate">{item.title}</span>
            <ProjectBadges summary={activity[item.id]} />
          </button>
        ))}
        <button
          className="row"
          type="button"
          onClick={() => {
            closeMenu();
            create();
          }}
        >
          <Plus /> {t("New project")}
        </button>
      </div>
    </details>
  );
  return { projectMenu, titleWidth, closeMenu };
}
