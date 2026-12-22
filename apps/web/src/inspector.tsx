import type {
  ProjectCounts,
  ProjectId,
  QuestionId,
  RouterQuestion,
  TicketSummary as Ticket,
} from "@eevee/protocol";
import { KanbanSquare, PanelRightClose } from "lucide-react";
import { memo } from "react";
import type { BoardSelection } from "./board.ts";
import { BoardList } from "./board-list.tsx";
import { shortcutHint } from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import type { ProjectHistoryLoader } from "./project-events.tsx";

export const Inspector = memo(function Inspector({
  projectId,
  tickets,
  counts,
  questions,
  ticketsHistory,
  openQuestion,
  askAbout,
  visitDraft,
  selection,
  covered,
  openBoardItem,
  closed,
  close,
}: {
  projectId: ProjectId;
  tickets: Ticket[];
  counts?: ProjectCounts;
  questions: readonly RouterQuestion[];
  ticketsHistory?: ProjectHistoryLoader;
  openQuestion: (id: QuestionId) => void;
  askAbout: (ticket: Ticket) => void;
  visitDraft: () => void;
  selection?: BoardSelection;
  covered: boolean;
  openBoardItem: (selection: BoardSelection) => void;
  closed: boolean;
  close?: () => void;
}) {
  const { t } = useI18n();
  const openCount = counts?.openTickets ?? 0;
  return (
    <aside
      id="workbench-inspector"
      className="inspector pane"
      aria-label={t("Board")}
      aria-hidden={closed || undefined}
      inert={closed}
    >
      {close && (
        <header className="bar inspector-header">
          <h2>
            <KanbanSquare aria-hidden="true" />
            {t("Board")}
            {openCount > 0 && (
              <span className="board-count" title={t("Open Tickets")}>
                {openCount}
              </span>
            )}
          </h2>
          <button
            type="button"
            className="icon"
            data-pane-control="right-close"
            aria-label={t("Collapse inspector")}
            title={shortcutHint(t("Collapse inspector"), "Mod+Alt+B")}
            aria-controls="workbench-inspector"
            onClick={close}
          >
            <PanelRightClose />
          </button>
        </header>
      )}
      {counts && (
        <div className="pane" hidden={covered}>
          <BoardList
            projectId={projectId}
            tickets={tickets}
            total={counts.totalTickets}
            questions={questions}
            ticketsHistory={ticketsHistory}
            selection={selection}
            open={openBoardItem}
            openQuestion={openQuestion}
            askAbout={askAbout}
            visitDraft={visitDraft}
          />
        </div>
      )}
    </aside>
  );
});
