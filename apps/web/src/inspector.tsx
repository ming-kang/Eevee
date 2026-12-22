import {
  isClosedTicket,
  type ProjectSummary,
  type QuestionId,
  type RouterQuestion,
  type TicketSummary as Ticket,
  type WorkspaceFile,
} from "@eevee/protocol";
import { ArrowLeft, FileText, KanbanSquare, PanelRightClose } from "lucide-react";
import { type Dispatch, memo, type SetStateAction } from "react";
import type { BoardSelection } from "./board.ts";
import { BoardList } from "./board-list.tsx";
import type { FileFocus } from "./document-quote.ts";
import type { DocumentTabs } from "./document-tabs.ts";
import { Documents } from "./documents.tsx";
import { shortcutHint } from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import type { ProjectHistoryLoader } from "./project-events.tsx";
import type { Quote } from "./quote.ts";

const tabs = [
  ["document", "Documents", FileText, "Mod+Shift+E"],
  ["board", "Board", KanbanSquare, "Mod+Shift+B"],
] as const;
type Tab = (typeof tabs)[number][0];

export const Inspector = memo(function Inspector({
  project,
  documents,
  setDocuments,
  tickets,
  questions,
  ticketsHistory,
  openQuestion,
  visitDraft,
  tab,
  setTab,
  selection,
  detailDocked,
  openBoardItem,
  openDocument,
  closed,
  closePane,
  quote,
  fileFocus,
  clearFileFocus,
  backFromFile,
}: {
  project: ProjectSummary;
  documents: DocumentTabs;
  setDocuments: Dispatch<SetStateAction<DocumentTabs>>;
  tickets: Ticket[];
  questions: readonly RouterQuestion[];
  ticketsHistory?: ProjectHistoryLoader;
  openQuestion: (id: QuestionId) => void;
  visitDraft: () => void;
  tab: Tab;
  setTab: (tab: Tab) => void;
  selection?: BoardSelection;
  detailDocked: boolean;
  openBoardItem: (selection: BoardSelection) => void;
  openDocument: (file: WorkspaceFile) => boolean;
  closed: boolean;
  closePane?: () => void;
  quote?: Quote;
  fileFocus?: FileFocus;
  clearFileFocus?: () => void;
  backFromFile?: () => void;
}) {
  const { t } = useI18n();
  const openCount = tickets.filter((ticket) => !isClosedTicket(ticket)).length;
  return (
    <aside
      id="workbench-inspector"
      className="inspector pane"
      aria-label={t("Inspector")}
      aria-hidden={closed || undefined}
      inert={closed}
    >
      <nav className="bar tabs" aria-label={t("Inspector views")}>
        <div className="inspector-views">
          {tabs.map(([id, label, Icon, keys]) => (
            <button
              type="button"
              key={id}
              className="tab"
              aria-pressed={tab === id}
              title={shortcutHint(t(label), keys)}
              onClick={() => setTab(id)}
            >
              <Icon aria-hidden="true" />
              {t(label)}
              {id === "board" && openCount > 0 && (
                <span className="board-count" title={t("Open Tickets")}>
                  {openCount}
                </span>
              )}
            </button>
          ))}
        </div>
        {backFromFile && (
          <button
            type="button"
            className="icon"
            aria-label={t("Back")}
            title={t("Back")}
            onClick={backFromFile}
          >
            <ArrowLeft />
          </button>
        )}
        {closePane && (
          <button
            type="button"
            className="icon"
            data-pane-control="right-close"
            aria-label={t("Collapse inspector")}
            title={shortcutHint(t("Collapse inspector"), "Mod+Alt+B")}
            aria-controls="workbench-inspector"
            onClick={closePane}
          >
            <PanelRightClose />
          </button>
        )}
      </nav>
      <div className="pane" hidden={tab !== "document"}>
        <PanelBoundary resetKeys={[project.id, tab, documents.active]}>
          <Documents
            project={project}
            documents={documents}
            setDocuments={setDocuments}
            active={!closed && tab === "document"}
            quote={quote}
            fileFocus={fileFocus}
            clearFileFocus={clearFileFocus}
            openDocument={openDocument}
          />
        </PanelBoundary>
      </div>
      {tab === "board" && (
        <div className="pane" hidden={detailDocked}>
          <PanelBoundary resetKeys={[project.id, tab]}>
            <BoardList
              projectId={project.id}
              tickets={tickets}
              questions={questions}
              ticketsHistory={ticketsHistory}
              selection={selection}
              open={openBoardItem}
              openQuestion={openQuestion}
              visitDraft={visitDraft}
            />
          </PanelBoundary>
        </div>
      )}
    </aside>
  );
});
