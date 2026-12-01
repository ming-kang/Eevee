import {
  type ConversationUsageSummary,
  type ConversationViewPayload,
  type EntryRecordPayload,
  type ParsedConversationAgent,
  type ParsedConversationLive,
  type ParsedConversationView,
  type ProjectId,
  parseConversationView,
  type QueuedConversationInput,
  type RunFailureSummary,
  type TicketId,
} from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "./api.ts";
import { isTerminalStreamEnd, runBackoffStream } from "./backoff.ts";
import { type ContextUsage, lastContextUsage } from "./transcript.ts";

export type ConversationTarget =
  | { readonly kind: "router"; readonly projectId: ProjectId }
  | { readonly kind: "ticket"; readonly projectId: ProjectId; readonly ticketId: TicketId };

export type ConversationStreamState = {
  readonly view: ConversationViewPayload | undefined;
  readonly entries: readonly EntryRecordPayload[];
  readonly parsed: ParsedConversationView;
  readonly live: ParsedConversationLive;
  readonly queuedInputs: readonly QueuedConversationInput[];
  readonly runFailure: RunFailureSummary | undefined;
  readonly agent: ParsedConversationAgent;
  readonly usage: ConversationUsageSummary | undefined;
  readonly contextUsage: ContextUsage | undefined;
  readonly hasMoreOlder: boolean;
  readonly loadingOlder: boolean;
  readonly loadOlder: () => Promise<void>;
  readonly streaming: boolean;
  readonly connected: boolean;
  readonly error: string | undefined;
};

export function conversationTargetKey(target: ConversationTarget | undefined): string {
  if (!target) return "";
  return target.kind === "router"
    ? `router:${target.projectId}`
    : `ticket:${target.projectId}:${target.ticketId}`;
}

export function useConversationStream(
  target: ConversationTarget | undefined,
): ConversationStreamState {
  const [view, setView] = useState<ConversationViewPayload | undefined>(undefined);
  const [olderEntries, setOlderEntries] = useState<EntryRecordPayload[]>([]);
  const [olderExhausted, setOlderExhausted] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  const kind = target?.kind;
  const projectId = target?.projectId;
  const ticketId = target?.kind === "ticket" ? target.ticketId : undefined;

  useEffect(() => {
    if (!kind || !projectId || (kind === "ticket" && !ticketId)) {
      setView(undefined);
      setOlderEntries([]);
      setOlderExhausted(false);
      setConnected(false);
      setError(undefined);
      return;
    }

    const controller = new AbortController();
    setView(undefined);
    setOlderEntries([]);
    setOlderExhausted(false);
    setConnected(false);
    setError(undefined);

    void runBackoffStream(
      {
        signal: controller.signal,
        initialDelayMs: 600,
        maxDelayMs: 8_000,
        onError: (err) => {
          setConnected(false);
          setError(err instanceof Error ? err.message : String(err));
        },
      },
      async ({ signal, resetBackoff, stop }) => {
        const stream =
          kind === "router"
            ? api.streamRouter(projectId, { signal, min: 60, max: 140 })
            : api.streamTicket(projectId, ticketId as TicketId, { signal, min: 60, max: 140 });

        for await (const event of stream) {
          if (signal.aborted) return;
          if (event.type === "snapshot" || event.type === "patch") {
            resetBackoff();
            if (event.type === "snapshot") {
              setOlderEntries([]);
              setOlderExhausted(false);
            }
            setView(event.view);
            setConnected(true);
            setError(undefined);
          } else if (event.type === "failed") {
            setError(event.message);
          } else if (event.type === "end") {
            setConnected(false);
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
  }, [kind, projectId, ticketId]);

  const loadOlder = useCallback(async () => {
    if (!kind || !projectId || (kind === "ticket" && !ticketId) || loadingOlder) return;
    const earliestId = olderEntries[0]?.id ?? view?.entries[0]?.id;
    if (earliestId === undefined || earliestId <= 1) {
      setOlderExhausted(true);
      return;
    }
    setLoadingOlder(true);
    try {
      const opts = {
        order: "descending" as const,
        maxEntryId: earliestId - 1,
        limit: 50,
      };
      const page =
        kind === "router"
          ? await api.listRouterEntries(projectId, opts)
          : await api.listTicketEntries(projectId, ticketId as TicketId, opts);
      const chronological = [...page.entries].reverse();
      if (chronological.length === 0) {
        setOlderExhausted(true);
        return;
      }
      setOlderEntries((prev) => {
        const seen = new Set(prev.map((e) => e.id));
        return [...chronological.filter((e) => !seen.has(e.id)), ...prev];
      });
      setOlderExhausted(page.nextCursor === undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingOlder(false);
    }
  }, [kind, projectId, ticketId, loadingOlder, olderEntries, view]);

  const entries = useMemo<EntryRecordPayload[]>(() => {
    const liveEntries = view?.entries ?? [];
    if (olderEntries.length === 0) return liveEntries;
    const liveIds = new Set(liveEntries.map((e) => e.id));
    return [...olderEntries.filter((e) => !liveIds.has(e.id)), ...liveEntries];
  }, [olderEntries, view]);

  const parsed = useMemo(() => parseConversationView(view), [view]);
  const contextUsage = useMemo(() => lastContextUsage(entries), [entries]);
  const hasMoreOlder = !olderExhausted && (olderEntries.length > 0 || view?.before !== undefined);

  return {
    view,
    entries,
    parsed,
    live: parsed.live,
    queuedInputs: parsed.queuedInputs,
    runFailure: parsed.live.runFailure,
    agent: parsed.agent,
    usage: parsed.usage,
    contextUsage,
    hasMoreOlder,
    loadingOlder,
    loadOlder,
    streaming: connected && parsed.live.busy,
    connected,
    error,
  };
}
