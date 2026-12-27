import assert from "node:assert/strict";
import { test } from "node:test";
import { readDiskState } from "./disk-change.ts";
import { zoomLimits } from "./image-geometry.ts";
import { createScrollMemory } from "./scroll-memory.ts";

test("checking a file on disk asks for one byte and reports its time or absence", async () => {
  const { signal } = new AbortController();
  const requests: (string | null)[] = [];
  const answering =
    (status: number, headers: Record<string, string> = {}): typeof fetch =>
    async (_input, init) => {
      requests.push(new Headers(init?.headers).get("Range"));
      return new Response(status === 206 ? "x" : null, { status, headers });
    };
  assert.equal(
    await readDiskState("/file", signal, answering(206, { "X-File-Mtime": "1234.5" })),
    1234.5,
  );
  assert.equal(await readDiskState("/empty", signal, answering(416, { "X-File-Mtime": "7" })), 7);
  assert.equal(await readDiskState("/gone", signal, answering(404)), "missing");
  const removed = async () => Response.json({ code: "workspace_not_found" }, { status: 404 });
  assert.equal(await readDiskState("/removed", signal, removed), undefined);
  assert.equal(await readDiskState("/broken", signal, answering(500)), undefined);
  assert.deepEqual(new Set(requests), new Set(["bytes=0-0"]));
});

test("reading positions keep the most recent documents", () => {
  const memory = createScrollMemory(2);
  memory.set("a", { top: 1, left: 0 });
  memory.set("b", { top: 2, left: 0 });
  memory.set("a", { top: 3, left: 0 });
  memory.set("c", { top: 4, left: 0 });
  assert.equal(memory.get("a")?.top, 3);
  assert.equal(memory.get("b"), undefined);
});

test("a large image can always reach its actual size", () => {
  assert.equal(zoomLimits(1).max, 5);
  assert.ok(zoomLimits(12).max > 12);
});
