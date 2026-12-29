import assert from "node:assert/strict";
import test from "node:test";
import { ProjectId } from "@eevee/protocol";
import { settingsPage } from "./navigation.ts";

const projectId = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39e");

test("providers is a Models subpage; its list and detail share a panel, not a reading position", () => {
  const list = settingsPage({ section: "providers", projectId });
  const detail = settingsPage({ section: "providers", projectId, q: "custom" });
  assert.equal(list.tab, "models");
  assert.equal(detail.section, "providers");
  assert.equal(list.key, detail.key);
  assert.equal(list.scrollKey, `${list.key}:list`);
  assert.equal(detail.scrollKey, `${list.key}:custom`);
  assert.notEqual(detail.scrollKey, settingsPage({ section: "providers", q: "custom" }).scrollKey);
  assert.deepEqual(list.visible, [
    "appearance",
    "models",
    "skills",
    "mcp",
    "project",
    "usage",
    "maintenance",
  ]);
});

test("only the General section interprets a command target; unknown items do not move focus", () => {
  for (const q of ["language", "theme", "font", "font-size", "proxy", "notifications"]) {
    assert.equal(settingsPage({ section: "appearance", q }).target, q);
    for (const section of ["skills", "mcp", "providers", "usage", "unknown"]) {
      assert.equal(settingsPage({ section, q }).target, undefined);
    }
  }
  assert.equal(settingsPage({ section: "appearance", q: "constructor" }).target, undefined);
  assert.equal(settingsPage({ section: "project" }).section, "appearance");
  assert.equal(settingsPage({}).visible.includes("project"), false);
});
