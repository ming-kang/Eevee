import assert from "node:assert/strict";
import { test } from "node:test";
import { paletteSelection } from "./command-palette.ts";
import { findTarget } from "./find-shortcut.ts";

test("the palette follows a selected result through async updates and resets across scopes", () => {
  const actions = [{ id: "board" }, { id: "search-history" }];
  const files = [{ id: "file:one" }, { id: "file:two" }];
  const id = actions[paletteSelection(actions, undefined, -1)]?.id;
  assert.equal(id, "search-history");
  assert.equal(paletteSelection([{ id: "ticket" }, ...actions], id), 2);
  assert.equal(paletteSelection(actions, id, 1), 0);
  assert.equal(paletteSelection(files, id), 0);
  assert.equal(paletteSelection([], id), -1);
});

test("find prioritizes the focused pane, then recent activity, never a hidden tab or a dialog background", () => {
  const history = { clientHeight: 400, closest: () => null };
  const worker = { clientHeight: 0, closest: () => null };
  const router = { clientHeight: 500, closest: () => null };
  const documentView = { clientHeight: 500, closest: () => ({ inert: true }) };
  const center = { contains: (view: unknown) => view !== router } as Element;
  const chat = { contains: (view: unknown) => view === router } as Element;
  let focused: Element | undefined = chat;
  let modal = false;
  const root = {
    activeElement: { closest: (selector: string) => (selector.includes(".chat") ? focused : null) },
    querySelector: () => (modal ? {} : null),
    querySelectorAll: (selector: string) => {
      assert.match(selector, /\.history-tree/);
      return [documentView, worker, history, router];
    },
  } as unknown as Document;
  assert.equal(findTarget(root, center), router);
  focused = center;
  assert.equal(findTarget(root, chat), history);
  focused = undefined;
  assert.equal(findTarget(root, chat), router);
  history.clientHeight = 0;
  worker.clientHeight = 400;
  assert.equal(findTarget(root, center), worker);
  modal = true;
  assert.equal(findTarget(root, center), undefined);
});
