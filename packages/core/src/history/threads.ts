import {
  type FileExchange,
  type FileThreadsQuery,
  type FileThreadsResponse,
  splitAnnotations,
} from "@eevee/protocol";
import type { RouterHistoryEvent, RouterHistoryIndex } from "./records.ts";

const MAX_EXCHANGES = 200;
const REPLY_WINDOW = 32;

const concerns = (event: RouterHistoryEvent, { path, workspace }: FileThreadsQuery) =>
  splitAnnotations(event.text).annotations.some(
    ({ source }) =>
      source?.kind === "file" &&
      source.path === path &&
      (!workspace || !source.workspace || source.workspace === workspace),
  );

const message = ({ entryId, at, text }: RouterHistoryEvent) => ({ entryId, at, text });

function replies(index: RouterHistoryIndex, { id }: RouterHistoryEvent) {
  const following = index.read(id + 1, id + 1 + REPLY_WINDOW);
  const end = following.findIndex(({ source }) => source !== "assistant" && source !== "dispatch");
  return following
    .slice(0, end < 0 ? undefined : end)
    .filter(({ source }) => source === "assistant")
    .map(message);
}

export function readFileThreads(
  index: RouterHistoryIndex,
  query: FileThreadsQuery,
): FileThreadsResponse {
  const exchanges = index
    .search({
      source: "user",
      query: `"path":${JSON.stringify(query.path)}`,
      limit: MAX_EXCHANGES,
    })
    .filter((event) => concerns(event, query))
    .map((event): FileExchange => ({ ...message(event), replies: replies(index, event) }))
    .reverse();
  return { exchanges };
}
