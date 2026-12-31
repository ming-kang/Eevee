import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

test("Tasks popover uses shared .ui-popover chrome without redeclaring surface decorations", () => {
  const source = readFileSync(join(import.meta.dirname, "TasksHeaderButton.tsx"), "utf8");
  const css = readFileSync(join(import.meta.dirname, "tasks.css"), "utf8");
  assert.match(source, /className="ui-popover tk-popover"/);
  const block = /\.tk-popover\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.ok(block.length > 0);
  for (const prop of ["border:", "border-radius", "background", "box-shadow"]) {
    assert(!block.includes(prop), `.tk-popover should not redeclare ${prop}`);
  }
});
