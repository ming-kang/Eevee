import { formatAddress, isAddress, parseAddress } from "./address.ts";
import type { OverlayStack } from "./escape-stack.ts";
import { isReader, type Place, START, UNPOINTED } from "./place.ts";

export type ReadingEntry<Frame> = {
  readonly views: Map<string, unknown>;
  frame?: Frame;
  focus?: Element;
  returning?: boolean;
  landing?: boolean;
};

type Visit<Frame> = {
  readonly entry: ReadingEntry<Frame>;
  readonly project?: string;
  readonly place: Place;
  readonly lost?: true;
};

type PlacePatch = Partial<Place> | ((place: Place) => Partial<Place>);

type HistoryPort = {
  readonly state: unknown;
  readonly hash: string;
  push(state: unknown, hash: string): void;
  replace(state: unknown, hash: string): void;
  go(delta: number, stranded: () => void): void;
  later(run: () => void): void;
  listen(moved: () => void): void;
};

type Mark = {
  readonly index: number;
  readonly depth: number;
  readonly project?: string;
  readonly place: Place;
  readonly lost?: true;
};

function readMark(state: unknown, hash: string): Mark | undefined {
  if (!state || typeof state !== "object") return;
  const { index, depth, project, place } = state as Partial<Mark>;
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(depth)) return;
  const position = { index: Number(index), depth: Number(depth) };
  try {
    if (
      place &&
      (isReader(place.center) || ["board", "ticket", "document"].includes(place.center)) &&
      ["sidebar", "center", "chat"].includes(place.surface) &&
      formatAddress(project, place) === hash
    )
      return { ...position, project, place };
  } catch {}
  return { ...position, ...parseAddress(hash) };
}

type LeaveOptions = {
  readonly same?: (a: Place, b: Place) => boolean;
  readonly inside?: (place: Place) => boolean;
  readonly project?: string;
};

export function createNavigation<Frame>(port: HistoryPort, overlays: OverlayStack) {
  const listeners = new Set<() => void>();
  const visits: Visit<Frame>[] = [];
  const opened: Mark = readMark(port.state, port.hash) ?? {
    index: 0,
    depth: 0,
    ...parseAddress(port.hash),
  };
  let browserAt = { index: opened.index, depth: opened.depth };
  let { index } = opened;
  let current = arrival(opened);
  let unsent = Number.POSITIVE_INFINITY;
  let wanted: number | undefined;
  let moving: "settle" | "visit" | undefined;
  let written = "";
  let oldestIndex = 0;
  let epoch = 0;
  let leaving: (entry: ReadingEntry<Frame>) => void = () => {};

  function arrival({ project, place, lost }: Mark): Visit<Frame> {
    return { entry: { views: new Map(), landing: true }, project, place, ...(lost && { lost }) };
  }

  function show(visit: Visit<Frame>) {
    current = visit;
    visits[index] = visit;
    for (const listener of listeners) listener();
  }

  function put(step: "push" | "replace", target: number, depth: number) {
    const visit = visits[target];
    if (!visit) return;
    const { fileFocus: _, ...place } = visit.place;
    const mark = { index: target, depth, project: visit.project, place };
    const hash = formatAddress(visit.project, place);
    const next = JSON.stringify([mark, hash]);
    if (step === "push" || next !== written) port[step](mark, hash);
    written = next;
    browserAt = { index: target, depth };
  }

  function travel(target: number, depth: number, kind: "settle" | "visit") {
    moving = kind;
    port.go(target + depth - browserAt.index - browserAt.depth, () => {
      if (!moving) return;
      moving = undefined;
      written = "";
      oldestIndex = index;
      browserAt = { index, depth: 0 };
      unsent = Number.POSITIVE_INFINITY;
      syncBrowser();
    });
  }

  function syncBrowser() {
    if (moving) return;
    if (unsent <= index) {
      const base = unsent - 1;
      if (browserAt.index !== base) return travel(base, 0, "settle");
      if (browserAt.depth > 1) return travel(base, 1, "settle");
      for (; unsent <= index; unsent += 1) put(browserAt.depth ? "replace" : "push", unsent, 0);
      unsent = Number.POSITIVE_INFINITY;
    }
    if (wanted !== undefined) {
      const target = wanted;
      wanted = undefined;
      return travel(target, 0, "visit");
    }
    if (browserAt.index !== index) return travel(index, 0, "settle");
    const depth = index > oldestIndex ? 0 : overlays.count;
    if (browserAt.depth > depth) return travel(index, depth, "settle");
    put("replace", index, browserAt.depth);
    while (browserAt.depth < depth) put("push", index, browserAt.depth + 1);
  }

  function arrive(mark: Mark) {
    leaving(current.entry);
    index = mark.index;
    epoch += 1;
    const known = visits[index];
    if (known) known.entry.returning = true;
    show(known ?? arrival(mark));
    syncBrowser();
  }

  function moved() {
    const was = moving;
    moving = undefined;
    written = "";
    const mark = readMark(port.state, port.hash);
    if (!mark) {
      if (port.hash && !isAddress(port.hash)) {
        browserAt = { index: browserAt.index, depth: browserAt.depth + 1 };
        return syncBrowser();
      }
      const typed = parseAddress(port.hash);
      const { index: from } = browserAt;
      if (formatAddress(current.project, current.place) === port.hash) return syncBrowser();
      visits.length = from + 1;
      browserAt = { index: from + 1, depth: 0 };
      return arrive({ ...browserAt, ...typed });
    }
    browserAt = { index: mark.index, depth: mark.depth };
    oldestIndex = Math.min(oldestIndex, mark.index);
    if (was === "settle") return syncBrowser();
    if (was === "visit") return arrive(mark);
    if (mark.index === index) {
      if (overlays.count > mark.depth) overlays.closeTop();
      port.later(syncBrowser);
    } else if (overlays.count) {
      overlays.closeTop();
      port.later(syncBrowser);
    } else arrive(mark);
  }

  visits[index] = current;
  port.listen(moved);
  overlays.subscribe(() => port.later(syncBrowser));
  syncBrowser();

  function update(patch: PlacePatch) {
    const { entry, project, place } = current;
    const changes = typeof patch === "function" ? patch(place) : patch;
    show({ entry, project, place: { ...place, ...changes } });
    syncBrowser();
  }

  const across = (project: string | undefined, patch: Partial<Place>): Visit<Frame> => ({
    entry: { views: new Map(), landing: true },
    project,
    place: { ...START, ...patch },
  });

  return {
    get current() {
      return current;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onLeave(capture: (entry: ReadingEntry<Frame>) => void) {
      leaving = capture;
      return () => {
        if (leaving === capture) leaving = () => {};
      };
    },
    update,
    go(patch: Partial<Place>, project = current.project) {
      leaving(current.entry);
      epoch += 1;
      wanted = undefined;
      if (moving) moving = "settle";
      const visit: Visit<Frame> =
        project === current.project
          ? {
              entry: { views: new Map() },
              project,
              place: { ...current.place, ...UNPOINTED, ...patch },
            }
          : across(project, patch);
      index += 1;
      visits.length = index;
      unsent = Math.min(unsent, index);
      show(visit);
      syncBrowser();
    },
    back() {
      if (index <= oldestIndex) return false;
      if (moving !== "visit" && wanted === undefined) {
        wanted = index - 1;
        syncBrowser();
      }
      return true;
    },
    leave(patch: Partial<Place>, options: LeaveOptions = {}) {
      if (moving === "visit" || wanted !== undefined) return;
      const { inside, project = current.project } = options;
      const same =
        options.same ?? ((a, b) => formatAddress(project, a) === formatAddress(project, b));
      const stays = project === current.project;
      const place = { ...(stays ? current.place : START), ...patch };
      let target = index - 1;
      while (inside && visits[target]?.project === project) {
        const place = visits[target]?.place;
        if (!place || !inside(place)) break;
        target -= 1;
      }
      const prior = visits[target];
      if (prior && prior.project === project && same(prior.place, place)) wanted = target;
      else show(stays ? { ...current, place } : across(project, patch));
      syncBrowser();
    },
    reset() {
      show(across(undefined, START));
      syncBrowser();
    },
    pending() {
      epoch += 1;
      const started = epoch;
      return () => started === epoch;
    },
  };
}
