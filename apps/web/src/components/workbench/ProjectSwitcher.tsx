import { AddIcon, CheckIcon, SearchIcon, UnfoldMoreIcon } from "@earendil-works/elanor-icons-react";
import { Popover } from "@earendil-works/elanor-react";
import type { ProjectActivitySummary, ProjectId, ProjectSummary } from "@eevee/protocol";
import { type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../lib/i18n.ts";
import {
  filterSwitcherProjects,
  summarizeOtherProjectsActivity,
} from "../../lib/workbench-state.ts";
import { BrandLogo } from "../BrandLogo.tsx";

const SEARCH_THRESHOLD = 5;

export function ProjectSwitcher({
  projects,
  summaries,
  activeProject,
  onSelectProject,
  onNewProject,
  onTitleWidthChange,
}: {
  readonly projects: readonly ProjectSummary[];
  readonly summaries: Readonly<Record<string, ProjectActivitySummary>>;
  readonly activeProject: ProjectSummary;
  readonly onSelectProject: (projectId: ProjectId) => void;
  readonly onNewProject: () => void;
  readonly onTitleWidthChange?: (widthPx: number) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const measureRef = useRef<HTMLSpanElement | null>(null);

  const showSearch = projects.length > SEARCH_THRESHOLD;
  const filtered = useMemo(
    () => (showSearch ? filterSwitcherProjects(projects, query) : projects),
    [projects, query, showSearch],
  );

  const otherActivity = useMemo(
    () => summarizeOtherProjectsActivity(projects, summaries, activeProject.id),
    [projects, summaries, activeProject.id],
  );

  useLayoutEffect(() => {
    if (!onTitleWidthChange || activeProject.title.length === 0) return;
    const el = measureRef.current;
    if (!el) return;

    const report = () => {
      const w = el.getBoundingClientRect().width;
      if (Number.isFinite(w) && w > 0) onTitleWidthChange(w);
    };

    report();

    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(report);
      ro.observe(el);
    }

    let cancelled = false;
    void document.fonts?.ready.then(() => {
      if (!cancelled) report();
    });

    return () => {
      cancelled = true;
      ro?.disconnect();
    };
  }, [activeProject.title, onTitleWidthChange]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    const currentIndex = projects.findIndex((item) => item.id === activeProject.id);
    setActiveIdx(Math.max(currentIndex, 0));
    if (showSearch) {
      window.requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [open, projects, activeProject.id, showSearch]);

  useEffect(() => {
    if (activeIdx >= filtered.length) {
      setActiveIdx(Math.max(0, filtered.length - 1));
    }
  }, [activeIdx, filtered.length]);

  const handleSelect = (projectId: ProjectId) => {
    setOpen(false);
    if (projectId !== activeProject.id) {
      onSelectProject(projectId);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (filtered.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIdx((prev) => (prev + 1) % filtered.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIdx((prev) => (prev - 1 + filtered.length) % filtered.length);
    } else if (event.key === "Enter") {
      const target = filtered[activeIdx];
      if (!target) return;
      event.preventDefault();
      handleSelect(target.id);
    }
  };

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger className="ev-switcher-trigger" aria-label={t("switcher.label")}>
        <BrandLogo size={18} />
        <span className="ev-switcher-name ev-truncate">{activeProject.title}</span>
        <span ref={measureRef} className="ev-switcher-name-measure" aria-hidden="true">
          {activeProject.title}
        </span>
        <span className="ev-switcher-indicator" aria-hidden="true">
          {otherActivity.stage && (
            <span className="ev-dot ev-switcher-other-dot" data-stage={otherActivity.stage} />
          )}
          <UnfoldMoreIcon width={14} height={14} className="ev-switcher-chev" />
        </span>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner
          side="bottom"
          align="start"
          sideOffset={6}
          className="ev-dropdown-positioner"
        >
          <Popover.Popup className="ev-switcher-popup" onKeyDown={handleKeyDown}>
            {showSearch && (
              <div className="ev-switcher-search">
                <SearchIcon width={14} height={14} className="ev-switcher-search-icon" />
                <input
                  ref={searchInputRef}
                  type="search"
                  className="ev-raw-input ev-switcher-search-input"
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setActiveIdx(0);
                  }}
                  placeholder={t("switcher.searchPlaceholder")}
                  aria-label={t("switcher.searchPlaceholder")}
                />
              </div>
            )}

            <div className="ev-switcher-list" role="listbox" aria-label={t("switcher.label")}>
              {filtered.length === 0 ? (
                <div className="ev-switcher-empty">{t("switcher.empty")}</div>
              ) : (
                filtered.map((project, idx) => {
                  const summary = summaries[project.id];
                  const active = project.id === activeProject.id;
                  const highlighted = idx === activeIdx;
                  const pending = summary?.pendingInboxCount ?? 0;
                  const running =
                    (summary?.runningTicketCount ?? 0) > 0 || summary?.routerActivity === "running";
                  const failed =
                    (summary?.failedCount ?? 0) > 0 || summary?.routerActivity === "failed";
                  const showMeta = running || pending > 0 || failed || active;

                  return (
                    <button
                      key={project.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className="ev-switcher-item"
                      data-active={active || undefined}
                      data-highlighted={highlighted || undefined}
                      onMouseEnter={() => setActiveIdx(idx)}
                      onClick={() => handleSelect(project.id)}
                    >
                      <span className="ev-switcher-item-title ev-truncate">{project.title}</span>
                      {showMeta && (
                        <span className="ev-switcher-item-meta">
                          {running && <span className="ev-dot" data-stage="working" />}
                          {pending > 0 ? (
                            <span className="ev-nav-count-badge" data-tone="warning">
                              {pending > 99 ? "99+" : pending}
                            </span>
                          ) : failed ? (
                            <span className="ev-dot" data-stage="blocked" />
                          ) : null}
                          {active && (
                            <CheckIcon
                              width={14}
                              height={14}
                              className="ev-switcher-check"
                              aria-hidden="true"
                            />
                          )}
                        </span>
                      )}
                    </button>
                  );
                })
              )}
            </div>

            <div className="ev-switcher-foot">
              <button
                type="button"
                className="ev-switcher-create"
                onClick={() => {
                  setOpen(false);
                  onNewProject();
                }}
              >
                <AddIcon width={15} height={15} />
                <span>{t("sidebar.newProject")}</span>
              </button>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
