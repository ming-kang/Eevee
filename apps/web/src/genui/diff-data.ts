import { diffArrays } from "diff";

type Piece = { kind: "same" | "added" | "removed"; text: string };

export function textChanges(before: string, after: string, locale: string): Piece[] {
  const segmenter =
    typeof Intl.Segmenter === "function"
      ? new Intl.Segmenter(locale, { granularity: "word" })
      : undefined;
  const words = (text: string) =>
    segmenter ? Array.from(segmenter.segment(text), ({ segment }) => segment) : Array.from(text);
  const parts = diffArrays(words(before), words(after), { maxEditLength: 128 });
  if (!parts)
    return [
      { kind: "removed", text: before },
      { kind: "added", text: after },
    ];
  return parts.map(({ added, removed, value }) => ({
    kind: added ? "added" : removed ? "removed" : "same",
    text: value.join(""),
  }));
}
