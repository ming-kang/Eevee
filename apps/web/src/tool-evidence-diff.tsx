import { useMemo, useState } from "react";
import { useI18n } from "./i18n.tsx";
import { editPreview } from "./tool-evidence.ts";
import { type EditEvidence, editEvidence } from "./tool-evidence-edit.ts";
import type { ToolStep } from "./transcript.ts";

const PAGE_SIZE = 100;

export function ToolEditEvidence({
  step,
  expanded = false,
  evidence,
}: {
  step: ToolStep;
  expanded?: boolean;
  evidence?: EditEvidence;
}) {
  const { t } = useI18n();
  const edit = useMemo(() => evidence ?? editEvidence(step), [evidence, step]);
  const [index, setIndex] = useState(0);
  if (!edit) return null;
  const { lines, requested } = edit;
  if (!lines.length) return <div className="tool-caption">{t("No changes.")}</div>;
  const pages = Math.ceil(lines.length / PAGE_SIZE);
  const page = Math.min(index, pages - 1);
  const { shown, shortened, remaining } = expanded
    ? {
        shown: lines.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE),
        shortened: false,
        remaining: 0,
      }
    : editPreview(lines);
  const numbered = shown.some((row) => row.number !== undefined);
  return (
    <div className="tool-edit">
      {requested && <div className="tool-caption">{t("Requested replacement")}</div>}
      <pre className="tool-preview tool-edit-lines" data-expanded={expanded || undefined}>
        {shown.map(({ kind, text, number }, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: Ordered lines can repeat.
          <span key={i} data-change={kind === "add" ? "added" : kind === "del" ? "removed" : kind}>
            {numbered && <span className="tool-line-number">{number}</span>}
            <span className="tool-sign">{kind === "add" ? "+" : kind === "del" ? "−" : " "}</span>
            {text === "\\ No newline at end of file" && kind === "meta"
              ? t("No newline at end of file")
              : text}
            {"\n"}
          </span>
        ))}
      </pre>
      {(remaining > 0 || shortened) && (
        <div className="tool-caption">
          {[
            shortened && t("Preview shortened"),
            remaining > 0 && t("{count} more lines", { count: remaining }),
          ]
            .filter(Boolean)
            .join(" · ")}
        </div>
      )}
      {expanded && pages > 1 && (
        <div className="tool-record-actions">
          <button type="button" disabled={page === 0} onClick={() => setIndex(page - 1)}>
            {t("Previous part")}
          </button>
          <span>
            {page + 1} / {pages}
          </span>
          <button type="button" disabled={page + 1 === pages} onClick={() => setIndex(page + 1)}>
            {t("Next part")}
          </button>
        </div>
      )}
    </div>
  );
}
