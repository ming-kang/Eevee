import {
  type FileExchange,
  type FileThreadsQuery,
  type FileThreadsResponse,
  splitAnnotations,
} from "@eevee/protocol";
import type { RouterHistoryEvent, RouterHistoryIndex } from "./records.ts";

const MAX_EXCHANGES = 200;
const REPLY_WINDOW = 32;

const concerns = (
  annotations: NonNullable<FileExchange["annotations"]>,
  { path, workspace }: FileThreadsQuery,
) =>
  annotations.some(
    ({ source }) =>
      source?.kind === "file" && source.path === path && source.workspace === workspace,
  );

const message = ({ entryId, at, text }: RouterHistoryEvent) => ({ entryId, at, text });

function replies(index: RouterHistoryIndex, { id }: RouterHistoryEvent) {
  const following = index.following(id, REPLY_WINDOW);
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
    .flatMap((event): FileExchange[] => {
      const { annotations, body } = event.annotations
        ? { annotations: event.annotations, body: event.text }
        : splitAnnotations(event.text);
      return concerns(annotations, query)
        ? [
            {
              entryId: event.entryId,
              at: event.at,
              text: body,
              annotations,
              replies: replies(index, event),
            },
          ]
        : [];
    })
    .reverse();
  return { exchanges };
}
