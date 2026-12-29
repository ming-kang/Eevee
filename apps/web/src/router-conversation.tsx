import type { ConversationViewPayload, ProjectId } from "@eevee/protocol";
import { createContext, type ReactNode, useCallback, useContext, useMemo } from "react";
import { api } from "./api.ts";
import { useConversation } from "./conversation.tsx";
import type { Problem } from "./error-messages.ts";
import { RouterTasksProvider } from "./router-tasks.tsx";
import { TranscriptSupplementProvider } from "./transcript-supplement.tsx";

type RouterConversation = {
  readonly view?: ConversationViewPayload;
  readonly error?: Problem;
};

const RouterConversationContext = createContext<RouterConversation>({});

export const useRouterConversation = () => useContext(RouterConversationContext);

export function RouterConversationProvider({
  projectId,
  enabled,
  tasksVisible,
  children,
}: {
  projectId: ProjectId;
  enabled: boolean;
  tasksVisible: boolean;
  children: ReactNode;
}) {
  const connect = useCallback(
    (signal: AbortSignal, from?: number) =>
      api.streamAgent(projectId, { kind: "router" }, { signal, from }),
    [projectId],
  );
  const { view, error } = useConversation(connect, enabled);
  const value = useMemo(() => ({ view, error }), [view, error]);
  return (
    <RouterConversationContext.Provider value={value}>
      <RouterTasksProvider projectId={projectId} enabled={enabled && tasksVisible}>
        <TranscriptSupplementProvider>{children}</TranscriptSupplementProvider>
      </RouterTasksProvider>
    </RouterConversationContext.Provider>
  );
}
