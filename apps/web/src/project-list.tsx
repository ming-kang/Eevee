import type { ProjectId, ProjectSummary } from "@eevee/protocol";
import { Settings2 } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { projectAddress } from "./address.ts";
import { shortcutHint } from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import { PlaceLink } from "./place-link.tsx";
import { byAttention, type ProjectActivity } from "./project-activity.ts";
import { ProjectAvatar } from "./project-avatar.tsx";
import { getProjectIcon } from "./project-client.ts";
import { hasUnreadReply } from "./reply-reads.ts";
import { useReplyReads } from "./use-reply-watch.ts";

const memory: { top: number; focus?: ProjectId } = { top: 0 };

export function ProjectBadges({ summary }: { summary: ProjectActivity[string] | undefined }) {
  const { t } = useI18n();
  const running = summary?.runningTicketCount ?? 0;
  const pending = summary?.pendingQuestionCount ?? 0;
  const stuck = summary?.stuckTicketCount ?? 0;
  const unread = hasUnreadReply(summary, useReplyReads());
  const notes: string[] = [];
  if (pending) notes.push(t("{count} pending questions", { count: pending }));
  if (stuck) notes.push(t("{count} tickets failed or blocked", { count: stuck }));
  if (unread) notes.push(t("New reply"));
  if (running) notes.push(t("{count} tickets running", { count: running }));
  if (!notes.length) return null;
  return (
    <span className="project-badges" title={notes.join("\n")}>
      {pending + stuck > 0 ? (
        <span className={pending ? "project-pending" : "project-stuck"} aria-hidden="true">
          {pending + stuck}
        </span>
      ) : unread ? (
        <span className="unread-dot" aria-hidden="true" />
      ) : (
        <span className="project-running ev-dot" aria-hidden="true" />
      )}
      <span className="sr-only">{notes.join(" · ")}</span>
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
  const reads = useReplyReads();
  const listed = byAttention(projects, activity, reads);
  const list = useRef<HTMLElement>(null);
  const active = useRef<HTMLAnchorElement>(null);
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
        {listed.map(({ id, title }) => {
          const current = id === activeId;
          return (
            <li key={id} className="project-item" data-current={current || undefined}>
              <PlaceLink
                ref={current ? active : undefined}
                className="row"
                href={projectAddress(id)}
                aria-current={current || undefined}
                title={title}
                open={(event) => {
                  if (event.detail === 0) memory.focus = id;
                  select(id);
                }}
              >
                <ProjectAvatar icon={getProjectIcon(id)} />
                <span className="truncate">{title}</span>
                <ProjectBadges summary={activity[id]} />
              </PlaceLink>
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
