import assert from "node:assert/strict";
import { test } from "node:test";
import { stepTarget, targetName } from "./step-target.ts";
import { roots } from "./workspace-fixture.test-helper.ts";

test("a tool step points at the file, Ticket or Worker it worked on", () => {
  const workspaces = roots("C:\\work\\api", "C:\\work\\web");
  const target = (name: string, args: Record<string, unknown>) =>
    stepTarget({ name, args }, workspaces);
  assert.deepEqual(target("edit", { path: "./src/a.ts" }), { kind: "file", path: "src/a.ts" });
  assert.deepEqual(target("read", { path: "c:\\Work\\web\\b.ts", offset: 5, limit: 10 }), {
    kind: "file",
    path: "b.ts",
    workspace: "ws-2",
    start: 5,
    end: 14,
  });
  assert.equal(target("read", { path: "C:\\other\\b.ts" }), undefined);
  assert.equal(target("read", { path: "../b.ts" }), undefined);
  assert.equal(target("read", { path: "eevee:guide/genui" }), undefined);
  assert.equal(target("ticket", { action: "edit", ticketId: "t-17" })?.kind, "ticket");
  assert.equal(target("worker", { action: "send", workerId: "w-7" })?.kind, "worker");
  assert.equal(target("read", { path: "eevee:t-17" })?.kind, "ticket");
  assert.equal(target("read", { path: "eevee:w-7" })?.kind, "worker");
  assert.equal(target("read", { path: "eevee:w-7/m-9" })?.kind, "message");
  assert.equal(target("read", { path: "eevee:m-1" })?.kind, "message");
  assert.equal(target("bash", { command: "ls" }), undefined);
});

test("an absolute tool path stays under the deepest matching root after reorder", () => {
  const folders = roots("/work", "/work/docs");
  for (const order of [folders, folders.toReversed()])
    assert.deepEqual(stepTarget({ name: "read", args: { path: "/work/docs/note.md" } }, order), {
      kind: "file",
      path: "note.md",
      workspace: "ws-2",
    });
});

test("every step target has a name for its link", () => {
  const name = (path: string) => {
    const target = stepTarget({ name: "read", args: { path } }, []);
    assert.ok(target);
    return targetName(target);
  };
  assert.equal(name("src/a.ts"), "src/a.ts");
  assert.equal(name("eevee:t-17"), "t-17");
  assert.equal(name("eevee:w-7"), "w-7");
  assert.equal(name("eevee:m-1"), "m-1");
  assert.equal(name("eevee:w-7/m-9"), "w-7/m-9");
});
