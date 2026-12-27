import {
  asConversationView,
  BACKGROUND_CONTEXT,
  ConversationTranscript,
  type ConversationViewPayload,
  type TranscriptItem as DurableItem,
  httpEntryLoader,
  type ProjectId,
  syntheticWindowView,
  withAbortSignal,
} from "@eevee/protocol";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { api } from "./api.ts";
import { onReconnect } from "./connection.ts";
import { type Problem, toProblem } from "./error-messages.ts";
import {
  entryIdFromKey,
  gapItemKey,
  type ReadEntries,
  readAround,
  reduceTranscriptItems,
} from "./transcript-history.ts";
import { questionIdFromKey, type TranscriptFocus } from "./transcript-position.ts";

const PAGE = 60;
const EMPTY_ITEMS: readonly DurableItem[] = [];

export type TranscriptHistoryRequest =
  | { kind: "earlier" }
  | { kind: "gap"; key: string }
  | { kind: "reveal"; target: TranscriptFocus; end: number };

export function useTranscriptHistory(
  projectId: ProjectId,
  view: ConversationViewPayload | undefined,
  read: ReadEntries,
  hidden: boolean,
  target: TranscriptFocus | undefined,
) {
  const conversationId = view?.conversation.id;
  const holder = useRef<{
    read: ReadEntries;
    conversationId?: number;
    transcript: ConversationTranscript;
  }>(undefined);
  if (
    !holder.current ||
    holder.current.read !== read ||
    (holder.current.conversationId !== undefined &&
      conversationId !== undefined &&
      holder.current.conversationId !== conversationId)
  ) {
    holder.current = {
      read,
      conversationId,
      transcript: new ConversationTranscript(httpEntryLoader(read), { pageSize: PAGE }),
    };
  } else if (conversationId !== undefined) {
    holder.current.conversationId = conversationId;
  }
  const transcript = holder.current.transcript;
  const [, bumpRevision] = useReducer((value: number) => value + 1, 0);
  const transcriptView = view ? transcript.merge(asConversationView(view)) : undefined;
  const items = transcriptView?.items ?? EMPTY_ITEMS;
  const reduced = useMemo(() => reduceTranscriptItems(items), [items]);
  const canLoadEarlier = items[0]?.kind === "earlier";
  const first = items[canLoadEarlier ? 1 : 0];

  const [request, setRequest] = useState<TranscriptHistoryRequest>();
  const [failure, setFailure] = useState<{
    request: TranscriptHistoryRequest;
    problem: Problem;
    target?: TranscriptFocus;
  }>();
  const [located, setLocated] = useState<TranscriptFocus>();
  const inFlight = useRef<AbortController>(undefined);

  const load = useCallback(
    (next: TranscriptHistoryRequest) => {
      if (inFlight.current) return;
      const controller = new AbortController();
      inFlight.current = controller;
      const { signal } = controller;
      const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
      setFailure(undefined);
      setRequest(next);
      void (async () => {
        if (next.kind === "earlier") {
          await transcript.loadEarlier(context);
          return;
        }
        if (next.kind === "gap") {
          const gap = items.find((item) => item.kind === "gap" && gapItemKey(item) === next.key);
          if (gap?.kind === "gap") await transcript.fillGap(gap, context);
          return;
        }
        const questionId = questionIdFromKey(next.target.key);
        const entryId = questionId
          ? (await api.locateQuestion(projectId, questionId, signal)).entryId
          : entryIdFromKey(next.target.key);
        if (!entryId || signal.aborted || !view) return;
        const page = await readAround(read, entryId, next.end, signal);
        if (page && !signal.aborted) {
          transcript.merge(syntheticWindowView(view, page.entries, page.before));
          setLocated(next.target);
        }
      })()
        .then(() => {
          if (!signal.aborted) bumpRevision();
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
    [projectId, read, transcript, target, view, items],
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

  const earlier = useCallback(() => {
    if (canLoadEarlier) load({ kind: "earlier" });
  }, [canLoadEarlier, load]);

  const end = reduced.latestEntryId;
  const entryId = target && entryIdFromKey(target.key);
  const resolved =
    !target ||
    target === located ||
    target.conversationId !== conversationId ||
    (!canLoadEarlier && !reduced.hasGaps) ||
    !end ||
    (entryId !== undefined && reduced.entryIds.has(entryId));

  return {
    past: reduced.past,
    current: reduced.current,
    hasEntries: reduced.hasEntries,
    latestEntryId: reduced.latestEntryId,
    canLoadEarlier,
    firstEntryId: first?.kind === "entry" ? Number(first.entry.id) : undefined,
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
  firstReadable: string | undefined,
  addressed: boolean,
) {
  const [before, setBefore] = useState<string>();
  const { canLoadEarlier, request, failure, earlier } = history;
  useEffect(() => {
    if (before !== undefined && (before !== firstReadable || hidden || !canLoadEarlier)) {
      setBefore(undefined);
      return;
    }
    if (hidden || !canLoadEarlier || request || failure) return;
    if (before !== undefined || (!firstReadable && !addressed)) earlier();
  }, [hidden, canLoadEarlier, request, failure, firstReadable, before, addressed, earlier]);
  return useCallback(() => {
    setBefore(firstReadable);
    earlier();
  }, [firstReadable, earlier]);
}
