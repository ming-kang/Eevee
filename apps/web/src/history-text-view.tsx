import { Fragment } from "react";
import { historyHits } from "./history-matches-view.ts";

export function HistoryText({ text, query }: { text: string; query: string }) {
  if (!query) return text;
  const { hits } = historyHits(text, query);
  if (!hits.length) return text;
  return (
    <>
      {hits.map(({ start, end }, i) => (
        <Fragment key={start}>
          {text.slice(hits[i - 1]?.end ?? 0, start)}
          <mark>{text.slice(start, end)}</mark>
        </Fragment>
      ))}
      {text.slice(hits.at(-1)?.end)}
    </>
  );
}
