import assert from "node:assert/strict";
import { test } from "node:test";
import { stepTarget } from "./step-target.ts";

test("a tool step points at the file, Ticket or Worker it worked on", () => {
  const roots = ["C:\\work\\api", "C:\\work\\web"];
  const target = (name: string, args: Record<string, unknown>) => stepTarget({ name, args }, roots);
  assert.deepEqual(target("edit", { path: "./src/a.ts" }), { kind: "file", path: "src/a.ts" });
  assert.deepEqual(target("read", { path: "c:\\Work\\web\\b.ts", offset: 5, limit: 10 }), {
    kind: "file",
    path: "b.ts",
    workspace: "1",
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
