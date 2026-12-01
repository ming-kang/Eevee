import {
  AddIcon,
  BarChartIcon,
  CancelIcon,
  CheckCircleIcon,
  DeleteIcon,
  EditIcon,
  ErrorIcon,
  InboxIcon,
  MemoryIcon,
  MoreHorizIcon,
} from "@earendil-works/elanor-icons-react";
import { IconButton, Menu } from "@earendil-works/elanor-react";
import type { ProjectState, ProjectSummary, TicketId, TicketView } from "@eevee/protocol";
import { useMemo } from "react";
import { shortPath, ticketDisplayStatusLabel } from "../../lib/format.ts";
import { useI18n } from "../../lib/i18n.ts";
import { useMascot } from "../../lib/mascot.ts";
import type { ProjectSection } from "../../lib/router.ts";
import { routerActivityStage, sortTicketsByPriority } from "../../lib/workbench-state.ts";
import { EvTooltip } from "../EvTooltip.tsx";
import { RouterAvatar, TicketAvatar } from "../MascotAvatar.tsx";

function TicketStatusGlyph({ view }: { readonly view: TicketView }) {
  if (view.displayStatus === "needs_you") {
    return (
      <span className="ev-ticket-glyph" data-status="needs_you" aria-hidden="true">
        <ErrorIcon width={14} height={14} />
      </span>
    );
  }
  if (view.displayStatus === "done") {
    return (
      <span className="ev-ticket-glyph" data-status="done" aria-hidden="true">
        <CheckCircleIcon width={14} height={14} />
      </span>
    );
  }
  if (view.displayStatus === "cancelled") {
    return (
      <span className="ev-ticket-glyph" data-status="cancelled" aria-hidden="true">
        <CancelIcon width={14} height={14} />
      </span>
    );
  }
  if (view.displayStatus === "draft") {
    return <span className="ev-ticket-draft-ring" aria-hidden="true" />;
  }
  if (view.activity === "running") {
    return <span className="ev-dot" data-stage="working" aria-hidden="true" />;
  }
  if (view.activity === "failed") {
    return (
      <span className="ev-ticket-glyph" data-status="failed" aria-hidden="true">
        <ErrorIcon width={14} height={14} />
      </span>
    );
  }
  if (view.activity === "queued") {
    return <span className="ev-dot" data-stage="queued" aria-hidden="true" />;
  }
  return <span className="ev-dot" data-stage="done" aria-hidden="true" />;
}

export function ProjectNav({
  project,
  projectState,
  section,
  onSelectSection,
  onCreateDraft,
  onEditProject,
  onDeleteProject,
}: {
  readonly project: ProjectSummary;
  readonly projectState: ProjectState | undefined;
  readonly section: ProjectSection;
  readonly onSelectSection: (section: ProjectSection) => void;
  readonly onCreateDraft: () => void;
  readonly onEditProject: () => void;
  readonly onDeleteProject: () => void;
}) {
  const { t } = useI18n();
  const { mascot } = useMascot();

  const pendingInboxCount = useMemo(
    () => projectState?.inbox.filter((item) => item.status === "pending").length ?? 0,
    [projectState],
  );
  const sortedTickets = useMemo(
    () => sortTicketsByPriority(projectState?.tickets ?? []),
    [projectState],
  );

  const routerStage = routerActivityStage(projectState?.router.activity);
  const primaryWorkspace = project.workspaces[0];

  return (
    <div className="ev-nav-inner">
      <div className="ev-nav-header">
        <div className="ev-nav-project-meta">
          <h2 className="ev-nav-project-title ev-truncate">{project.title}</h2>
          {primaryWorkspace && (
            <EvTooltip content={primaryWorkspace} side="bottom">
              <span className="ev-nav-workspace ev-mono ev-truncate">
                {shortPath(primaryWorkspace)}
              </span>
            </EvTooltip>
          )}
        </div>

        <Menu.Root>
          <Menu.Trigger
            render={
              <IconButton aria-label={t("nav.projectMenu")}>
                <MoreHorizIcon width={16} height={16} />
              </IconButton>
            }
          />
          <Menu.Portal>
            <Menu.Positioner align="end" sideOffset={4} className="ev-dropdown-positioner">
              <Menu.Popup className="ev-dropdown-popup">
                <Menu.Item className="ev-dropdown-item" onClick={onEditProject}>
                  <EditIcon width={15} height={15} />
                  <span>{t("sidebar.editProject")}</span>
                </Menu.Item>
                <Menu.Item
                  className="ev-dropdown-item"
                  onClick={() => onSelectSection({ kind: "memory" })}
                >
                  <MemoryIcon width={15} height={15} />
                  <span>{t("project.tab.memory")}</span>
                </Menu.Item>
                <Menu.Item
                  className="ev-dropdown-item"
                  onClick={() => onSelectSection({ kind: "usage" })}
                >
                  <BarChartIcon width={15} height={15} />
                  <span>{t("project.tab.usage")}</span>
                </Menu.Item>
                <Menu.Separator />
                <Menu.Item className="ev-dropdown-item ev-menu-danger" onClick={onDeleteProject}>
                  <DeleteIcon width={15} height={15} />
                  <span>{t("sidebar.deleteProject")}</span>
                </Menu.Item>
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      </div>

      <div className="ev-nav-primary">
        <button
          type="button"
          className="ev-nav-row"
          data-active={section.kind === "router" || undefined}
          onClick={() => onSelectSection({ kind: "router" })}
        >
          <RouterAvatar mascot={mascot} size={18} />
          <span className="ev-nav-row-label">{t("nav.router")}</span>
          <span className="ev-dot ev-push-end" data-stage={routerStage} />
        </button>

        <button
          type="button"
          className="ev-nav-row"
          data-active={section.kind === "inbox" || undefined}
          onClick={() => onSelectSection({ kind: "inbox" })}
        >
          <InboxIcon width={17} height={17} className="ev-nav-row-icon" />
          <span className="ev-nav-row-label">{t("nav.inbox")}</span>
          {pendingInboxCount > 0 && (
            <span className="ev-nav-count-badge" data-tone="warning">
              {pendingInboxCount}
            </span>
          )}
        </button>
      </div>

      <hr className="ev-nav-divider" />

      <div className="ev-nav-section-head">
        <span className="ev-nav-section-title">
          {t("nav.tickets")}
          {sortedTickets.length > 0 && (
            <span className="ev-nav-section-count ev-num">{sortedTickets.length}</span>
          )}
        </span>
        <EvTooltip content={t("ticket.newDraft")} side="top">
          <IconButton
            aria-label={t("ticket.newDraft")}
            className="ev-nav-add-ticket-btn"
            onClick={onCreateDraft}
          >
            <AddIcon width={15} height={15} />
          </IconButton>
        </EvTooltip>
      </div>

      {sortedTickets.length === 0 ? (
        <div className="ev-nav-tickets">
          <div className="ev-nav-empty">
            <p className="ev-inline-muted">{t("nav.noTickets")}</p>
            <button type="button" className="ev-nav-create-link" onClick={onCreateDraft}>
              <AddIcon width={14} height={14} />
              <span>{t("ticket.newDraft")}</span>
            </button>
          </div>
        </div>
      ) : (
        <ul className="ev-nav-tickets" aria-label={t("nav.tickets")}>
          {sortedTickets.map((tv) => {
            const ticketId: TicketId = tv.ticket.id;
            const active = section.kind === "ticket" && section.ticketId === ticketId;
            const ended = tv.displayStatus === "done" || tv.displayStatus === "cancelled";

            return (
              <li key={ticketId}>
                <button
                  type="button"
                  className="ev-nav-ticket-row"
                  data-active={active || undefined}
                  data-ended={ended || undefined}
                  data-status={tv.displayStatus}
                  title={`${tv.ticket.title} (${ticketId} · ${ticketDisplayStatusLabel(tv.displayStatus)})`}
                  onClick={() => onSelectSection({ kind: "ticket", ticketId })}
                >
                  <TicketStatusGlyph view={tv} />
                  <TicketAvatar ticketId={ticketId} mascot={mascot} size={15} />
                  <span className="ev-nav-ticket-title ev-truncate">{tv.ticket.title}</span>
                  {tv.pendingInboxCount > 0 && (
                    <span className="ev-nav-count-badge" data-tone="warning">
                      {tv.pendingInboxCount}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
