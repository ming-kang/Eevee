import type { EeveeFileRef, EeveeWorkerRef } from "@eevee/protocol";
import type { BoardSelection } from "./board.ts";
import type { FileFocus } from "./document-quote.ts";
import type { RouterFocus } from "./eevee-links.ts";
import type { LayoutKind } from "./layout.ts";

type Surface = "sidebar" | "center" | "chat";
export type CenterView = "board" | "document" | "ticket";
export type WorkerSpot = Pick<EeveeWorkerRef, "workerId" | "view">;
export type FileSpot = Omit<EeveeFileRef, "kind">;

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

export const START: Place = { center: "board", surface: "center" };
export const UNPOINTED = {
  fileFocus: undefined,
  message: undefined,
  folder: undefined,
} satisfies Partial<Place>;

export const chatPlace = ({ fileFocus }: Place, message?: RouterFocus): Partial<Place> => ({
  surface: "chat",
  fileFocus,
  message,
});

export const ticketPlace = (selection: BoardSelection): Place => ({
  center: "ticket",
  surface: "center",
  selection,
});

export const BOARD: Partial<Place> = { ...START, selection: undefined };

export const documentPlace = (file?: FileSpot): Place => ({
  center: "document",
  surface: "center",
  file,
  selection: undefined,
});

export const withoutFile = (layout: LayoutKind): Partial<Place> => ({
  file: undefined,
  ...(layout !== "mobile" && { center: "board" }),
});

export type EnterPlace = (patch: Partial<Place>) => void;
export type LeavePlace = (patch: Partial<Place>, inside?: (place: Place) => boolean) => void;

export type MobileView = "conversation" | "board" | "document" | "projects";

export function mobileView({ surface, center }: Place): MobileView {
  if (surface === "sidebar") return "projects";
  if (surface === "chat") return "conversation";
  return center === "document" ? "document" : "board";
}

export function centerView(
  { center, selection }: Pick<Place, "center" | "selection">,
  hasDocument: boolean,
): CenterView {
  if (center === "ticket" && selection) return "ticket";
  return center === "document" && hasDocument ? "document" : "board";
}

export function screenOf(place: Place, layout: LayoutKind): string {
  const { selection, file, surface } = place;
  if (layout === "mobile" && surface !== "center") return surface;
  const view = centerView(place, Boolean(file) || layout === "mobile");
  const subject = {
    ticket: [selection],
    document: [file?.workspace, file?.path],
    board: [],
  }[view];
  const overlay =
    (surface === "sidebar" && layout !== "wide") || (surface === "chat" && layout === "compact");
  return JSON.stringify([view, subject, overlay ? surface : null]);
}
