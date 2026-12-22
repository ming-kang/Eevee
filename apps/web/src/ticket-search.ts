import type { ProjectId, TicketMatch, TicketSummary } from "@eevee/protocol";
import { useCallback, useEffect, useState } from "react";
import { api } from "./api.ts";
import { toProblem } from "./error-messages.ts";
import { useProjectSignal } from "./project-events.tsx";
import {
  forgetDeletedMatches,
  type TicketSearchResult,
  visibleSearch,
} from "./ticket-search-core.ts";

const DEBOUNCE_MS = 150;
const NO_TICKETS: readonly TicketSummary[] = [];
const NO_MATCHES: readonly TicketMatch[] = [];

export function useTicketSearch(projectId: ProjectId | undefined, input: string) {
  const query = input.trim();
  const [result, setResult] = useState<TicketSearchResult>();
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt repeats an unchanged search.
  useEffect(() => {
    if (!projectId || !query) {
      setResult(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => {
      api.searchTickets(projectId, { q: query }, signal).then(
        (found) => {
          if (!signal.aborted) setResult({ ...found, query });
        },
        (cause) => {
          if (signal.aborted) return;
          const error = toProblem(cause);
          setResult((held) => ({
            tickets: visibleSearch(held, query)?.tickets ?? [],
            matches: visibleSearch(held, query)?.matches ?? [],
            more: false,
            query,
            error,
          }));
        },
      );
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [projectId, query, attempt]);

  useProjectSignal((signal) => {
    if (signal.type === "snapshot") retry();
    else setResult((held) => forgetDeletedMatches(held, signal));
  });

  const held = visibleSearch(result, query);
  const settled = held?.query === query;
  return {
    tickets: held?.tickets ?? NO_TICKETS,
    matches: held?.matches ?? NO_MATCHES,
    pending: !!projectId && !!query && !settled,
    more: settled && held.more,
    error: settled ? held.error : undefined,
    retry,
  };
}
