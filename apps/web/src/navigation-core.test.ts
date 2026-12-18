import assert from "node:assert/strict";
import test from "node:test";
import { TicketId, WorkerId } from "@eevee/protocol";
import { createReadingHistory, type Place } from "./navigation-core.ts";

const board: Place = { expanded: false, surface: "inspector", tab: "board" };
const history = (ticket: TicketId) => ({
  kind: "ticket" as const,
  id: ticket,
  section: "history" as const,
});

test("going back restores the earlier place together with its own view state", () => {
  const h = createReadingHistory<string>({ ...board, selection: history(TicketId.from(1)) });
  h.current.entry.views.set("acceptances:t-1", [6]);
  const left: string[] = [];
  h.go(
    { selection: { kind: "ticket", id: TicketId.from(1), delivery: { revision: 1 } } },
    "push",
    (entry) => {
      entry.frame = "page two";
      left.push(String(entry.views.get("acceptances:t-1")));
    },
  );
  assert.deepEqual(left, ["6"]);
  assert.equal(h.current.entry.views.has("acceptances:t-1"), false);
  const restored = h.back();
  assert.deepEqual(restored?.place.selection, history(TicketId.from(1)));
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
        kind: "ticket",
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
  h.go({ selection: history(TicketId.from(1)) }, "push");
  h.go({ selection: { kind: "ticket", id: TicketId.from(2) } }, "push");
  assert.equal(h.canGoBack, true);
  h.go({ selection: undefined, tab: "document" }, "reset");
  assert.equal(h.canGoBack, false);
  assert.equal(h.current.place.tab, "document");
});
