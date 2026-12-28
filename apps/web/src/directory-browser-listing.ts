import type { ListDirectoriesResponse } from "@eevee/protocol";
import { useEffect, useState } from "react";
import { api } from "./api.ts";
import {
  addFiles,
  type Direction,
  mergeDirectoryPage,
  type PickedFile,
  type PickerHistory,
  pickerTarget,
  travel,
} from "./directory-browser-core.ts";
import { type Problem, ProblemError, toProblem } from "./error-messages.ts";

export type Sort = "name" | "size" | "modifiedAt";
type Query = {
  path: string;
  q: string;
  sort: Sort;
  order: "asc" | "desc";
  direction?: Direction;
  offset: number;
};

export function pickerError(error: unknown): Problem {
  const problem = toProblem(error);
  if (problem.code !== "directory_unavailable") return problem;
  const detail = problem.detail ?? "";
  if (/EACCES|EPERM/.test(detail)) return { ...problem, text: "Permission denied: {path}" };
  if (/ENOENT/.test(detail)) return { ...problem, text: "Can’t find {path}." };
  return problem;
}

export function useDirectoryListing(mode: "files" | "directories", initialPath: string) {
  const [query, setQuery] = useState<Query>({
    path: initialPath,
    q: "",
    offset: 0,
    sort: "name",
    order: "asc",
  });
  const [history, setHistory] = useState<PickerHistory>({ past: [], current: "", future: [] });
  const [data, setData] = useState<ListDirectoriesResponse & { nextOffset: number }>();
  const [error, setError] = useState<Problem>();
  const [loading, setLoading] = useState(true);
  const [files, setFiles] = useState<PickedFile[]>([]);
  const [child, setChild] = useState<string>();
  const [filter, setFilter] = useState("");
  const [cursor, setCursor] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { direction, ...params } = query;
    async function load() {
      try {
        const page = await api.listDirectories({ ...params, mode, limit: 100 }, controller.signal);
        if (controller.signal.aborted) return;
        if (mode === "files" && page.file) {
          const file = page.file;
          setFiles((current) => addFiles(current, [file]));
          setCursor(
            Math.max(
              0,
              page.entries.findIndex((entry) => entry.path === file.path),
            ),
          );
        } else if (!pickerTarget(page))
          throw new ProblemError({ text: "Can’t find {path}.", params: { path: query.path } });
        setHistory((current) => travel(current, page.resolvedDir, direction));
        setData((current) => ({
          ...page,
          ...mergeDirectoryPage(current?.entries ?? [], page.entries, query.offset),
        }));
      } catch (reason) {
        if (!controller.signal.aborted) setError(pickerError(reason));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    const timer = setTimeout(load, query.q && !query.offset ? 140 : 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, mode]);

  function request(next: Query) {
    setLoading(true);
    setError(undefined);
    setQuery(next);
    if (!next.offset) setCursor(0);
  }
  function navigate(path: string, direction?: Direction) {
    setChild(undefined);
    setFilter("");
    request({ ...query, path, direction, offset: 0, q: "" });
  }
  function refine(value: string, sort?: Sort) {
    setFilter(value);
    const ascending = sort === query.sort ? query.order === "desc" : sort === "name";
    request({
      path: history.current,
      q: value.trim(),
      offset: 0,
      sort: sort ?? query.sort,
      order: !sort ? query.order : ascending ? "asc" : "desc",
    });
  }
  const visible = (!loading && !error) || query.offset ? data : undefined;
  const location = history.current;
  const back = error ? location : history.past.at(-1);
  const forward = history.future.at(-1);
  const target = visible && mode === "directories" ? pickerTarget(visible, child) : undefined;
  return {
    data,
    entries: visible?.entries ?? [],
    more: visible?.more,
    loading,
    error,
    query,
    location,
    back,
    forward,
    target,
    files,
    setFiles,
    child,
    setChild,
    cursor,
    setCursor,
    filter,
    refine,
    navigate,
    retry: () => request({ ...query }),
    loadMore: () =>
      data && request({ ...query, direction: undefined, path: location, offset: data.nextOffset }),
  };
}
