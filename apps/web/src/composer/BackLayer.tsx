import type { Annotation, ProjectId } from "@eevee/protocol";
import { ChevronDown, ChevronUp } from "lucide-react";
import { type ReactNode, useState } from "react";
import { quoteKey } from "./back-layer-model.ts";
import type { DraftStore } from "./draft-store.ts";
import { useLabels } from "./labels.ts";
import { rowText, type useQueue } from "./Queue.tsx";
import { QuoteRow } from "./QuoteRow.tsx";
import "./back-layer.css";

type Panel = { kind: "quotes"; id?: number; writing?: boolean } | { kind: "queued" | "saved" };

function Toggle({ label, open, onClick }: { label: string; open: boolean; onClick: () => void }) {
  const Chevron = open ? ChevronDown : ChevronUp;
  return (
    <button type="button" className="cmp-toggle" aria-expanded={open} onClick={onClick}>
      {label}
      <Chevron size={14} />
    </button>
  );
}

export function BackLayer({
  projectId,
  store,
  queue,
}: {
  projectId: ProjectId;
  store: DraftStore;
  queue: ReturnType<typeof useQueue>;
}) {
  const t = useLabels();
  const { annotations } = store.snapshot().draft;
  const { queued, saved } = queue;
  const [panel, open] = useState<Panel>();
  const lead = annotations[0];
  const summary = queued[0] ?? saved[0];
  if (
    panel &&
    (queue.busy === "stop" || (panel.kind === "quotes" ? !lead : !queue[panel.kind].length))
  )
    open(undefined);
  if (!lead && !summary) return null;
  const multiple = annotations.length > 1;
  const list = panel?.kind !== "quotes" ? panel?.kind : undefined;
  const quotes = panel?.kind === "quotes";
  function toggle(kind: Panel["kind"]) {
    open(panel?.kind === kind ? undefined : { kind });
  }
  const counts = summary && (
    <div className="cmp-counters">
      {queued.length > 0 && (
        <Toggle
          label={`${t.touchQueue} ${queued.length}`}
          open={list === "queued"}
          onClick={() => toggle("queued")}
        />
      )}
      {saved.length > 0 && (
        <Toggle
          label={`${t.saved} ${saved.length}`}
          open={list === "saved"}
          onClick={() => toggle("saved")}
        />
      )}
    </div>
  );
  function row(item: Annotation, index: number, children?: ReactNode) {
    const id = quoteKey(item);
    const current = quotes && panel.id === id;
    const collapsed = multiple && !quotes;
    return (
      <QuoteRow
        key={id}
        projectId={projectId}
        store={store}
        item={item}
        first={index === 0}
        layout={collapsed ? "folded" : quotes ? "list" : "single"}
        active={current ? (panel.writing ? "write" : "read") : undefined}
        select={(action) => {
          if (collapsed) return toggle("quotes");
          if (current && action === "toggle") open(multiple ? { kind: "quotes" } : undefined);
          else open({ kind: "quotes", id, writing: action === "write" });
        }}
      >
        {children}
      </QuoteRow>
    );
  }
  return (
    <div className="cmp-queue">
      {lead ? (
        row(
          lead,
          0,
          <>
            {multiple && (
              <Toggle
                label={t.excerpts(annotations.length)}
                open={quotes}
                onClick={() => toggle("quotes")}
              />
            )}
            {counts}
          </>,
        )
      ) : (
        <div className="cmp-strip">
          {summary && !list && (
            <button
              type="button"
              className="cmp-line"
              onClick={() => toggle(queued.length ? "queued" : "saved")}
            >
              {queued.length > 0 && <small>{t.next}</small>}
              {rowText(summary, t.file)}
            </button>
          )}
          {counts}
        </div>
      )}
      {quotes && annotations.slice(1).map((item, i) => row(item, i + 1))}
      {list && queue.rows(list)}
    </div>
  );
}
