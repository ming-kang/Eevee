import type { EeveeWorkerRef } from "@eevee/protocol";
import type { BoardSelection } from "./board.ts";
import type { FileFocus } from "./document-quote.ts";
import type { RouterFocus } from "./eevee-links.ts";

type Surface = "sidebar" | "center" | "inspector";
export type InspectorTab = "document" | "board";
export type WorkerSpot = Pick<EeveeWorkerRef, "workerId" | "view">;

export type FileSpot = {
  readonly path: string;
  readonly workspace?: string;
  readonly start?: number;
  readonly end?: number;
  readonly heading?: string;
  readonly diff?: true;
};

export type Place = {
  readonly selection?: BoardSelection;
  readonly expanded: boolean;
  readonly surface: Surface;
  readonly tab: InspectorTab;
  readonly message?: RouterFocus;
  readonly file?: FileSpot;
  readonly folder?: FileSpot;
  readonly worker?: WorkerSpot;
  readonly fileFocus?: FileFocus;
};

export const START: Place = { expanded: false, surface: "center", tab: "board" };
export const UNPOINTED = {
  fileFocus: undefined,
  message: undefined,
  folder: undefined,
} satisfies Partial<Place>;

export type MobileView = "conversation" | InspectorTab | "projects";
export type LayoutKind = "wide" | "drawer" | "mobile";

export function showsDocuments({ expanded, selection, tab }: Place) {
  return expanded && !selection && tab === "document";
}

export function mobileView({ surface, expanded, selection, tab }: Place): MobileView {
  if (surface === "sidebar") return "projects";
  if (surface === "inspector") return tab;
  return expanded && selection ? "board" : "conversation";
}

export function screenOf(place: Place, layout: LayoutKind): string {
  const { selection, tab, file } = place;
  const pane =
    tab === "document" && !selection ? ["document", file?.workspace, file?.path] : [selection];
  const center = place.expanded && (selection || tab === "document") ? pane : "router";
  if (layout === "wide") return JSON.stringify([center, pane]);
  if (layout === "drawer")
    return JSON.stringify([
      center,
      center === "router" && place.surface === "inspector" ? pane : null,
    ]);
  const view = mobileView(place);
  return JSON.stringify([view, view === "board" || view === "document" ? pane : null]);
}
