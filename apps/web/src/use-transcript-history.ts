import type { ConversationViewPayload, ProjectId } from "@eevee/protocol";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "./api.ts";
import { onReconnect } from "./connection.ts";
import { type Problem, toProblem } from "./error-messages.ts";
import type { HistoryGap } from "./transcript.ts";
import {
  entryIdFromKey,
  type HistoryWindow,
  mergeWindow,
  type ReadEntries,
  readAround,
  readEarlier,
  readGap,
} from "./transcript-history.ts";
import { questionIdFromKey, type TranscriptFocus } from "./transcript-position.ts";

type Request =
  | { kind: "earlier"; start: number }
  | HistoryGap
  | { kind: "reveal"; target: TranscriptFocus; end: number };

async function fetchPage(
  projectId: ProjectId,
  read: ReadEntries,
  request: Request,
  signal: AbortSignal,
): Promise<HistoryWindow | undefined> {
  if (request.kind === "earlier") return readEarlier(read, request.start, signal);
  if (request.kind === "gap") return readGap(read, request, signal);
  const { target, end } = request;
  const id = questionIdFromKey(target.key);
  const entryId = id
    ? (await api.locateQuestion(projectId, id, signal)).entryId
    : entryIdFromKey(target.key);
  return entryId ? readAround(read, entryId, end, signal) : undefined;
}

export function useTranscriptHistory(
  projectId: ProjectId,
  view: ConversationViewPayload | undefined,
  read: ReadEntries,
  hidden: boolean,
  target: TranscriptFocus | undefined,
) {
  const { entries, before } = view ?? {};
  const [held, setHeld] = useState<readonly HistoryWindow[]>([]);
  const windows = useMemo(
    () => (entries ? mergeWindow(held, { entries, before }) : held),
    [held, entries, before],
  );
  function holdPosition() {
    if (held !== windows) setHeld((current) => (current === held ? windows : current));
  }
  const [request, setRequest] = useState<Request>();
  const [failure, setFailure] = useState<{
    request: Request;
    problem: Problem;
    target?: TranscriptFocus;
  }>();
  const [located, setLocated] = useState<TranscriptFocus>();
  const inFlight = useRef<AbortController>(undefined);

  const load = useCallback(
    (next: Request) => {
      if (inFlight.current) return;
      const controller = new AbortController();
      inFlight.current = controller;
      const { signal } = controller;
      setFailure(undefined);
      setRequest(next);
      void fetchPage(projectId, read, next, signal)
        .then((page) => {
          if (signal.aborted) return;
          if (page) setHeld((old) => mergeWindow(old, page));
          if (next.kind === "reveal") setLocated(next.target);
        })
        .catch((cause) => {
          if (signal.aborted) return;
          controller.abort();
          setFailure({ request: next, problem: toProblem(cause), target });
        })
        .finally(() => {
          if (inFlight.current !== controller) return;
          inFlight.current = undefined;
          setRequest(undefined);
        });
    },
    [projectId, read, target],
  );

  useEffect(
    () =>
      onReconnect(() =>
        setFailure((previous) => (previous?.problem.offline ? undefined : previous)),
      ),
    [],
  );

  useLayoutEffect(() => {
    if (hidden) return;
    setRequest(undefined);
    setFailure((previous) => (previous?.target === target ? previous : undefined));
    return () => {
      inFlight.current?.abort();
      inFlight.current = undefined;
    };
  }, [hidden, target]);

  const start = windows[0]?.entries[0]?.id;
  const canLoadEarlier = !!windows[0]?.before && !!start;
  const earlier = useCallback(() => {
    if (start && canLoadEarlier) load({ kind: "earlier", start });
  }, [start, canLoadEarlier, load]);
  const end = windows.at(-1)?.entries.at(-1)?.id;
  const entryId = target && entryIdFromKey(target.key);
  const resolved =
    !target ||
    target === located ||
    target.conversationId !== view?.conversation.id ||
    (!canLoadEarlier && windows.length <= 1) ||
    !end ||
    (entryId !== undefined &&
      windows.some(
        (window) =>
          entryId >= (window.entries[0]?.id ?? Infinity) &&
          entryId <= (window.entries.at(-1)?.id ?? 0),
      ));

  return {
    windows,
    holdPosition,
    canLoadEarlier,
    earlier,
    load,
    request,
    failure,
    resolved,
    reveal:
      !hidden && !resolved && !failure && target && end
        ? () => load({ kind: "reveal", target, end })
        : undefined,
  };
}

export function useEarlierMessages(
  history: ReturnType<typeof useTranscriptHistory>,
  hidden: boolean,
  readable: number,
  addressed: boolean,
) {
  const [wanted, setWanted] = useState(0);
  const { canLoadEarlier, request, failure, earlier } = history;
  useEffect(() => {
    if (
      !hidden &&
      canLoadEarlier &&
      !request &&
      !failure &&
      readable < (wanted || (addressed ? 0 : 1))
    )
      earlier();
  }, [hidden, canLoadEarlier, request, failure, readable, wanted, addressed, earlier]);
  return useCallback(() => {
    setWanted(readable + 1);
    earlier();
  }, [readable, earlier]);
}
