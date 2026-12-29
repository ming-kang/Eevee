import type { ProjectId, TreePage, TreeQuery } from "@eevee/protocol";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { client } from "../../lib/client.ts";
import { cursorFor, type Direction, joinPage, listHistory } from "./history.ts";
import { observeMarks } from "./marks.ts";

type Read = { query: TreeQuery; direction?: Direction; debounce?: boolean };
type Failure = { request: Read; error: unknown };

export function useTree(projectId: ProjectId, initial: TreeQuery, active: boolean) {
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
        const read = (params: TreeQuery) => client.getRouterTree(projectId, params, signal);
        const response = await (root.around ? read(query) : listHistory(read, query));
        if (signal.aborted) return;
        const element = scroll.current;
        if (direction === "older" && root.around && element) {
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
  }, [projectId, request, active, root]);

  useEffect(
    () =>
      observeMarks((change) => {
        if (change.projectId !== projectId || change.kind === "read") return;
        setPage(
          (previous) =>
            previous && {
              ...previous,
              rows: previous.rows.map((row) =>
                row.entryId === change.entryId ? { ...row, marks: change.marks } : row,
              ),
            },
        );
        if (root.query || root.marked) {
          setFailure(undefined);
          setRequest({ query: root });
        } else setRequest((previous) => previous && { ...previous });
      }),
    [projectId, root],
  );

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
