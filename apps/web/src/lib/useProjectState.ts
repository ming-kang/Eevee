import type { InboxItem, ProjectId, ProjectState, TicketId, TicketView } from "@eevee/protocol";
import { useCallback, useEffect, useState } from "react";
import { api } from "./api.ts";
import { isTerminalStreamEnd, runBackoffStream } from "./backoff.ts";
import {
  applyProjectStateVersionGuard,
  removeTicketFromProjectState,
  upsertInboxInProjectState,
  upsertTicketInProjectState,
} from "./workbench-state.ts";

export type ProjectStateHandle = {
  readonly state: ProjectState | undefined;
  readonly loading: boolean;
  readonly connected: boolean;
  readonly removed: boolean;
  readonly error: string | undefined;
  readonly refresh: () => Promise<void>;
  readonly applyTicketView: (ticket: TicketView) => void;
  readonly removeTicket: (ticketId: TicketId) => void;
  readonly applyInboxItem: (item: InboxItem) => void;
};

export function useProjectState(projectId: ProjectId | undefined): ProjectStateHandle {
  const [state, setState] = useState<ProjectState | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [connected, setConnected] = useState(false);
  const [removed, setRemoved] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  const refresh = useCallback(async () => {
    if (!projectId) return;
    setLoading(true);
    try {
      const snapshot = await api.getProjectState(projectId);
      setState((prev) => applyProjectStateVersionGuard(prev, snapshot));
      setError(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    if (!projectId) {
      setState(undefined);
      setLoading(false);
      setConnected(false);
      setRemoved(false);
      setError(undefined);
      return;
    }

    const controller = new AbortController();
    setState(undefined);
    setLoading(true);
    setConnected(false);
    setRemoved(false);
    setError(undefined);

    void runBackoffStream(
      {
        signal: controller.signal,
        initialDelayMs: 600,
        maxDelayMs: 8_000,
        onError: (err) => {
          setConnected(false);
          setLoading(false);
          setError(err instanceof Error ? err.message : String(err));
        },
      },
      async ({ signal, resetBackoff, stop }) => {
        for await (const event of api.streamProjectState(projectId, { signal })) {
          if (signal.aborted) return;
          if (event.type === "state") {
            resetBackoff();
            setState((prev) => applyProjectStateVersionGuard(prev, event.state));
            setConnected(true);
            setLoading(false);
            setError(undefined);
          } else if (event.type === "removed") {
            setConnected(false);
            setLoading(false);
            setRemoved(true);
            stop();
            return;
          } else if (event.type === "end") {
            setConnected(false);
            setLoading(false);
            if (event.reason === "failed" && event.message) setError(event.message);
            if (isTerminalStreamEnd(event.reason)) stop();
            return;
          }
        }
        if (!signal.aborted) setConnected(false);
      },
    );

    return () => {
      controller.abort();
    };
  }, [projectId]);

  const applyTicketView = useCallback((ticket: TicketView) => {
    setState((prev) => upsertTicketInProjectState(prev, ticket));
  }, []);

  const removeTicket = useCallback((ticketId: TicketId) => {
    setState((prev) => removeTicketFromProjectState(prev, ticketId));
  }, []);

  const applyInboxItem = useCallback((item: InboxItem) => {
    setState((prev) => upsertInboxInProjectState(prev, item));
  }, []);

  return {
    state,
    loading,
    connected,
    removed,
    error,
    refresh,
    applyTicketView,
    removeTicket,
    applyInboxItem,
  };
}
