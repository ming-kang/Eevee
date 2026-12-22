import type { BoardSelection } from "./board.ts";
import type { FileFocus } from "./document-quote.ts";

type Surface = "sidebar" | "center" | "inspector";
export type InspectorTab = "document" | "board";

export type Place = {
  readonly selection?: BoardSelection;
  readonly expanded: boolean;
  readonly surface: Surface;
  readonly tab: InspectorTab;
  readonly fileFocus?: FileFocus;
};

export type MobileView = "conversation" | InspectorTab | "projects";

export function showsDocuments({ expanded, selection, tab }: Place) {
  return expanded && !selection && tab === "document";
}

export function mobileView({ surface, expanded, selection, tab }: Place): MobileView {
  if (surface === "sidebar") return "projects";
  if (surface === "inspector") return tab;
  return expanded && selection ? "board" : "conversation";
}

export type ReadingEntry<Frame> = {
  readonly views: Map<string, unknown>;
  frame?: Frame;
  focus?: Element;
  returning?: boolean;
};

export type Visit<Frame> = { readonly entry: ReadingEntry<Frame>; readonly place: Place };

export type PlacePatch = Partial<Place> | ((place: Place) => Partial<Place>);

export function createReadingHistory<Frame>(initial: Place) {
  let current: Visit<Frame> = { entry: { views: new Map() }, place: initial };
  let trail: Visit<Frame>[] = [];
  let epoch = 0;
  return {
    get current() {
      return current;
    },
    get canGoBack() {
      return trail.length > 0;
    },
    update(patch: PlacePatch) {
      const changes = typeof patch === "function" ? patch(current.place) : patch;
      current = { entry: current.entry, place: { ...current.place, ...changes } };
      return current;
    },
    go(
      place: Partial<Place>,
      mode: "push" | "reset",
      leave: (entry: ReadingEntry<Frame>) => void = () => {},
    ) {
      if (mode === "push") {
        leave(current.entry);
        trail.push(current);
      } else trail = [];
      epoch += 1;
      current = { entry: { views: new Map() }, place: { ...current.place, ...place } };
      return current;
    },
    back() {
      const previous = trail.pop();
      if (!previous) return undefined;
      epoch += 1;
      previous.entry.returning = true;
      current = previous;
      return current;
    },
    pending() {
      epoch += 1;
      const started = epoch;
      return () => started === epoch;
    },
  };
}
