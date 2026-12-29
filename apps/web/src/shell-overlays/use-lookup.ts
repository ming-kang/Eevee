import type { ProjectId } from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import { useEffect, useState } from "react";
import { client } from "../lib/client.ts";
import { useQuery } from "../lib/use-query.ts";
import { fileLocation, type PaletteMode, ticketQuery } from "./command-results.ts";

async function findFiles(projectId: ProjectId, path: string, limit: number, signal: AbortSignal) {
  const { files } = await client.listProjectFiles(projectId, {
    q: path || undefined,
    limit,
    signal,
  });
  if (files.length || !/[/.]/.test(path) || signal.aborted) return files;
  try {
    const match = await client.resolveProjectFile(projectId, { path }, signal);
    return "file" in match ? [match.file] : [];
  } catch (error) {
    if (error instanceof EeveeApiError && error.status === 404) return [];
    throw error;
  }
}

export function useLookup(
  projectId: ProjectId | undefined,
  revision: number | undefined,
  mode: PaletteMode,
  input: string,
  composing: boolean,
) {
  const query = input.trim();
  const [settled, setSettled] = useState("");
  useEffect(() => {
    if (!query || composing) {
      setSettled("");
      return;
    }
    const timer = setTimeout(() => setSettled(query), 150);
    return () => clearTimeout(timer);
  }, [query, composing]);
  const ready = !!projectId && !composing && settled === query;
  const filesOnly = mode === "quick-open";
  const limit = filesOnly ? 100 : 8;
  const { path } = fileLocation(query);
  const files = useQuery(
    `${projectId}/${revision}/${limit}/${path}`,
    ready && (filesOnly || !!query),
    async (signal) => (projectId ? findFiles(projectId, path, limit, signal) : []),
  );
  const tickets = useQuery(
    `${projectId}/${query}`,
    ready && !filesOnly && !!query,
    async (signal) =>
      projectId
        ? client.searchTickets(projectId, { q: ticketQuery(query), limit: 8 }, signal)
        : undefined,
  );
  const messages = useQuery(
    `${projectId}/${query}`,
    ready && !filesOnly && !!query,
    async (signal) =>
      projectId
        ? client.getRouterTree(
            projectId,
            { mode: "dialogue", query: query.slice(0, 256), limit: 6 },
            signal,
          )
        : undefined,
  );
  return {
    files,
    tickets,
    messages,
    pending:
      !!projectId &&
      !composing &&
      (!ready || files.loading || (!filesOnly && (tickets.loading || messages.loading))),
  };
}
