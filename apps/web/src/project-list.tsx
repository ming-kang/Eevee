import type { ProjectId, ProjectSummary } from "@eevee/protocol";
import { Settings2 } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { shortcutHint } from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import type { ProjectActivity } from "./project-activity.ts";
import { ProjectAvatar } from "./project-avatar.tsx";
import { getProjectIcon } from "./project-client.ts";

const memory: { top: number; focus?: ProjectId } = { top: 0 };

function ProjectBadges({ summary }: { summary: ProjectActivity[string] | undefined }) {
  const { t } = useI18n();
  const running = summary?.runningTicketCount ?? 0;
  const pending = summary?.pendingQuestionCount ?? 0;
  const runningLabel = t("{count} tickets running", { count: running });
  const pendingLabel =
    pending === 1 ? t("1 pending question") : t("{count} pending questions", { count: pending });
  return (
    <span className="project-badges">
      {running > 0 && (
        <span className="project-running" title={runningLabel}>
          <span className="ev-dot" aria-hidden="true" />
          <span aria-hidden="true">{running}</span>
          <span className="sr-only">{runningLabel}</span>
        </span>
      )}
      {pending > 0 && (
        <span className="project-pending" title={pendingLabel}>
          <span aria-hidden="true">{pending}</span>
          <span className="sr-only">{pendingLabel}</span>
        </span>
      )}
    </span>
  );
}

export function ProjectList({
  projects,
  activeId,
  activity,
  select,
  edit,
}: {
  projects: readonly ProjectSummary[];
  activeId: ProjectId;
  activity: ProjectActivity;
  select: (id: ProjectId) => void;
  edit: () => void;
}) {
  const { t } = useI18n();
  const list = useRef<HTMLElement>(null);
  const active = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = memory.top;
    active.current?.scrollIntoView({ block: "nearest" });
    if (memory.focus === activeId) active.current?.focus({ preventScroll: true });
    memory.focus = undefined;
  }, [activeId]);
  return (
    <nav
      ref={list}
      className="project-list scroll"
      aria-label={t("Projects")}
      onScroll={(event) => {
        memory.top = event.currentTarget.scrollTop;
      }}
    >
      <ul>
        {projects.map(({ id, title }) => {
          const current = id === activeId;
          return (
            <li key={id} className="project-item" data-current={current || undefined}>
              <button
                ref={current ? active : undefined}
                className="row"
                type="button"
                aria-current={current || undefined}
                title={title}
                onClick={(event) => {
                  if (event.detail === 0) memory.focus = id;
                  select(id);
                }}
              >
                <ProjectAvatar icon={getProjectIcon(id)} />
                <span className="truncate">{title}</span>
                <ProjectBadges summary={activity[id]} />
              </button>
              {current && (
                <button
                  type="button"
                  className="icon"
                  aria-label={t("Open project settings")}
                  title={shortcutHint(t("Open project settings"), "Mod+Shift+,")}
                  onClick={edit}
                >
                  <Settings2 />
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
