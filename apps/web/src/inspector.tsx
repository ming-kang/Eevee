import type {
  ProjectCounts,
  ProjectSummary,
  QuestionId,
  RouterQuestion,
  TicketSummary as Ticket,
  WorkspaceFile,
} from "@eevee/protocol";
import { ArrowLeft, FileText, KanbanSquare, PanelRightClose } from "lucide-react";
import { type Dispatch, memo, type ReactNode, type SetStateAction } from "react";
import type { BoardSelection } from "./board.ts";
import { BoardList } from "./board-list.tsx";
import type { FileFocus } from "./document-quote.ts";
import type { DocumentTabs } from "./document-tabs.ts";
import { Documents } from "./documents.tsx";
import type { ExplorerTarget } from "./file-explorer.tsx";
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
  counts,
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
  mobile,
  expanded,
  toggleExpanded,
  start,
  quote,
  fileFocus,
  folder,
  clearFileFocus,
  backFromFile,
}: {
  project: ProjectSummary;
  documents: DocumentTabs;
  setDocuments: Dispatch<SetStateAction<DocumentTabs>>;
  tickets: Ticket[];
  counts?: ProjectCounts;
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
  mobile: boolean;
  expanded: boolean;
  toggleExpanded?: () => void;
  start?: ReactNode;
  quote?: Quote;
  fileFocus?: FileFocus;
  folder?: ExplorerTarget;
  clearFileFocus?: () => void;
  backFromFile?: () => void;
}) {
  const { t } = useI18n();
  const openCount = counts?.openTickets ?? 0;
  return (
    <aside
      id="workbench-inspector"
      className="inspector pane"
      aria-label={t("Inspector")}
      aria-hidden={closed || undefined}
      inert={closed}
      data-expanded={expanded}
    >
      <header className="bar tabs" hidden={mobile && !backFromFile}>
        {start}
        <nav className="inspector-views" aria-label={t("Inspector views")} hidden={mobile}>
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
        </nav>
        {backFromFile && (
          <button
            type="button"
            className={mobile ? "button" : "icon"}
            aria-label={t("Back")}
            title={t("Back")}
            onClick={backFromFile}
          >
            <ArrowLeft />
            {mobile && t("Back")}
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
      </header>
      <div className="pane" hidden={tab !== "document"}>
        <PanelBoundary resetKeys={[project.id, tab, documents.active]}>
          <Documents
            project={project}
            documents={documents}
            setDocuments={setDocuments}
            active={!closed && tab === "document"}
            quote={quote}
            fileFocus={fileFocus}
            folder={folder}
            clearFileFocus={clearFileFocus}
            openDocument={openDocument}
            expanded={expanded}
            toggleExpanded={toggleExpanded}
          />
        </PanelBoundary>
      </div>
      {tab === "board" && counts && (
        <div className="pane" hidden={detailDocked}>
          <PanelBoundary resetKeys={[project.id, tab]}>
            <BoardList
              projectId={project.id}
              tickets={tickets}
              total={counts.totalTickets}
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
