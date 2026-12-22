import type { EeveeWorkerRef } from "@eevee/protocol";
import type { BoardSelection } from "./board.ts";
import type { FileFocus } from "./document-quote.ts";
import type { RouterFocus } from "./eevee-links.ts";
import type { LayoutKind } from "./layout.ts";

type Surface = "sidebar" | "center" | "inspector";
export type CenterView = "router" | "document" | "ticket";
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
  readonly center: CenterView;
  readonly surface: Surface;
  readonly message?: RouterFocus;
  readonly file?: FileSpot;
  readonly folder?: FileSpot;
  readonly worker?: WorkerSpot;
  readonly fileFocus?: FileFocus;
};

export const START: Place = { center: "router", surface: "center" };
export const UNPOINTED = {
  fileFocus: undefined,
  message: undefined,
  folder: undefined,
} satisfies Partial<Place>;

export const routerPlace = ({ center }: Place): Partial<Place> => ({
  center: "router",
  surface: "center",
  ...(center === "ticket" && { selection: undefined }),
});

export type MobileView = "conversation" | "board" | "document" | "projects";

export const dockedTicket = ({ center, selection }: Place) =>
  center === "ticket" ? undefined : selection;

export function mobileView({ surface, center }: Place): MobileView {
  if (surface === "sidebar") return "projects";
  if (surface === "inspector" || center === "ticket") return "board";
  return center === "document" ? "document" : "conversation";
}

export function screenOf(place: Place, layout: LayoutKind): string {
  const { center, selection, file } = place;
  const document = ["document", file?.workspace, file?.path];
  const docked = dockedTicket(place) ?? null;
  if (layout === "mobile") {
    const view = mobileView(place);
    return JSON.stringify([
      view,
      view === "board" ? selection : view === "document" ? document : null,
    ]);
  }
  const shown =
    center === "ticket" && selection
      ? ["ticket", selection]
      : center === "document" && file
        ? document
        : "router";
  if (layout === "wide") return JSON.stringify([shown, docked]);
  if (layout === "compact" && place.surface === "sidebar") return JSON.stringify([shown, "files"]);
  return JSON.stringify([shown, place.surface === "inspector" ? (docked ?? "board") : null]);
}
