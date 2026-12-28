import assert from "node:assert/strict";
import { test } from "node:test";
import {
  documentTabId,
  isTabBound,
  openDocumentTab,
  parseSavedTabs,
  pruneDocumentTabs,
  rememberedPlace,
  serializeTabs,
  tabSpot,
} from "./document-tabs.ts";
import { START } from "./place.ts";
import { roots } from "./workspace-fixture.test-helper.ts";

test("moving a workspace follows the key but never rebinds an unsaved editor", () => {
  const [root, replacement] = roots("/old", "/old");
  assert.ok(root && replacement);
  const moved = { ...root, path: "/new", binding: 2 };
  const file = {
    name: "a.txt",
    path: "a.txt",
    dir: "",
    label: "a.txt",
    mimeType: "text/plain",
    size: 1,
  };
  const tab = { root, file };
  const active = documentTabId(tab);
  const saved = parseSavedTabs(serializeTabs({ items: [tab], active }));
  assert.deepEqual(rememberedPlace(saved, [replacement, moved]).file, tabSpot(tab));
  assert.deepEqual(rememberedPlace(saved, [replacement]), START);
  const tabs = { ...saved, closed: [] };
  const dirty = new Set([active]);
  assert.equal(isTabBound([replacement, moved], tab), false);
  assert.equal(isTabBound([replacement, root], tab), true);
  const reopened = openDocumentTab(pruneDocumentTabs(tabs, [moved], dirty), { root: moved, file });
  assert.deepEqual(reopened.items, [{ ...tab, visit: 1 }]);
  assert.deepEqual(pruneDocumentTabs(reopened, [replacement], dirty).items, reopened.items);
  assert.deepEqual(pruneDocumentTabs(reopened, [moved], new Set()).items, [
    { root: moved, file, visit: 1 },
  ]);
  assert.deepEqual(pruneDocumentTabs(tabs, [replacement], new Set()).items, []);
});
