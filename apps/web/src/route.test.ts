import assert from "node:assert/strict";
import test from "node:test";
import { BackgroundTaskId, ProjectId, TicketId, WorkerId } from "@eevee/protocol";
import { sourceRoute } from "./lib/annotation-route.ts";
import { formatHash, parseHash, type RouteState } from "./route.ts";

const projectId = ProjectId.parse("p-43e621adb6");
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
    { view: "file", projectId, ws: "ws-13", path: "D:\\工作\\1 #? A+B & C.md", line: "5-12" },
    { view: "file", projectId, ws: "work", path: "notes/计划.md" },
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
  assert.equal(parseHash(`${base}/file?path=a.ts&line=bad`).line, undefined);
});

test("invalid or repeated file selectors never downgrade to a path lookup", () => {
  for (const query of [
    "ws=ws-1&ws=ws-2",
    "ws=1",
    "ws=app",
    "ws=ws-1&path=other.md",
    "ws=C%3A%2Fprojects",
    "ws=ws-01",
    "ws=ws-0",
    "ws=ws-a",
    "ws=ws-0000000000000001",
    "ws=ws-1000000000000000",
    "ws=ws-1a",
    "ws=WS-1",
  ]) {
    assert.equal(parseHash(`${base}/file?path=文.md&${query}`).view, "board");
  }
  assert.deepEqual(parseHash(`${base}/file?ws=ws-1&path=notes.md`), {
    projectId,
    view: "file",
    ws: "ws-1",
    path: "notes.md",
  });
  assert.deepEqual(parseHash(`${base}/file?ws=ws-999999999999999&path=notes.md`), {
    projectId,
    view: "file",
    ws: "ws-999999999999999",
    path: "notes.md",
  });
});

test("history filters survive navigation without leaking into other views", () => {
  const filters = { source: "assistant", marked: "1", jump: "345" };
  const history = {
    view: "history",
    projectId,
    mode: "images",
    q: "读取文件",
    ...filters,
  } as const;
  const link = formatHash(history);
  assert.deepEqual(parseHash(link), history);
  assert.deepEqual(parseHash(`${base}/board?source=tool&marked=1&jump=345`), {
    projectId,
    view: "board",
  });
  assert.equal(formatHash({ projectId, view: "board", ...filters }), `${base}/board`);
});

test("page references open file previews without converting pages into source lines", () => {
  const source = { kind: "file", workspace: "ws-13", path: "指南 #2.pdf", page: 32 } as const;
  const route = sourceRoute(projectId, { source });
  assert.ok(route);
  assert.deepEqual(route, {
    view: "file",
    projectId,
    ws: source.workspace,
    path: source.path,
    page: 32,
    mode: "preview",
  });
  assert.deepEqual(parseHash(formatHash(route)), route);
  for (const page of ["0", "1.5", "-1", "1e3", "3-5", "3a", "9007199254740992"]) {
    assert.equal(parseHash(`${base}/file?page=${page}`).page, undefined);
  }
  for (const page of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(formatHash({ view: "file", projectId, page }), `${base}/file`);
  }
  assert.equal(parseHash(`${base}/board?page=2`).page, undefined);
  assert.equal(formatHash({ projectId, view: "history", page: 2 }), `${base}/history`);
  const diff = sourceRoute(projectId, {
    source: { ...source, start: 1, end: 3, revision: "HEAD" },
  });
  assert.equal(diff?.line, "1-3");
  assert.equal(diff?.mode, "diff");
  assert.equal(diff?.page, undefined);
});

test("diff links distinguish lines from HEAD and the working copy", () => {
  const route = { view: "file", projectId, path: "项目.ts", line: "4-8", mode: "diff" } as const;
  const original = { ...route, revision: "HEAD" } as const;
  assert.deepEqual(parseHash(formatHash(original)), original);
  assert.deepEqual(parseHash(formatHash(route)), route);
  assert.deepEqual(parseHash(`${formatHash(route)}&revision=other`), route);
  assert.equal(parseHash(`${base}/history?revision=HEAD`).revision, undefined);
});

test("unknown routes and malformed IDs degrade without fabricating targets", () => {
  for (const hash of [
    "",
    "#/no-such-page",
    "#/p/%ZZ/board",
    "#/p/not-a-project",
    "#/p/p-43e621ad-b688-4ab6-b241-d6ef3624a39e/board",
    "#/p/p-7k3m9x2d6/board",
    "#/p/p-7k3m9x2d6rr/board",
    "#/p/p-7k3m9x2d6u/board",
    "#/p/p-7K3M9X2D6R/board",
  ]) {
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
