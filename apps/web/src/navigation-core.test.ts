import assert from "node:assert/strict";
import test from "node:test";
import { TicketId, WorkerId, type WorkspaceKey } from "@eevee/protocol";
import { projectSlug, spotRoot } from "./address.ts";
import { createOverlayStack } from "./escape-stack.ts";
import type { LayoutKind } from "./layout.ts";
import { createNavigation } from "./navigation-core.ts";
import {
  centerView,
  chatPlace,
  mobileView,
  type Place,
  START,
  screenOf,
  ticketPlace,
} from "./place.ts";
import { projectA, projectB } from "./test-projects.ts";
import { roots } from "./workspace-fixture.test-helper.ts";

const a = projectSlug(projectA);
const b = projectSlug(projectB);
const workerId = WorkerId.from(3);
const inspect = (serial: number) => ({
  selection: { id: TicketId.from(serial) },
  center: "ticket" as const,
  surface: "center" as const,
});

function createBrowser(hash = "") {
  let entries: { state: unknown; hash: string }[] = [{ state: null, hash }];
  let at = 0;
  let tasks: (() => void)[] = [];
  const windows = new Set<() => void>();
  const overlays = createOverlayStack();
  const move = (delta: number, stranded = () => {}) =>
    tasks.push(() => {
      if (!entries[at + delta]) return stranded();
      at += delta;
      for (const moved of windows) moved();
    });
  const port = {
    get state() {
      return structuredClone(entries[at]?.state);
    },
    get hash() {
      return entries[at]?.hash ?? "";
    },
    push(state: unknown, next: string) {
      entries = [...entries.slice(0, at + 1), { state: structuredClone(state), hash: next }];
      at += 1;
    },
    replace(state: unknown, next: string) {
      entries[at] = { state: structuredClone(state), hash: next };
    },
    go: move,
    later: (run: () => void) => void tasks.push(run),
    listen: (moved: () => void) => void windows.add(moved),
  };
  function settle() {
    while (tasks.length) {
      const [task, ...rest] = tasks;
      tasks = rest;
      task?.();
    }
  }
  return {
    overlays,
    open() {
      windows.clear();
      const history = createNavigation<string>(port, overlays);
      settle();
      return history;
    },
    settle,
    forgetBelow() {
      entries = entries.slice(at);
      at = 0;
    },
    travel(delta: number) {
      move(delta);
      settle();
    },
    type(next: string) {
      port.push(null, next);
      tasks.push(() => {
        for (const moved of windows) moved();
      });
      settle();
    },
    get at() {
      return at;
    },
    get trail() {
      return entries.map((entry) => entry.hash.replace(`#/${a}`, "") || "/");
    },
  };
}

function opened(hash = `#/${a}`) {
  const browser = createBrowser(hash);
  return { browser, history: browser.open() };
}

test("history opens beside a file and browser back restores the search then its origin", () => {
  const { history, browser } = opened();
  const file = { path: "notes.md" };
  history.go({ center: "document", file });
  history.go({ surface: "history" });
  assert.deepEqual(browser.trail, ["/", "/files/notes.md", "/history"]);
  assert.equal(history.current.place.center, "document");
  assert.equal(mobileView(history.current.place), "conversation");
  const search = history.current.entry;
  history.go(chatPlace(history.current.place, { kind: "message", entryId: 17 }));
  browser.travel(-1);
  assert.equal(history.current.entry, search);
  assert.equal(history.current.place.surface, "history");
  browser.travel(-1);
  assert.deepEqual(history.current.place.file, file);
  browser.travel(1);
  assert.equal(history.current.entry, search);
  const reopened = browser.open();
  assert.equal(reopened.current.place.surface, "history");
  assert.deepEqual(reopened.current.place.file, file);
});

test("a direct history link uses the Router, not a center tab", () => {
  const { history } = opened(`#/${a}/history`);
  assert.deepEqual(history.current.place, { ...START, surface: "history" });
  for (const kind of ["wide", "drawer", "compact", "mobile"] as const) {
    assert.notEqual(
      screenOf(history.current.place, kind),
      screenOf({ ...START, surface: "chat" }, kind),
    );
  }
});

test("browser back and forward restore a place together with its own view state", () => {
  const { browser, history } = opened();
  history.go(inspect(1));
  history.current.entry.views.set("fold", "open");
  const left: string[] = [];
  history.onLeave((entry) => {
    entry.frame = `left ${left.length}`;
    left.push(String(entry.views.get("fold")));
  });
  history.go({ selection: { id: TicketId.from(1), workerId } });
  assert.deepEqual(browser.trail, ["/", "/t-1", `/t-1/${workerId}`]);
  assert.equal(history.current.entry.views.has("fold"), false);
  browser.travel(-1);
  assert.deepEqual(history.current.place.selection, { id: TicketId.from(1) });
  assert.equal(history.current.entry.views.get("fold"), "open");
  assert.equal(history.current.entry.returning, true);
  assert.equal(history.current.entry.frame, "left 0");
  browser.travel(1);
  assert.equal(history.current.place.selection?.workerId, workerId);
  assert.equal(history.current.entry.frame, "left 1");
  history.back();
  history.back();
  browser.settle();
  assert.equal(browser.at, 1);
  history.back();
  browser.settle();
  assert.equal(browser.at, 0);
  assert.equal(history.back(), false);
});

test("changes in place rewrite the address without adding a step", () => {
  const { browser, history } = opened();
  history.go(inspect(1));
  history.update((place) => ({
    selection: place.selection && { ...place.selection, workerId },
  }));
  assert.deepEqual(browser.trail, ["/", `/t-1/${workerId}`]);
});

test("a step taken while the browser is still travelling lands after it", () => {
  const { browser, history } = opened();
  history.go(inspect(1));
  history.go(inspect(2));
  history.back();
  history.go(inspect(3));
  browser.settle();
  assert.deepEqual(browser.trail, ["/", "/t-1", "/t-2", "/t-3"]);
  assert.equal(browser.at, 3);
  assert.deepEqual(history.current.place.selection, { id: TicketId.from(3) });
});

test("after a reload the trail still works from the addresses alone", () => {
  const { browser, history } = opened();
  history.go(inspect(1));
  history.go(chatPlace(history.current.place, { kind: "message", entryId: 27 }));
  const reloaded = browser.open();
  assert.equal(browser.at, 2);
  assert.deepEqual(reloaded.current.place.message, { kind: "message", entryId: 27 });
  assert.equal(reloaded.current.entry.landing, true);
  reloaded.back();
  browser.settle();
  assert.equal(reloaded.current.place.center, "ticket");
  assert.deepEqual(reloaded.current.place.selection, { id: TicketId.from(1) });
  assert.equal(reloaded.current.entry.returning, undefined);
  browser.travel(1);
  assert.equal(reloaded.current.entry.returning, true);
});

test("a typed address becomes a new step and an unreadable one is reported", () => {
  const { browser, history } = opened();
  history.go(inspect(1));
  browser.type(`#/${a}/t-2`);
  assert.deepEqual(history.current.place.selection, { id: TicketId.from(2) });
  browser.travel(-1);
  assert.deepEqual(history.current.place.selection, { id: TicketId.from(1) });
  browser.type(`#/${a}/nowhere`);
  assert.equal(history.current.lost, true);
  assert.equal(history.current.project, a);
  assert.deepEqual(history.current.place, START);
  history.update({});
  assert.equal(history.current.lost, undefined);
});

test("a link within a document neither changes the place nor leaves a step behind", () => {
  const { browser, history } = opened();
  history.go(inspect(1));
  const { current } = history;
  browser.type("#section");
  assert.equal(browser.at, 1);
  assert.equal(history.current, current);
  assert.equal(browser.trail[1], "/t-1");
});

test("switching projects is a step that starts fresh and leads back to the earlier place", () => {
  const { browser, history } = opened();
  history.go(inspect(1));
  history.go(START, b);
  assert.equal(history.current.place.selection, undefined);
  assert.equal(history.current.entry.landing, true);
  assert.equal(browser.trail.at(-1), `#/${b}`);
  browser.travel(-1);
  assert.equal(history.current.project, a);
  assert.deepEqual(history.current.place.selection, { id: TicketId.from(1) });
});

test("closing returns to the matching step below instead of stacking another one", () => {
  const { browser, history } = opened();
  const same = (x: Place, y: Place) => screenOf(x, "compact") === screenOf(y, "compact");
  history.go({ surface: "chat" });
  history.go({ surface: "chat", message: { kind: "message", entryId: 1 } });
  const inside = (place: Place) => place.surface === "chat";
  history.leave({ surface: "center", message: undefined }, { same, inside });
  browser.settle();
  assert.equal(browser.at, 0);
  browser.travel(1);
  history.go(inspect(1));
  history.go({ surface: "chat" });
  history.leave({ surface: "center" }, { same });
  browser.settle();
  assert.equal(browser.at, 2);
});

test("leaving a Worker returns to the Ticket overview with its view state, and otherwise replaces it", () => {
  const { browser, history } = opened(`#/${a}/t-1`);
  const overview = ticketPlace({ id: TicketId.from(1) });
  const worker = ticketPlace({ id: TicketId.from(1), workerId });
  history.current.entry.views.set("overview-scroll", 240);
  history.go(worker);
  assert.equal(browser.at, 1);
  history.leave(overview);
  browser.settle();
  assert.equal(browser.at, 0);
  assert.deepEqual(history.current.place.selection, { id: TicketId.from(1) });
  assert.equal(history.current.entry.returning, true);
  assert.equal(history.current.entry.views.get("overview-scroll"), 240);
  history.go(inspect(2));
  history.go(worker);
  history.leave(overview);
  browser.settle();
  assert.equal(browser.at, 2);
  assert.equal(browser.trail[browser.at], "/t-1");
  assert.deepEqual(history.current.place.selection, { id: TicketId.from(1) });
});

test("a place that no longer exists collapses into the step below it", () => {
  const { browser, history } = opened(`#/${a}`);
  history.go(inspect(1));
  history.go(inspect(2));
  browser.travel(-1);
  history.leave({ ...START, selection: undefined });
  browser.settle();
  assert.equal(browser.at, 0);
  browser.type(`#/${b}/t-1`);
  history.leave(START, { project: a });
  browser.settle();
  assert.equal(history.current.project, a);
  assert.equal(history.current.place.selection, undefined);
  assert.equal(browser.trail[browser.at], "/");
});

test("on the first step, back closes overlays one by one and then leaves the app", () => {
  const { browser, history } = opened();
  const closed: string[] = [];
  const open = (name: string) => {
    const remove = browser.overlays.push(() => {
      closed.push(name);
      remove();
    });
    browser.settle();
    return remove;
  };
  open("settings");
  open("confirm");
  assert.equal(browser.at, 2);
  browser.travel(-1);
  assert.deepEqual(closed, ["confirm"]);
  browser.travel(-1);
  assert.deepEqual(closed, ["confirm", "settings"]);
  assert.equal(browser.at, 0);
  assert.deepEqual(history.current.place, START);
  const remove = open("palette");
  remove();
  browser.settle();
  assert.equal(browser.at, 0);
});

test("choosing from an overlay leaves no empty step behind", () => {
  const { browser, history } = opened();
  const palette = browser.overlays.push(() => {});
  const nested = browser.overlays.push(() => {});
  browser.settle();
  history.go(inspect(1));
  nested();
  palette();
  browser.settle();
  assert.deepEqual(browser.trail.slice(0, browser.at + 1), ["/", "/t-1"]);
  browser.travel(-1);
  assert.equal(browser.at, 0);
  assert.deepEqual(history.current.place, START);
});

test("further along, back closes the overlay and stays, keeping the way forward", () => {
  const { browser, history } = opened();
  history.go(inspect(1));
  history.go(inspect(2));
  browser.travel(-1);
  const current = history.current;
  let closed = 0;
  const remove = browser.overlays.push(() => {
    closed += 1;
    if (closed === 2) remove();
  });
  browser.travel(-1);
  assert.equal(closed, 1);
  assert.equal(browser.at, 1);
  assert.equal(history.current, current);
  browser.travel(-1);
  assert.equal(closed, 2);
  assert.equal(browser.at, 1);
  browser.travel(1);
  assert.deepEqual(history.current.place.selection, { id: TicketId.from(2) });
});

test("when the browser has dropped the oldest steps, back reports the end and keeps working", () => {
  const { browser, history } = opened();
  history.go(inspect(1));
  browser.forgetBelow();
  assert.equal(history.back(), true);
  browser.settle();
  assert.equal(history.back(), false);
  history.go(inspect(2));
  assert.deepEqual(browser.trail, ["/t-1", "/t-2"]);
  history.back();
  browser.settle();
  assert.deepEqual(history.current.place.selection, { id: TicketId.from(1) });
});

test("reloading behind an overlay drops the guard it left", () => {
  const { browser } = opened();
  const remove = browser.overlays.push(() => {});
  browser.settle();
  assert.equal(browser.at, 1);
  remove();
  const reloaded = browser.open();
  assert.equal(browser.at, 0);
  assert.deepEqual(reloaded.current.place, START);
});

test("a slower navigation is abandoned once a newer one happens, but in-place changes keep it", () => {
  const { browser, history } = opened();
  const first = history.pending();
  const second = history.pending();
  assert.equal(first(), false);
  history.update({ surface: "chat" });
  assert.equal(second(), true);
  history.go({
    selection: {
      id: TicketId.from(1),
      workerId: WorkerId.from(42),
    },
  });
  assert.equal(second(), false);
  const third = history.pending();
  browser.travel(-1);
  assert.equal(third(), false);
});

test("a step is worth taking only when the screen of that layout changes", () => {
  const same = (x: Place, y: Place) =>
    (["wide", "drawer", "compact", "mobile"] satisfies LayoutKind[]).filter(
      (layout) => screenOf(x, layout) === screenOf(y, layout),
    );
  const beside = { ...START, ...inspect(1) };
  assert.deepEqual(same(beside, { ...beside, surface: "chat" }), ["wide", "drawer"]);
  assert.deepEqual(same(START, { ...START, surface: "sidebar" }), ["wide"]);
  assert.deepEqual(same(START, beside), []);
  assert.deepEqual(same(beside, { ...START, ...inspect(2) }), []);
  const worker = ticketPlace({ ...inspect(1).selection, workerId });
  assert.deepEqual(same(beside, worker), []);
  assert.deepEqual(
    same(worker, ticketPlace({ ...worker.selection, id: TicketId.from(1), entryId: 7 })),
    ["wide", "drawer", "compact", "mobile"],
  );
  const file: Place = { ...START, center: "document", file: { path: "a.md" } };
  assert.deepEqual(same(file, { ...file, file: { path: "a.md", start: 3 } }), [
    "wide",
    "drawer",
    "compact",
    "mobile",
  ]);
  assert.deepEqual(same(file, { ...file, file: { path: "b.md" } }), []);
  assert.equal(screenOf({ ...file, file: undefined }, "wide"), screenOf(START, "wide"));
});

test("jumping to chat keeps the source tab, its location and the ticket being reviewed", () => {
  const { history, browser } = opened();
  const file = { path: "a.md", start: 7 };
  const fileFocus = { ...file, workspace: "ws-app" as const, excerpt: "DHCP" };
  history.go({ center: "document", file, fileFocus });
  history.go(chatPlace(history.current.place, { kind: "message", entryId: 27 }));
  assert.equal(browser.trail.at(-1), "/m-27");
  assert.equal(history.current.place.center, "document");
  assert.deepEqual(history.current.place.file, file);
  assert.deepEqual(history.current.place.fileFocus, fileFocus);
  history.go(inspect(1));
  history.go(chatPlace(history.current.place));
  assert.equal(history.current.place.center, "ticket");
  assert.deepEqual(history.current.place.selection, inspect(1).selection);
  browser.travel(-1);
  assert.equal(history.current.place.surface, "center");
  assert.equal(browser.trail[browser.at], "/t-1");
});

test("the mobile bar highlights the view on screen", () => {
  assert.equal(mobileView({ ...START, surface: "sidebar" }), "projects");
  assert.equal(mobileView(START), "board");
  assert.equal(mobileView({ ...START, center: "document" }), "document");
  assert.equal(mobileView({ ...START, surface: "chat" }), "conversation");
  assert.equal(mobileView(inspect(1)), "board");
  assert.equal(mobileView({ ...inspect(1), surface: "chat" }), "conversation");
});

test("the Board owns the center on entry and after the last document closes", () => {
  assert.equal(centerView(START, true), "board");
  assert.equal(centerView(inspect(1), false), "ticket");
  assert.equal(centerView({ center: "board" }, true), "board");
  assert.equal(centerView({ center: "document" }, true), "document");
  assert.equal(centerView({ center: "document" }, false), "board");
});

test("a history entry remembers the folder it was opened in, even after a reload", () => {
  const { browser, history } = opened();
  const file = (key: WorkspaceKey) => ({ path: "z.md", key });
  const workspaces = roots("/work/more", "/work/lone");
  const [first, second] = workspaces;
  assert.ok(first && second);
  const more = first.key;
  const lone = second.key;
  history.go({ center: "document", file: file(lone), folder: file(lone) });
  history.go({ center: "document", file: { path: "s.md", key: lone } });
  assert.deepEqual(browser.trail, ["/", `/files/z.md?key=${lone}`, `/files/s.md?key=${lone}`]);
  const rootOfVisit = (visited: typeof history, list = workspaces) => {
    const { file, folder } = visited.current.place;
    return [file, folder].map((spot) => spot && spotRoot(list, spot)?.path);
  };
  browser.travel(-1);
  assert.deepEqual(rootOfVisit(history), ["/work/lone", "/work/lone"]);
  browser.travel(1);
  const reloaded = browser.open();
  browser.travel(-1);
  assert.deepEqual(rootOfVisit(reloaded), ["/work/lone", "/work/lone"]);
  const moved = { ...second, binding: 2, path: "/new" };
  assert.deepEqual(rootOfVisit(reloaded, [moved, first]), ["/new", "/new"]);
  assert.deepEqual(rootOfVisit(reloaded, roots("/work/lone")), [undefined, undefined]);
  browser.type(`#/${a}/files/other.md`);
  assert.equal(rootOfVisit(reloaded)[0], undefined);
  assert.notEqual(
    screenOf({ ...START, center: "document", file: file(more) }, "wide"),
    screenOf({ ...START, center: "document", file: file(lone) }, "wide"),
  );
});
