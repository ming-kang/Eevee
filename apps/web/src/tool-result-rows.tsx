import { useState } from "react";
import { addressOf } from "./address.ts";
import { useI18n } from "./i18n.tsx";
import { MatchedText } from "./matched-text.tsx";
import { PlaceLink } from "./place-link.tsx";
import { openEeveeRef, useRichMarkdown } from "./rich-markdown.tsx";
import { fileTarget } from "./step-target.ts";
import type { ResultRow, ToolResults } from "./tool-results.ts";

function Result({
  row,
  query,
  jump,
}: {
  row: ResultRow;
  query: string;
  jump?: (key: string) => void;
}) {
  const env = useRichMarkdown();
  const { lead, author, text, quote, mark, note, target } = row;
  const match = target?.kind === "match";
  const body = (
    <>
      <span className="tool-result-lead" title={lead}>
        {lead}
      </span>
      <span className="tool-result-body">
        {author && <span className="tool-result-author">{author}</span>}
        {text && (
          <span className="tool-result-text">
            <MatchedText text={text} query={query} />
          </span>
        )}
        {quote && (
          <span className="tool-result-context">
            <MatchedText text={quote} query={query} />
          </span>
        )}
        {mark && (
          <span className="tool-result-context">
            <MatchedText text={mark} query={query} />
          </span>
        )}
      </span>
      {note && <span className="tool-result-note">{note}</span>}
    </>
  );
  if (target?.kind === "local") {
    if (jump)
      return (
        <button type="button" className="tool-result" onClick={() => jump(target.key)}>
          {body}
        </button>
      );
  } else if (env && target) {
    const ref = match ? fileTarget(target.path, env.workspaces, target.line) : target;
    if (ref && !(ref.kind === "ticket" && env.isTicketGone(ref.ticketId)))
      return (
        <PlaceLink
          className="tool-result"
          href={addressOf(ref, env.projectId, undefined, env.workspaces)}
          open={() => openEeveeRef(env, ref)}
        >
          {body}
        </PlaceLink>
      );
  }
  return <div className="tool-result">{body}</div>;
}

export function ToolResultRows({
  results,
  reveal,
  jump,
}: {
  results: ToolResults;
  reveal: boolean;
  jump?: (key: string) => void;
}) {
  const { t } = useI18n();
  const [limit, setLimit] = useState(3);
  if (!results.rows.length) return <div className="tool-caption">{t(results.empty)}</div>;
  const shown = reveal ? results.rows : results.rows.slice(0, limit);
  const query = results.query?.replaceAll('"', "") ?? "";
  return (
    <div
      className="tool-results"
      data-files={shown[0]?.target?.kind === "match" || undefined}
      data-reveal={reveal || undefined}
    >
      {shown.map((row) => (
        <Result key={row.id} row={row} query={query} jump={jump} />
      ))}
      {shown.length < results.rows.length && (
        <button className="tool-show-more" type="button" onClick={() => setLimit(limit + 10)}>
          {t("Show more")} · {results.rows.length - shown.length}
        </button>
      )}
    </div>
  );
}
