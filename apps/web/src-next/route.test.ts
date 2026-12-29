import assert from "node:assert/strict";
import test from "node:test";
import { BackgroundTaskId, ProjectId, TicketId, WorkerId } from "@eevee/protocol";
import { formatHash, parseHash, type RouteState } from "./route.ts";

const projectId = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39e");
const base = `#/p/${projectId}`;
const ticketId = TicketId.from(42);
const workerId = WorkerId.from(83);
const taskId = BackgroundTaskId.from(1020);

test("hashes preserve work references and arbitrary Unicode and Windows file names", () => {
  const routes: RouteState[] = [
    { view: "projects" },
    { view: "settings", section: "models" },
    { view: "board", projectId, q: "今天 ?+%& / #42", panel: "sidebar" },
    { view: "ticket", projectId, ticketId, workerId, tab: "workers", taskId },
    { view: "tasks", projectId, taskId, workerId, ticketId },
    { view: "file", projectId, ws: "ws-13", path: "D:\\工作\\1 #? A+B & C.md" },
    {
      view: "history",
      projectId,
      panel: "chat",
      q: "",
      date: "2026-12-29",
      entry: "34:1",
      mode: "marks",
    },
    { view: "settings", projectId, section: "theme" },
  ];
  for (const route of routes) {
    const hash = formatHash(route);
    assert.equal(formatHash(parseHash(hash)), hash);
    assert.deepEqual(parseHash(hash), route);
  }
  assert.equal(parseHash(`${base}/file?path=a%3Fb?c`).path, "a?b?c");
});

test("unknown routes and malformed IDs degrade without fabricating targets", () => {
  for (const hash of ["", "#/no-such-page", "#/p/%ZZ/board", "#/p/not-a-project"]) {
    assert.deepEqual(parseHash(hash), { view: "projects" });
  }
  for (const path of [
    "",
    "/tickets",
    "/ticket/w-5",
    "/ticket/t-01",
    "/ticket/t-2/worker",
    "/tasks/x",
  ]) {
    assert.deepEqual(parseHash(base + path), { projectId, view: "board" });
  }
  assert.deepEqual(
    parseHash(`${base}/ticket/t-42?worker=w-4xx&tab=no&task=task-7-8&ws=xxx&panel=o`),
    { projectId, view: "ticket", ticketId },
  );
});
