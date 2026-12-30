import assert from "node:assert/strict";
import test from "node:test";
import { BackgroundTaskId, isAnnotation, ProjectId, TicketId, WorkerId } from "@eevee/protocol";
import { formatHash, parseHash } from "../../route.ts";
import { logAnnotation, outputParts, taskTarget, timeTaken } from "./task-output.ts";

const projectId = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39e");
const taskId = BackgroundTaskId.from(81);
const router = { kind: "router" } as const;
const worker = { kind: "worker", ticketId: TicketId.from(7), workerId: WorkerId.from(18) } as const;

test("project popovers open any selected task without narrowing the list to its worker", () => {
  assert.equal(
    formatHash(taskTarget(projectId, undefined, taskId)),
    `#/p/${projectId}/tasks?task=task-81`,
  );
});

test("worker popovers preserve the ticket and worker for a row or the full list", () => {
  assert.equal(formatHash(taskTarget(projectId, router)), `#/p/${projectId}/tasks`);
  assert.equal(
    formatHash(taskTarget(projectId, worker)),
    `#/p/${projectId}/tasks?ticket=t-7&worker=w-18`,
  );
  assert.equal(
    formatHash(taskTarget(projectId, worker, taskId)),
    `#/p/${projectId}/tasks?ticket=t-7&worker=w-18&task=task-81`,
  );
});

test("log quotes contain only the selected text and a resolvable task source, never a fabricated message", () => {
  for (const owner of [router, worker]) {
    assert.equal(logAnnotation(projectId, owner, taskId, "  \n"), undefined);
    const quote = logAnnotation(projectId, owner, taskId, "  selected\nline");
    assert.ok(quote && isAnnotation(quote));
    assert.ok(!("source" in quote));
    assert.equal(
      quote.excerpt,
      `[task-81](${formatHash(taskTarget(projectId, owner, taskId))})\n  selected\nline`,
    );
    const path = quote.excerpt.split("\n")[0]?.match(/\((.*)\)/)?.[1];
    assert.ok(path);
    assert.deepEqual(parseHash(path), taskTarget(projectId, owner, taskId));
    const long = logAnnotation(projectId, owner, taskId, "🍁".repeat(5000));
    assert.ok(
      long &&
        long.excerpt.length <= 4000 &&
        long.excerpt.isWellFormed() &&
        long.excerpt.endsWith("…"),
    );
  }
});

test("terminal links preserve the rendered text, exclude punctuation and only activate HTTP(S)", () => {
  const raw =
    "Server: http://0.0.0.0:1234/ (https://example.com/abc). file:///a javascript:alert(1)\nError: failed";
  const parts = outputParts(raw);
  assert.equal(parts.map((p) => p.text).join(""), raw);
  assert.deepEqual(
    parts.flatMap((p) => (p.href ? [p.href] : [])),
    ["http://localhost:1234/", "https://example.com/abc"],
  );
  assert.ok(parts.find((p) => p.error && p.text === "Error: failed"));
});

test("short jobs retain measured sub-second precision; absent or invalid end times have no duration", () => {
  assert.equal(timeTaken({ startedAt: 20, endedAt: 1220 }, "zh-CN"), "1.2 秒");
  assert.equal(timeTaken({ startedAt: 0, endedAt: 615 }, "en"), "615 ms");
  assert.equal(timeTaken({ startedAt: 10, endedAt: 61010 }, "en"), "01:01");
  assert.equal(timeTaken({ startedAt: 10 }, "zh-CN"), undefined);
  assert.equal(timeTaken({ startedAt: 10, endedAt: 9 }, "en"), undefined);
});
