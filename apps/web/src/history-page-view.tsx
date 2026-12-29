import type { ProjectId, TreePage, TreeQuery } from "@eevee/protocol";
import { type RefObject, useEffect, useRef, useState } from "react";
import { api } from "./api.ts";
import { type Problem, toActionProblem } from "./error-messages.ts";
import { pageQuery } from "./history-tree-core.ts";
import { useI18n } from "./i18n.tsx";
import { ErrorLine } from "./ui.tsx";

export function restoreHistoryTop(panel: HTMLElement, top: number, pending: RefObject<boolean>) {
  const measure = panel.querySelector(".history-measure");
  const loading = '.history-tool-detail[aria-busy="true"], .history-entry .loading';
  if (!measure?.querySelector(loading)) {
    panel.scrollTop = top;
    return;
  }
  pending.current = true;
  const controller = new AbortController();
  const observer = new MutationObserver(() => {
    if (measure.querySelector(loading)) return;
    panel.scrollTop = top;
    stop();
  });
  function stop() {
    pending.current = false;
    observer.disconnect();
    controller.abort();
  }
  observer.observe(measure, { childList: true, subtree: true });
  for (const event of ["wheel", "pointerdown", "keydown", "touchstart"])
    panel.addEventListener(event, stop, { passive: true, signal: controller.signal });
  return stop;
}

export function EarlierMessages({
  projectId,
  page,
  query,
  append,
}: {
  projectId: ProjectId;
  page: TreePage;
  query: TreeQuery;
  append: (earlier: TreePage) => void;
}) {
  const { t } = useI18n();
  const pending = useRef<AbortController | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Problem>();
  useEffect(() => () => pending.current?.abort(), []);
  async function load() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const earlier = await api.getRouterTree(
        projectId,
        pageQuery(query, page, "older"),
        controller.signal,
      );
      if (!controller.signal.aborted) append(earlier);
    } catch (cause) {
      if (!controller.signal.aborted) setError(toActionProblem(cause));
    } finally {
      pending.current = undefined;
      setBusy(false);
    }
  }
  return (
    <div className="history-pager">
      <ErrorLine message={error} />
      <button type="button" onClick={load} disabled={busy}>
        {t(busy ? "Loading…" : "Load earlier messages")}
      </button>
    </div>
  );
}
