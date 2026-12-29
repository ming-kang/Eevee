import type { TreeRow } from "@eevee/protocol";
import { useRef } from "react";
import { entryNumber } from "../../lib/annotation-route.ts";
import { getRoute, navigate, useProjectRoute } from "../../router-store.ts";
import type { SurfaceProps } from "../contracts.ts";
import { HistoryContext } from "./Context.tsx";
import { filtersFor } from "./history.ts";
import { Results } from "./Results.tsx";
import "./history.css";

export function HistorySurface({ active }: SurfaceProps) {
  const route = useProjectRoute();
  const entry = route.panel === "chat" ? undefined : entryNumber(route.entry);
  const filters = filtersFor(route);
  const clicked = useRef<TreeRow | undefined>(undefined);
  const list = useRef<HTMLDivElement>(null);
  function open(row: TreeRow) {
    clicked.current = row;
    navigate({ ...route, panel: undefined, mode: filters.mode, entry: String(row.entryId) });
  }
  function back(search = false) {
    navigate({ ...route, entry: undefined }, { replace: true });
    if (!search) return;
    const target = getRoute();
    requestAnimationFrame(() => {
      if (getRoute() !== target) return;
      const field = list.current?.querySelector<HTMLInputElement>("[data-history-search]");
      field?.focus({ preventScroll: true });
      field?.select();
    });
  }
  return (
    <div className="hs-surface">
      <div className="hs-list" hidden={!!entry} ref={list}>
        <Results active={active && !entry} filters={filters} open={open} />
      </div>
      {entry && (
        <HistoryContext
          key={`${entry}:${route.mode}`}
          active={active}
          entryId={entry}
          hint={clicked.current?.entryId === entry ? clicked.current : undefined}
          back={back}
        />
      )}
    </div>
  );
}
