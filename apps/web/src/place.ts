import type { EeveeFileRef, EeveeWorkerRef, RouterFileSource, WorkspaceKey } from "@eevee/protocol";
import type { BoardSelection } from "./board.ts";
import type { FileFocus } from "./document-quote.ts";
import type { RouterFocus } from "./eevee-links.ts";
import type { LayoutKind } from "./layout.ts";

type Surface = "sidebar" | "center" | "chat";
export type ReaderView = "history" | "tasks";
export type CenterView = "board" | "ticket" | "document" | ReaderView;
export const isReader = (value: unknown): value is ReaderView =>
  value === "history" || value === "tasks";
export const readerTitle = (view: ReaderView) =>
  view === "history" ? "Conversation history" : "Background tasks";
export type WorkerSpot = {
  readonly workerId: EeveeWorkerRef["workerId"];
  readonly entryId?: number;
};
export type FileSpot = Omit<EeveeFileRef, "kind" | "workspace"> &
  (
    | { readonly key: WorkspaceKey; readonly workspace?: never; readonly routerSource?: never }
    | {
        readonly key?: never;
        readonly workspace?: string;
        readonly routerSource?: RouterFileSource;
      }
  );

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

export const readerPlace = (center: ReaderView): Place => ({
  center,
  surface: "center",
  selection: undefined,
  worker: undefined,
});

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

export function mobileView({ surface, center }: Place): MobileView | ReaderView {
  if (surface === "sidebar") return "projects";
  if (surface === "chat") return "conversation";
  return center === "ticket" ? "board" : center;
}

export function centerView({ center }: Pick<Place, "center">, hasDocument: boolean): CenterView {
  return center === "document" && !hasDocument ? "board" : center;
}

export function screenOf(place: Place, layout: LayoutKind): string {
  const { file, selection, surface } = place;
  if (layout === "mobile" && surface !== "center") return surface;
  const view = centerView(place, Boolean(file) || layout === "mobile");
  const subject =
    view === "document"
      ? [file?.key ?? file?.workspace, file?.path, file?.routerSource]
      : [selection?.id, selection?.workerId];
  const overlay =
    (surface === "sidebar" && layout !== "wide") || (surface === "chat" && layout === "compact");
  return JSON.stringify([view, subject, overlay ? surface : null]);
}
