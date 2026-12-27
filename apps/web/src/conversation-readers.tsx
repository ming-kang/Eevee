import type {
  BackgroundTaskId,
  EeveeMessageRef,
  ProjectId,
  TicketId,
  WorkerId,
} from "@eevee/protocol";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { CenterTab } from "./document-tabs.ts";
import type { HistoryRequest } from "./history-tree-core.ts";
import { lazyPart } from "./lazy-part.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import { type CenterView, type EnterPlace, readerPlace } from "./place.ts";
import type { MessageFocus } from "./quote.ts";
import { RouterTasksPage } from "./router-tasks.tsx";
import { entryIdFromKey } from "./transcript-history.ts";

const HistoryTree = lazyPart(() => import("./history-tree.tsx"));

export function useConversationReaders(enter: EnterPlace, tabs: readonly CenterTab[]) {
  const currentTurn = useRef<string | undefined>(undefined);
  const [history, setHistory] = useState<HistoryRequest>();
  const [task, setTask] = useState<{ taskId: BackgroundTaskId }>();
  const historyOpen = tabs.some((tab) => "reader" in tab && tab.reader === "history");
  const tasksOpen = tabs.some((tab) => "reader" in tab && tab.reader === "tasks");
  useEffect(() => {
    if (!historyOpen) setHistory(undefined);
    if (!tasksOpen) setTask(undefined);
  }, [historyOpen, tasksOpen]);
  const showHistory = useCallback(
    (request: HistoryRequest) => {
      setHistory(request);
      enter(readerPlace("history"));
    },
    [enter],
  );
  const openHistory = useCallback(() => showHistory({ mode: "dialogue" }), [showHistory]);
  const openRecord = useCallback(
    (entryId?: number, toolCallId?: string) => {
      const key = currentTurn.current;
      showHistory({
        mode: "all",
        around: entryId ?? (key ? entryIdFromKey(key) : undefined),
        toolCallId,
      });
    },
    [showHistory],
  );
  const markMessage = useCallback(
    (editEntryId: number) => showHistory({ editEntryId }),
    [showHistory],
  );
  const searchHistory = useCallback((search: string) => showHistory({ search }), [showHistory]);
  const openTasks = useCallback(
    (taskId?: BackgroundTaskId) => {
      setTask(taskId ? { taskId } : undefined);
      enter(readerPlace("tasks"));
    },
    [enter],
  );
  return {
    currentTurn,
    history,
    task,
    historyOpen,
    tasksOpen,
    openHistory,
    openRecord,
    openTasks,
    markMessage,
    searchHistory,
  };
}

export function ConversationReaders({
  projectId,
  readers,
  shown,
  covered,
  openMessage,
  openTicket,
}: {
  projectId: ProjectId;
  readers: ReturnType<typeof useConversationReaders>;
  shown: CenterView;
  covered: boolean;
  openMessage: (focus: MessageFocus | EeveeMessageRef) => void;
  openTicket: (id: TicketId, workerId?: WorkerId) => void;
}) {
  return (
    <>
      {readers.historyOpen && (
        <section
          className="conversation-reader pane"
          data-reader="history"
          hidden={shown !== "history"}
          inert={covered}
        >
          <PanelBoundary
            resetKeys={[projectId, readers.history]}
            hidden={covered || shown !== "history"}
          >
            <Suspense fallback={null}>
              <HistoryTree
                projectId={projectId}
                request={readers.history}
                hidden={covered || shown !== "history"}
                openMessage={openMessage}
                openTicket={openTicket}
              />
            </Suspense>
          </PanelBoundary>
        </section>
      )}
      {readers.tasksOpen && (
        <section
          className="conversation-reader pane"
          data-reader="tasks"
          hidden={shown !== "tasks"}
          inert={covered}
        >
          <PanelBoundary
            resetKeys={[projectId, readers.task]}
            hidden={covered || shown !== "tasks"}
          >
            <RouterTasksPage
              projectId={projectId}
              focus={readers.task}
              hidden={covered || shown !== "tasks"}
            />
          </PanelBoundary>
        </section>
      )}
    </>
  );
}
