import assert from "node:assert/strict";
import test from "node:test";
import { ProjectId } from "@eevee/protocol";
import { settingsPage } from "./navigation.ts";

const projectId = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39e");

test("links into the same section retain the editor but not the section reading position", () => {
  const models = settingsPage({ section: "models", projectId });
  const list = settingsPage({ section: "models", entry: "providers", projectId });
  const detail = settingsPage({ section: "models", entry: "providers", q: "custom", projectId });
  assert.deepEqual(models.visible, [
    "appearance",
    "models",
    "skills",
    "mcp",
    "maintenance",
    "project",
  ]);
  assert.equal(models.key, list.key);
  assert.equal(list.key, detail.key);
  assert.equal(models.anchored, false);
  assert.equal(list.anchored, true);
  assert.equal(detail.anchored, true);
  assert.notEqual(settingsPage({ section: "models" }).key, models.key);
  const project = settingsPage({ section: "project", projectId });
  const usage = settingsPage({ section: "project", projectId, entry: "usage" });
  assert.equal(project.key, usage.key);
  assert.equal(project.anchored, false);
  assert.equal(usage.anchored, true);
  assert.equal(settingsPage({ section: "project", projectId, entry: "providers" }).anchored, false);
  for (const section of ["providers", "usage"])
    assert.equal(settingsPage({ section, projectId }).section, "appearance");
});

test("only the General section interprets a command target; unknown items do not move focus", () => {
  for (const q of ["language", "theme", "font-size", "proxy", "notifications"]) {
    assert.equal(settingsPage({ section: "appearance", q }).target, q);
    for (const section of ["skills", "mcp", "providers", "usage", "unknown"]) {
      assert.equal(settingsPage({ section, q }).target, undefined);
    }
  }
  assert.equal(settingsPage({ section: "appearance", q: "font" }).target, undefined);
  assert.equal(settingsPage({ section: "appearance", q: "constructor" }).target, undefined);
  assert.equal(settingsPage({ section: "project" }).section, "appearance");
  assert.equal(settingsPage({}).visible.includes("project"), false);
});
