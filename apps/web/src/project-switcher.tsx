import type { ProjectId, ProjectSummary } from "@eevee/protocol";
import { Check, ChevronDown, Plus, Search, Settings2 } from "lucide-react";
import { type KeyboardEvent, useLayoutEffect, useMemo, useState } from "react";
import { projectAddress } from "./address.ts";
import { hasSavedDraft, routerDraftKey } from "./drafts.ts";
import { useI18n } from "./i18n.tsx";
import { pointedPickerRow, usePickerPopover } from "./picker-popover.ts";
import { PlaceLink } from "./place-link.tsx";
import {
  byAttention,
  type OtherProjectsAttention,
  type ProjectActivity,
} from "./project-activity.ts";
import { ProjectAvatar } from "./project-avatar.tsx";
import { getProjectIcon } from "./project-client.ts";
import { ProjectBadges } from "./project-list.tsx";
import { nextSelectIndex } from "./select-core.ts";
import { shortcutHint } from "./shortcuts.ts";
import { useReplyReads } from "./use-reply-watch.ts";

const FILTER_AFTER = 8;

export function ProjectSwitcher({
  project,
  projects,
  activity,
  others,
  select,
  create,
  edit,
}: {
  project: ProjectSummary;
  projects: readonly ProjectSummary[];
  activity: ProjectActivity;
  others?: OtherProjectsAttention;
  select: (id: ProjectId) => void;
  create: () => void;
  edit: () => void;
}) {
  const { t } = useI18n();
  const { open, setOpen, close, position, trigger, popover } = usePickerPopover(
    "down",
    "trigger",
    260,
  );
  const reads = useReplyReads();
  const [filter, setFilter] = useState("");
  const listed = useMemo(() => {
    const wanted = filter.trim().toLowerCase();
    return byAttention(projects, activity, reads).filter(({ title }) =>
      title.toLowerCase().includes(wanted),
    );
  }, [projects, activity, reads, filter]);
  const filterable = projects.length > FILTER_AFTER;
  useLayoutEffect(() => {
    if (!open) return;
    setFilter("");
    popover.current?.querySelector<HTMLElement>("input, [aria-current]")?.focus();
  }, [open, popover]);
  const notes = others?.labels.map((label) => t(label)) ?? [];
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || !(event.target instanceof HTMLElement)) return;
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("a, button"));
    const isSearch = event.target instanceof HTMLInputElement;
    const target = isSearch ? pointedPickerRow(event.currentTarget) : event.target;
    if (isSearch && event.key === "Enter") {
      event.preventDefault();
      (target ?? (listed.length ? rows[0] : undefined))?.click();
      return;
    }
    if (isSearch && event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const next = nextSelectIndex(event.key, target ? rows.indexOf(target) : -1, rows.length);
    if (next === undefined) return;
    event.preventDefault();
    rows[next]?.focus();
  }
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="project-switcher"
        aria-expanded={open}
        aria-label={[t("Switch project"), project.title, ...notes].join(" · ")}
        title={[project.title, ...notes].join("\n")}
        onClick={() => setOpen(!open)}
      >
        <ProjectAvatar icon={getProjectIcon(project.id)} />
        <span className="truncate">{project.title}</span>
        {others && <span className="attention-dot" data-tone={others.tone} aria-hidden="true" />}
        <ChevronDown aria-hidden="true" />
      </button>
      {open && (
        <nav
          popover="manual"
          className="picker-surface picker-popover project-menu"
          ref={popover}
          style={position}
          aria-label={t("Projects")}
          onKeyDown={onKeyDown}
        >
          {filterable && (
            <div className="model-search">
              <Search aria-hidden="true" />
              <input
                type="search"
                value={filter}
                placeholder={t("Filter projects…")}
                aria-label={t("Filter projects…")}
                onChange={(event) => setFilter(event.target.value)}
              />
            </div>
          )}
          {!listed.length && <p className="empty">{t("No matching projects.")}</p>}
          <ul>
            {listed.map(({ id, title }) => (
              <li key={id}>
                <PlaceLink
                  className="picker-row"
                  href={projectAddress(id)}
                  aria-current={id === project.id || undefined}
                  title={title}
                  open={() => {
                    close(id === project.id);
                    if (id !== project.id) select(id);
                  }}
                >
                  <ProjectAvatar icon={getProjectIcon(id)} />
                  <span className="truncate">{title}</span>
                  {id !== project.id && hasSavedDraft(routerDraftKey(id)) && (
                    <small className="project-draft">{t("Draft")}</small>
                  )}
                  <ProjectBadges summary={activity[id]} />
                  {id === project.id && <Check aria-hidden="true" />}
                </PlaceLink>
              </li>
            ))}
          </ul>
          <button
            type="button"
            className="picker-row"
            title={shortcutHint(t("Open project settings"), "projectSettings")}
            onClick={() => {
              close(true);
              edit();
            }}
          >
            <Settings2 />
            {t("Project settings")}
          </button>
          <button
            type="button"
            className="picker-row"
            onClick={() => {
              close(true);
              create();
            }}
          >
            <Plus />
            {t("New project")}
          </button>
        </nav>
      )}
    </>
  );
}
