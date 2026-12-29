import type { ListDirectoriesQuery } from "@eevee/protocol";
import { useEffect, useState } from "react";
import { client } from "../lib/client.ts";
import { errorDetail } from "../lib/errors.ts";
import {
  addFiles,
  type Direction,
  type History,
  type LocalFile,
  mergePage,
  type Page,
  type Sort,
  visit,
} from "./picker-model.ts";

type Query = Required<Pick<ListDirectoriesQuery, "path" | "sort" | "order" | "offset" | "q">> & {
  move?: Direction;
};
export function useListing(mode: "files" | "directories", initialPath: string) {
  const [query, setQuery] = useState<Query>({
    path: initialPath.trim(),
    sort: "name",
    order: "asc",
    offset: 0,
    q: "",
  });
  const [history, setHistory] = useState<History>({ current: "", back: [], forward: [] });
  const [page, setPage] = useState<Page>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [files, setFiles] = useState<LocalFile[]>([]);
  const [child, setChild] = useState("");
  const [cursor, setCursor] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const { move, ...params } = query;
    async function fetchPage() {
      try {
        const data = await client.listDirectories(
          { ...params, q: params.q.trim(), mode, limit: 80 },
          signal,
        );
        if (signal.aborted) return;
        if (mode === "files" && data.file) {
          const file = data.file;
          setFiles((values) => addFiles(values, [file]));
          setCursor(
            Math.max(
              0,
              data.entries.findIndex((entry) => entry.path === file.path),
            ),
          );
        } else if (data.exactDirectory !== data.resolvedDir) throw new Error(query.path);
        setHistory((h) => visit(h, data.resolvedDir, move));
        setPage((old) => mergePage(old, data, query.offset));
      } catch (reason) {
        if (!signal.aborted) setError(errorDetail(reason));
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    }
    const timer = window.setTimeout(fetchPage, params.q && !params.offset ? 150 : 0);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [mode, query]);
  function load(next: Query) {
    setQuery(next);
    setLoading(true);
    setError("");
    if (!next.offset) {
      setCursor(0);
      setChild("");
    }
  }
  function go(path: string, move?: Direction) {
    load({ ...query, path, offset: 0, q: "", move });
  }
  function filter(q: string, sort?: Sort) {
    const order = !sort
      ? query.order
      : sort === query.sort
        ? query.order === "asc"
          ? "desc"
          : "asc"
        : sort === "name"
          ? "asc"
          : "desc";
    load({ path: history.current, q, sort: sort ?? query.sort, order, offset: 0 });
  }
  const visible = (!loading && !error) || query.offset ? page : undefined;
  const target =
    mode === "directories" && visible?.exactDirectory ? child || visible.exactDirectory : undefined;
  return {
    query,
    loading,
    error,
    page,
    target,
    entries: visible?.entries ?? [],
    files,
    setFiles,
    child,
    setChild,
    cursor,
    setCursor,
    go,
    filter,
    location: history.current,
    back: error ? history.current : history.back.at(-1),
    forward: history.forward.at(-1),
    parent: visible?.parentDir,
    retry: () => load({ ...query }),
    more: visible?.more
      ? () => {
          if (!loading)
            load({ ...query, path: history.current, offset: visible.next, move: undefined });
        }
      : undefined,
  };
}
