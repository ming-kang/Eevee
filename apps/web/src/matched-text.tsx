import { Fragment, type ReactNode } from "react";
import { matchedCharacters } from "./matched-characters.ts";

export function MatchedText({ text, query }: { text: string; query: string }): ReactNode {
  const hits = matchedCharacters(text, query);
  if (!hits.size) return text;
  const runs: { start: number; text: string; hit: boolean }[] = [];
  for (let index = 0; index < text.length; index++) {
    const hit = hits.has(index);
    const last = runs.at(-1);
    if (last?.hit === hit) last.text += text[index];
    else runs.push({ start: index, text: text[index] ?? "", hit });
  }
  return runs.map((run) =>
    run.hit ? (
      <mark key={run.start}>{run.text}</mark>
    ) : (
      <Fragment key={run.start}>{run.text}</Fragment>
    ),
  );
}
