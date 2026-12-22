import assert from "node:assert/strict";
import test from "node:test";
import { TicketId, WorkerId } from "@eevee/protocol";
import { createReadingHistory, mobileView, type Place, showsDocuments } from "./navigation-core.ts";

const board: Place = { expanded: false, surface: "inspector", tab: "board" };
const timeline = (ticket: TicketId) => ({
  id: ticket,
  section: "timeline" as const,
});

test("going back restores the earlier place together with its own view state", () => {
  const h = createReadingHistory<string>({ ...board, selection: timeline(TicketId.from(1)) });
  h.current.entry.views.set("acceptances:t-1", [6]);
  const left: string[] = [];
  h.go({ selection: { id: TicketId.from(1), delivery: { revision: 1 } } }, "push", (entry) => {
    entry.frame = "page two";
    left.push(String(entry.views.get("acceptances:t-1")));
  });
  assert.deepEqual(left, ["6"]);
  assert.equal(h.current.entry.views.has("acceptances:t-1"), false);
  const restored = h.back();
  assert.deepEqual(restored?.place.selection, timeline(TicketId.from(1)));
  assert.deepEqual(restored?.entry.views.get("acceptances:t-1"), [6]);
  assert.equal(restored?.entry.frame, "page two");
  assert.equal(restored?.entry.returning, true);
  assert.equal(h.canGoBack, false);
  assert.equal(h.back(), undefined);
});

test("a slower navigation is abandoned once a newer one happens, but in-place changes keep it", () => {
  const h = createReadingHistory<undefined>(board);
  const fileLookup = h.pending();
  h.update({ surface: "center" });
  assert.equal(fileLookup(), true);
  const entry = h.current.entry;
  h.update((place) => ({ expanded: !place.expanded }));
  assert.equal(h.current.entry, entry);
  h.go(
    {
      selection: {
        id: TicketId.from(1),
        resultFocus: { workerId: WorkerId.from(42), view: "report" },
      },
    },
    "push",
  );
  assert.equal(fileLookup(), false);
  const report = h.pending();
  h.back();
  assert.equal(report(), false);
});

test("starting a second async navigation immediately supersedes the first before either resolves", () => {
  const h = createReadingHistory<undefined>(board);
  const firstFile = h.pending();
  const secondFile = h.pending();
  assert.equal(firstFile(), false);
  assert.equal(secondFile(), true);
  h.go({ tab: "document", fileFocus: { path: "b.md", workspace: 0 } }, "push");
  assert.equal(secondFile(), false);
});

test("starting over from a top-level view forgets the reading trail", () => {
  const h = createReadingHistory<undefined>(board);
  h.go({ selection: timeline(TicketId.from(1)) }, "push");
  h.go({ selection: { id: TicketId.from(2) } }, "push");
  assert.equal(h.canGoBack, true);
  h.go({ selection: undefined, tab: "document" }, "reset");
  assert.equal(h.canGoBack, false);
  assert.equal(h.current.place.tab, "document");
});

test("expanded documents survive a detour to a ticket and only count while documents are shown", () => {
  const h = createReadingHistory<undefined>({ ...board, tab: "document", expanded: true });
  assert.equal(showsDocuments(h.current.place), true);
  h.go({ selection: { id: TicketId.from(1) }, tab: "board", expanded: false }, "push");
  assert.equal(showsDocuments(h.current.place), false);
  h.back();
  assert.equal(showsDocuments(h.current.place), true);
  assert.equal(showsDocuments({ ...h.current.place, tab: "board" }), false);
});

test("the mobile bar highlights the view on screen", () => {
  assert.equal(mobileView({ ...board, surface: "sidebar" }), "projects");
  assert.equal(mobileView(board), "board");
  assert.equal(mobileView({ ...board, tab: "document" }), "document");
  assert.equal(mobileView({ ...board, surface: "center" }), "conversation");
  const ticket = { ...board, surface: "center" as const, selection: { id: TicketId.from(1) } };
  assert.equal(mobileView(ticket), "conversation");
  assert.equal(mobileView({ ...ticket, expanded: true }), "board");
});
