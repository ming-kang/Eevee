import type { BackgroundTaskId, ProjectId } from "@eevee/protocol";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { CenterTab } from "./document-tabs.ts";
import { useEscapeLayer } from "./escape-stack.ts";
import type { HistoryTreeProps } from "./history-tree.tsx";
import type { HistoryRequest } from "./history-tree-core.ts";
import { lazyPart } from "./lazy-part.ts";
import { navigation } from "./navigation.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import { type EnterPlace, tasksPlace } from "./place.ts";
import { RouterTasksPage } from "./router-tasks.tsx";
import { entryIdFromKey } from "./transcript-history.ts";

const HistoryTree = lazyPart(() => import("./history-tree.tsx"));

export function useConversationReaders(
  enter: EnterPlace,
  tabs: readonly CenterTab[],
  historyActive: boolean,
  revealChat: () => void,
) {
  const currentTurn = useRef<string | undefined>(undefined);
  const [history, setHistory] = useState<HistoryRequest>();
  if (historyActive && !history) setHistory({});
  const [task, setTask] = useState<{ taskId: BackgroundTaskId }>();
  const tasksOpen = tabs.some((tab) => "reader" in tab);
  useEffect(() => {
    if (!tasksOpen) setTask(undefined);
  }, [tasksOpen]);
  const showHistory = useCallback(
    (request: HistoryRequest) => {
      setHistory(request);
      revealChat();
      const { place } = navigation.current;
      if (place.surface !== "history") enter({ surface: "history", fileFocus: place.fileFocus });
    },
    [enter, revealChat],
  );
  const openHistory = useCallback(() => showHistory({}), [showHistory]);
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
  const openSummary = useCallback(
    (summaryEntryId: number) =>
      showHistory({ mode: "all", around: summaryEntryId, summaryEntryId }),
    [showHistory],
  );
  const markMessage = useCallback(
    (editEntryId: number) => showHistory({ editEntryId }),
    [showHistory],
  );
  const searchHistory = useCallback(
    (search: string) => showHistory(search ? { search } : {}),
    [showHistory],
  );
  const openTasks = useCallback(
    (taskId?: BackgroundTaskId) => {
      setTask(taskId ? { taskId } : undefined);
      enter(tasksPlace());
    },
    [enter],
  );
  return {
    currentTurn,
    history,
    task,
    tasksOpen,
    openHistory,
    openRecord,
    openSummary,
    openTasks,
    markMessage,
    searchHistory,
  };
}

function HistoryEscape({ hidden, onClose }: Pick<HistoryTreeProps, "hidden" | "onClose">) {
  useEscapeLayer(!hidden, onClose);
  return null;
}

export function ConversationHistory(props: HistoryTreeProps) {
  return (
    <section className="conversation-reader pane" hidden={props.hidden} inert={props.hidden}>
      <HistoryEscape hidden={props.hidden} onClose={props.onClose} />
      <PanelBoundary resetKeys={[props.projectId]} hidden={props.hidden}>
        <Suspense fallback={null}>
          <HistoryTree {...props} />
        </Suspense>
      </PanelBoundary>
    </section>
  );
}

export function ConversationTasks({
  projectId,
  readers,
  hidden,
  covered,
}: {
  projectId: ProjectId;
  readers: ReturnType<typeof useConversationReaders>;
  hidden: boolean;
  covered: boolean;
}) {
  if (!readers.tasksOpen) return null;
  return (
    <section
      className="conversation-reader pane"
      data-reader="tasks"
      hidden={hidden}
      inert={covered}
    >
      <PanelBoundary resetKeys={[projectId, readers.task]} hidden={covered || hidden}>
        <RouterTasksPage projectId={projectId} focus={readers.task} hidden={covered || hidden} />
      </PanelBoundary>
    </section>
  );
}
