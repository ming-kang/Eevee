import type { ProjectId, TreePage, TreeQuery, TreeRow } from "@eevee/protocol";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { client } from "../../lib/client.ts";
import { cursorFor, type Direction, joinPage } from "./history.ts";
import { messageAt, observeMarks, personalMark, replaceMarked, sameMark } from "./marks.ts";

type Read = { query: TreeQuery; direction?: Direction; debounce?: boolean };
type Failure = { request: Read; error: unknown };

export function useTree(
  projectId: ProjectId,
  initial: TreeQuery,
  active: boolean,
  order: "list" | "reading",
) {
  const [page, setPage] = useState<TreePage>();
  const [failure, setFailure] = useState<Failure>();
  const [request, setRequest] = useState<Read | undefined>(() => ({
    query: initial,
    debounce: !!initial.query,
  }));
  const scroll = useRef<HTMLDivElement>(null);
  const prepend = useRef<{ height: number; top: number } | undefined>(undefined);
  const root = useRef(initial).current;

  useEffect(() => {
    if (!request || !active) return;
    const controller = new AbortController();
    const { signal } = controller;
    const { query, direction } = request;
    async function load() {
      try {
        const response = await client.getRouterTree(projectId, query, signal);
        if (signal.aborted) return;
        const element = scroll.current;
        if (direction === (order === "reading" ? "older" : "newer") && element?.clientHeight) {
          prepend.current = { height: element.scrollHeight, top: element.scrollTop };
        }
        setPage((previous) =>
          previous && direction ? joinPage(previous, response, direction) : response,
        );
      } catch (error) {
        if (!signal.aborted) setFailure({ request: { query, direction }, error });
      } finally {
        if (!signal.aborted) setRequest(undefined);
      }
    }
    const timer = window.setTimeout(() => void load(), request.debounce ? 250 : 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [projectId, request, active, order]);

  const visibleRow = useEffectEvent((entryId: number) => page && messageAt(page.rows, entryId));
  useEffect(() => {
    const checks = new Map<number, AbortController>();
    const removed = new Map<number, TreeRow>();
    const stop = observeMarks((change) => {
      if (change.projectId !== projectId || change.kind === "read" || root.source === "tool")
        return;
      const { entryId, marks } = change;
      setRequest((previous) => previous && { ...previous });
      const before = visibleRow(entryId);
      const cached = removed.get(entryId);
      const restore = cached && sameMark(personalMark(cached.marks), personalMark(marks));
      const hide = root.marked && !marks.length;
      if (before && hide) removed.set(entryId, before);
      setPage((previous) => {
        if (!previous) return previous;
        if (hide) return replaceMarked(previous, entryId);
        if (!before && cached && restore)
          return replaceMarked(previous, entryId, { ...cached, marks }, true);
        const found = messageAt(previous.rows, entryId);
        if (!found) return previous;
        return {
          ...previous,
          rows: previous.rows.map((row) => (row === found ? { ...row, marks } : row)),
        };
      });
      checks.get(entryId)?.abort();
      if (order !== "list" || hide || (!root.query && (!root.marked || before || restore))) return;
      const controller = new AbortController();
      checks.set(entryId, controller);
      client
        .getRouterTree(projectId, { ...root, around: entryId, limit: 1 }, controller.signal)
        .then((response) => {
          if (controller.signal.aborted) return;
          const match = messageAt(response.rows, entryId);
          if (!match && before) removed.set(entryId, before);
          setPage((previous) => previous && replaceMarked(previous, entryId, match, !!cached));
        })
        .catch(() => {})
        .finally(() => {
          if (checks.get(entryId) === controller) checks.delete(entryId);
        });
    });
    return () => {
      stop();
      for (const check of checks.values()) check.abort();
    };
  }, [projectId, root, order]);

  useLayoutEffect(() => {
    const previous = prepend.current;
    const element = scroll.current;
    if (!previous || !element || !page) return;
    element.scrollTop = element.scrollHeight - previous.height + previous.top;
    prepend.current = undefined;
  }, [page]);

  function fetch(next: Read) {
    if (request) return;
    setFailure(undefined);
    setRequest(next);
  }
  function loadMore(direction: Direction) {
    if (page?.[direction] && page.rows.length)
      fetch({ direction, query: cursorFor(root, page, direction) });
  }
  return {
    page,
    failure,
    request,
    scroll,
    loadMore,
    retry: () => failure && fetch(failure.request),
    refresh: () => fetch({ query: root }),
  };
}

export type TreeWindow = ReturnType<typeof useTree>;
