import type { ProjectId } from "@eevee/protocol";
import { Copy, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { useAgent } from "../../store/agent-store.ts";
import { Button, ErrorBanner, errorToast, IconButton, pushToast, Spinner } from "../../ui/index.ts";
import { type Direction, matches } from "./history.ts";
import { useLabels } from "./labels.ts";
import type { TreeWindow } from "./use-tree.ts";

export function MarkedText({ text, terms }: { text: string; terms: readonly string[] }) {
  if (!terms.length) return text;
  let from = 0;
  const result = [];
  for (const { start, end } of matches(text, terms)) {
    result.push(text.slice(from, start), <mark key={start}>{text.slice(start, end)}</mark>);
    from = end;
  }
  return (
    <>
      {result}
      {text.slice(from)}
    </>
  );
}

export function CopyText({ text }: { text: string }) {
  const t = useLabels();
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      pushToast({ title: t.copied, tone: "success" });
    } catch (error) {
      errorToast(t.copyFailed, error);
    }
  }
  return (
    <IconButton size="sm" aria-label={t.copy} onClick={() => void copy()}>
      <Copy size={14} />
    </IconButton>
  );
}

export function Notice({ window }: { window: TreeWindow }) {
  if (window.failure && !window.failure.request.direction)
    return <ErrorBanner error={window.failure.error} onRetry={window.retry} />;
  return (
    window.request &&
    !window.request.direction && (
      <div className="hs-pending">
        <Spinner />
      </div>
    )
  );
}

export function PageButton({
  window,
  direction,
  label,
}: {
  window: TreeWindow;
  direction: Direction;
  label: string;
}) {
  const { page, failure, request, retry, loadMore } = window;
  if (!page?.[direction] || !page.rows.length) return null;
  if (failure?.request.direction === direction)
    return <ErrorBanner error={failure.error} onRetry={retry} />;
  return (
    <div className="hs-pager">
      <Button
        disabled={!!request}
        loading={request?.direction === direction}
        onClick={() => loadMore(direction)}
      >
        <span>{label}</span>
      </Button>
    </div>
  );
}

export function Updates({
  projectId,
  active,
  refresh,
}: {
  projectId: ProjectId;
  active: boolean;
  refresh: () => void;
}) {
  const t = useLabels();
  const { view } = useAgent(projectId, { kind: "router" }, { active });
  const latest = view?.entries.at(-1)?.id;
  const [seen, setSeen] = useState(latest);
  useEffect(() => {
    if (!seen && latest) setSeen(latest);
  }, [seen, latest]);
  if (!seen || !latest || latest <= seen) return null;
  return (
    <IconButton className="hs-update" size="sm" aria-label={t.refresh} onClick={refresh}>
      <RefreshCw size={15} />
    </IconButton>
  );
}
