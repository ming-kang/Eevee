import { ChevronFirst, ChevronLast, ChevronLeft, ChevronRight, Copy } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { matches } from "../surfaces/history/history.ts";
import type { ToolRecord } from "../surfaces/history/lookup.ts";
import { type Origin, textParts } from "../surfaces/history/lookup.ts";
import { errorToast, IconButton, pushToast } from "../ui/index.ts";
import { useInspectorLabels } from "./labels.ts";

export function Highlighted({ text, terms }: { text: string; terms: readonly string[] }) {
  if (!terms.length) return text;
  const spans = [];
  let from = 0;
  for (const { start, end } of matches(text, terms)) {
    spans.push(
      text.slice(from, start),
      <mark key={`${start}:${end}`}>{text.slice(start, end)}</mark>,
    );
    from = end;
  }
  spans.push(text.slice(from));
  return spans;
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const t = useInspectorLabels();
  return (
    <IconButton
      size="sm"
      aria-label={t.copy}
      title={t.copy}
      onClick={() =>
        navigator.clipboard.writeText(text).then(
          () => pushToast({ title: t.copied, tone: "success" }),
          (error) => errorToast(label, error),
        )
      }
    >
      <Copy size={14} aria-hidden="true" />
    </IconButton>
  );
}

export function TextSection({
  part,
  heading,
  text,
  terms,
  origin,
  record,
}: {
  part: "arguments" | "output" | "code" | "call" | "result";
  heading: string;
  text: string;
  terms: readonly string[];
  origin: Origin;
  record: ToolRecord;
}) {
  const t = useInspectorLabels();
  const parts = useMemo(() => textParts(text), [text]);
  const [selected, setSelected] = useState(() =>
    terms.length
      ? Math.max(
          0,
          parts.findIndex((item) => matches(item, terms).length > 0),
        )
      : 0,
  );
  const page = Math.min(selected, parts.length - 1);
  const end = parts.length - 1;
  const section = useRef<HTMLElement>(null);
  function show(index: number) {
    setSelected(index);
    const element = section.current;
    const body = element?.closest<HTMLElement>(".ui-dialog-body");
    if (!element || !body) return;
    body.scrollTop += element.getBoundingClientRect().top - body.getBoundingClientRect().top - 4;
  }
  return (
    <section className="ti-block" ref={section}>
      <header>
        <strong>{heading}</strong>
        <CopyButton text={text} label={t.copyFailed} />
        {parts.length > 1 && (
          <>
            <IconButton size="sm" aria-label={t.first} disabled={!page} onClick={() => show(0)}>
              <ChevronFirst size={14} />
            </IconButton>
            <IconButton
              size="sm"
              aria-label={t.earlier}
              disabled={!page}
              onClick={() => show(page - 1)}
            >
              <ChevronLeft size={14} />
            </IconButton>
            <span className="ti-pager-note">{t.parts(page + 1, parts.length)}</span>
            <IconButton
              size="sm"
              aria-label={t.later}
              disabled={page === end}
              onClick={() => show(page + 1)}
            >
              <ChevronRight size={14} />
            </IconButton>
            <IconButton
              size="sm"
              aria-label={t.last}
              disabled={page === end}
              onClick={() => show(end)}
            >
              <ChevronLast size={14} />
            </IconButton>
          </>
        )}
      </header>
      <pre
        data-entry-id={origin.entryId}
        data-conversation-id={record.conversationId}
        data-tool-call-id={record.tool.id}
        data-tool-model-index={origin.modelIndex}
        data-tool-part={part}
      >
        <Highlighted text={parts[page] ?? ""} terms={terms} />
      </pre>
    </section>
  );
}
