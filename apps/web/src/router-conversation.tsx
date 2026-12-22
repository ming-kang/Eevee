import type { ConversationViewPayload, ProjectId } from "@eevee/protocol";
import { extractContentText } from "@eevee/protocol";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { api } from "./api.ts";
import { useConversation } from "./conversation.tsx";
import type { Problem } from "./error-messages.ts";

type RouterConversation = {
  readonly view?: ConversationViewPayload;
  readonly error?: Problem;
  readonly seen: number;
  readonly markSeen: (entryId: number) => void;
};

const RouterConversationContext = createContext<RouterConversation>({
  seen: 0,
  markSeen: () => {},
});

export const useRouterConversation = () => useContext(RouterConversationContext);

export function RouterConversationProvider({
  projectId,
  enabled,
  children,
}: {
  projectId: ProjectId;
  enabled: boolean;
  children: ReactNode;
}) {
  const connect = useCallback(
    (signal: AbortSignal) => api.streamRouter(projectId, { signal }),
    [projectId],
  );
  const { view, error } = useConversation(connect, enabled);
  const [seen, setSeen] = useState(0);
  const markSeen = useCallback(
    (entryId: number) => setSeen((current) => Math.max(current, entryId)),
    [],
  );
  const value = useMemo(() => ({ view, error, seen, markSeen }), [view, error, seen, markSeen]);
  return (
    <RouterConversationContext.Provider value={value}>
      {children}
    </RouterConversationContext.Provider>
  );
}

const latestReply = (view: ConversationViewPayload | undefined) =>
  view?.entries.findLast(
    ({ kind, model }) =>
      kind === "pi.assistant" && !!model?.some(({ content }) => extractContentText(content).trim()),
  )?.id ?? 0;

export function useUnreadReply(routerShown: boolean) {
  const { view, seen, markSeen } = useRouterConversation();
  const latest = latestReply(view);
  const loaded = view !== undefined;
  const [started, setStarted] = useState(false);
  useEffect(() => {
    if (!loaded || (started && !routerShown)) return;
    setStarted(true);
    markSeen(latest);
  }, [loaded, started, routerShown, latest, markSeen]);
  return started && !routerShown && latest > seen;
}
