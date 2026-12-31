import { Fragment } from "react";
import type { FileResultDetail } from "./command-results.ts";
import {
  type HighlightFn,
  type HighlightPart,
  highlightFilename,
  trailEntries,
} from "./file-rows.ts";

function Parts({ parts }: { parts: HighlightPart[] }) {
  let offset = 0;
  return parts.map((part) => {
    const key = offset;
    offset += part.text.length;
    return part.hit ? (
      <mark key={key}>{part.text}</mark>
    ) : (
      <Fragment key={key}>{part.text}</Fragment>
    );
  });
}

export function FileOptionContent({
  file,
  highlight,
}: {
  file: FileResultDetail;
  highlight: HighlightFn;
}) {
  const nameParts = highlightFilename(file.name, highlight);
  return (
    <>
      <span className="go-filename">
        <span>
          <Parts parts={nameParts.head} />
        </span>
        <span>
          <Parts parts={nameParts.tail} />
          {file.line ? <span className="go-line-tail">{`:${file.line}`}</span> : null}
        </span>
      </span>
      {file.rootLabel && (
        <span className="go-root">
          <Parts parts={highlight(file.rootLabel)} />
        </span>
      )}
      {file.segments.length > 0 || file.line ? (
        <span className="go-trail">
          {file.line ? <span className="go-line-trail">{`:${file.line}`}</span> : null}
          {trailEntries(file.segments, file.keySegments).map((entry) => (
            <Fragment key={entry.key}>
              {entry.separator && (
                <i className="go-sep" aria-hidden="true">
                  /
                </i>
              )}
              <span className={entry.keyDir ? "go-key-dir" : undefined}>
                <Parts parts={highlight(entry.segment)} />
              </span>
            </Fragment>
          ))}
        </span>
      ) : null}
    </>
  );
}
