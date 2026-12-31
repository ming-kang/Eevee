import assert from "node:assert/strict";
import test from "node:test";
import { BackgroundTaskId, ProjectId, TicketId, WorkerId } from "@eevee/protocol";
import { sourceRoute } from "./lib/annotation-route.ts";
import { parseMarkdownLink } from "./render/links.ts";
import { canonicalHashKey, formatHash, parseHash, type RouteState } from "./route.ts";

const projectId = ProjectId.parse("p-7k3m9x2d6r");
const base = `#/${projectId}`;
const origin = "http://localhost:5201";
const ticketId = TicketId.from(42);
const workerId = WorkerId.from(83);
const taskId = BackgroundTaskId.from(1020);

test("canonical hashes round-trip every project and global UI view losslessly", () => {
  const routes: RouteState[] = [
    { view: "projects" },
    { view: "settings", section: "models" },
    { view: "board", projectId, q: "今天 ?+%& / #42", panel: "sidebar" },
    { view: "ticket", projectId, ticketId, tab: "overview", taskId },
    { view: "ticket", projectId, ticketId, workerId, tab: "workers", taskId },
    { view: "ticket", projectId, ticketId, workerId: WorkerId.from(2), entry: "19" },
    { view: "board", projectId, entry: "4", panel: "chat" },
    { view: "tasks", projectId, taskId, workerId, ticketId },
    { view: "file", projectId },
    {
      view: "file",
      projectId,
      ws: "ws-13",
      path: "工作/100% #1? A+B & C.md",
      line: "5-12",
    },
    { view: "file", projectId, ws: "work", path: "notes/计划.md" },
    { view: "file", projectId, ws: "work", path: "" },
    {
      view: "file",
      projectId,
      ws: "ws-2",
      path: "src/main.ts",
      line: "18-24",
      mode: "diff",
    },
    {
      view: "file",
      projectId,
      ws: "work",
      path: "report.pdf",
      page: 3,
      mode: "preview",
    },
    {
      view: "file",
      projectId,
      ws: "work",
      path: "doc/a.md",
      line: "7",
      section: "Anchor #1 + 中文",
      revision: "HEAD",
      mode: "preview",
    },
    {
      view: "history",
      projectId,
      panel: "chat",
      q: "读取 文件",
      date: "2026-12-29",
      entry: "34:1",
      mode: "marks",
      source: "assistant",
      marked: "1",
      jump: "345",
    },
    { view: "settings", projectId, section: "theme", q: "字体" },
  ];
  for (const route of routes) {
    const hash = formatHash(route);
    assert.equal(formatHash(parseHash(hash)), hash);
    assert.deepEqual(parseHash(hash), route);
  }
  assert.equal(
    formatHash({ projectId, view: "board", source: "tool", marked: "1", jump: "345" }),
    `${base}/board`,
  );
});

test("deep links mirror Eevee addresses with direct project scope and canonical spots", () => {
  assert.equal(
    formatHash({
      projectId,
      view: "file",
      ws: "ws-2",
      path: "src/main.ts",
      line: "18-24",
      mode: "diff",
    }),
    `#/p-7k3m9x2d6r/ws-2/src/main.ts?diff#L18-L24`,
  );
  assert.deepEqual(parseHash("#/p-7k3m9x2d6r/ws-2/src/main.ts?diff#L18-L24"), {
    projectId,
    view: "file",
    ws: "ws-2",
    path: "src/main.ts",
    line: "18-24",
    mode: "diff",
  });
  assert.deepEqual(parseHash("#/p-7k3m9x2d6r/work/report.md#Heading"), {
    projectId,
    view: "file",
    ws: "work",
    path: "report.md",
    section: "Heading",
  });
  assert.equal(
    formatHash(parseHash("#/p-7k3m9x2d6r/work/report.md#Heading")),
    "#/p-7k3m9x2d6r/work/report.md#Heading",
  );
  assert.deepEqual(parseHash("#/p-7k3m9x2d6r/work/report.pdf#page=3"), {
    projectId,
    view: "file",
    ws: "work",
    path: "report.pdf",
    page: 3,
  });
  assert.equal(
    formatHash(parseHash("#/p-7k3m9x2d6r/work/report.pdf#page=3")),
    "#/p-7k3m9x2d6r/work/report.pdf#page=3",
  );
  assert.equal(formatHash(parseHash("#/p-7k3m9x2d6r/t-1")), "#/p-7k3m9x2d6r/t-1");
  assert.deepEqual(parseHash("#/p-7k3m9x2d6r/t-1/w-2/m-3"), {
    projectId,
    view: "ticket",
    ticketId: TicketId.from(1),
    workerId: WorkerId.from(2),
    entry: "3",
  });
  assert.equal(
    formatHash({
      projectId,
      view: "ticket",
      ticketId: TicketId.from(1),
      workerId: WorkerId.from(2),
      entry: "3",
    }),
    "#/p-7k3m9x2d6r/t-1/w-2/m-3",
  );
  assert.deepEqual(parseHash("#/p-7k3m9x2d6r/m-4"), { projectId, view: "board", entry: "4" });
  assert.equal(formatHash(parseHash("#/p-7k3m9x2d6r/m-4")), "#/p-7k3m9x2d6r/m-4");
});

test("file names decode once and keep plus, percent, hash and question characters literal", () => {
  const path = "100%/+plus #1/文 件?&.md";
  const route = { view: "file", projectId, ws: "ws-2", path } as const;
  const hash = formatHash(route);
  assert.ok(!hash.includes("ws="));
  assert.ok(!hash.includes("path="));
  assert.deepEqual(parseHash(hash), route);
  const literalPlus = parseHash(`#/${projectId}/ws-2/a+b%2B%2520.md`);
  assert.equal(literalPlus.path, "a+b+%20.md");
  assert.equal(literalPlus.ws, "ws-2");
});

test("removed or unknown root keys stay explicit and never rebind through source or query selectors", () => {
  const route = { view: "file", projectId, ws: "ws-9", path: "src/a.ts" } as const;
  const hash = formatHash(route);
  assert.equal(hash, `${base}/ws-9/src/a.ts`);
  assert.deepEqual(parseHash(hash), route);
  assert.deepEqual(
    parseMarkdownLink(hash, projectId, origin, { workspace: "ws-2", path: "x.md" }),
    {
      kind: "internal",
      route,
    },
  );
  assert.equal(parseMarkdownLink(`${hash}?ws=ws-2`, projectId, origin), undefined);
  assert.equal(parseMarkdownLink(`${hash}?path=other.md`, projectId, origin), undefined);
  assert.equal(parseMarkdownLink(`${hash}?workspace=ws-2`, projectId, origin), undefined);
});

test("filtered history keeps its filters and other views do not inherit them", () => {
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

test("page previews, diff HEAD and working copy stay distinct and never leak to other views", () => {
  const source = { kind: "file", workspace: "ws-13", path: "指南 #2.pdf", page: 32 } as const;
  const route = sourceRoute(projectId, { source });
  assert.ok(route);
  assert.deepEqual(parseHash(formatHash(route)), route);
  assert.ok(formatHash(route).includes("mode=preview"));
  assert.ok(formatHash(route).includes("#page=32"));
  for (const page of ["0", "1.5", "-1", "1e3", "3-5", "3a", "9007199254740992"]) {
    const parsed = parseHash(`${base}/ws-13/guide.pdf?page=${page}`);
    assert.notEqual(parsed.view, "file");
  }
  for (const page of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(formatHash({ view: "file", projectId, page }), `${base}/files`);
  }
  assert.equal(parseHash(`${base}/board?page=2`).page, undefined);
  assert.equal(formatHash({ projectId, view: "history", page: 2 }), `${base}/history`);
  const diff = sourceRoute(projectId, {
    source: { ...source, start: 1, end: 3, revision: "HEAD" },
  });
  assert.equal(diff?.line, "1-3");
  assert.equal(diff?.mode, "diff");
  assert.equal(diff?.page, undefined);
  const workDiff = {
    view: "file",
    projectId,
    ws: "work",
    path: "项目.ts",
    line: "4-8",
    mode: "diff",
  } as const;
  const headDiff = { ...workDiff, revision: "HEAD" } as const;
  assert.deepEqual(parseHash(formatHash(headDiff)), headDiff);
  assert.deepEqual(parseHash(formatHash(workDiff)), workDiff);
  assert.notEqual(formatHash(headDiff), formatHash(workDiff));
  assert.equal(parseHash(`${base}/history?revision=HEAD`).revision, undefined);
});

test("legacy URLs, malformed selectors, traversal and conflicting views never open a resource", () => {
  for (const hash of [
    "",
    "#/no-such-page",
    `#/p/${projectId}/board`,
    `#/p/${projectId}/file?ws=ws-2&path=a.md`,
    `#/p/${projectId}/ticket/t-42`,
    "#/p/%ZZ/board",
    "#/p/not-a-project",
    "#/p/p-7k3m9x2d6/board",
    `#/${projectId}/ws-02/a.md`,
    `#/${projectId}/ws-0/a.md`,
    `#/${projectId}/ws-a/a.md`,
    `#/${projectId}/work2/a.md`,
    `#/${projectId}/ws-1000000000000000/a.md`,
    `#/${projectId}/work/../secret.md`,
    `#/${projectId}/work/%2e%2e/secret.md`,
    `#/${projectId}/work/a%2Fb.md`,
    `#/${projectId}/work/%ZZ.md`,
    `#/${projectId}/work/a.md#L0`,
    `#/${projectId}/work/a.md#L3-L2`,
    `#/${projectId}/work/a.md#L5&x=1`,
    `#/${projectId}/work/a.md#L5#more`,
    `#/${projectId}/ws-2`,
    `#/${projectId}/t-01`,
    `#/${projectId}/t-1/w-0/m-3`,
    `#/${projectId}/t-1/m-3`,
    `#/${projectId}/t-1/w-2/m-0`,
    `#/${projectId}/t-1/w-2/m-3/extra`,
    `#/${projectId}/m-0`,
    `#/${projectId}/m-4/extra`,
  ]) {
    const parsed = parseHash(hash);
    assert.notEqual(parsed.view, "file", hash);
    assert.notEqual(parsed.view, "ticket", hash);
    assert.equal(parseMarkdownLink(hash, projectId, origin), undefined, hash);
  }
  for (const hash of [
    `${base}/ws-2/a.md?ws=ws-1`,
    `${base}/ws-2/a.md?path=b.md`,
    `${base}/ws-2/a.md?ws=ws-2&path=a.md`,
    `${base}/board?ws=ws-1`,
    `${base}/ws-2/a.md?revision=HEAD&revision=OTHER`,
    `${base}/ws-2/a.md?revision=OTHER`,
    `${base}/ws-2/a.md?mode=diff`,
    `${base}/ws-2/a.md?mode=preview&mode=source`,
    `${base}/t-1#L5`,
    `${base}/ws-2/a.md?diff=1#L5`,
    `${base}/ws-2/a.md?diff&mode=preview#L5`,
    `${base}/work/report.pdf?page=4#page=3`,
  ]) {
    assert.deepEqual(parseHash(hash), { projectId, view: "board" }, hash);
    assert.equal(parseMarkdownLink(hash, projectId, origin), undefined, hash);
  }
  for (const suffix of ["", "/tickets", "/unknown", "/tasks/x"]) {
    assert.deepEqual(parseHash(base + suffix), { projectId, view: "board" });
  }
  const validTicket = parseHash(`${base}/t-42?tab=no&task=task-7-8&panel=o`);
  assert.deepEqual(validTicket, { projectId, view: "ticket", ticketId: TicketId.from(42) });
});

test("canonicalHashKey normalizes query order and diff spelling without hiding extra params", () => {
  assert.equal(
    canonicalHashKey("#/p-1/work/a.md?revision=HEAD&diff#L2"),
    canonicalHashKey("#/p-1/work/a.md?diff&revision=HEAD#L2"),
  );
  assert.notEqual(
    canonicalHashKey(`${base}/ws-2/a.md?foo=bar`),
    canonicalHashKey(formatHash(parseHash(`${base}/ws-2/a.md?foo=bar`))),
  );
});
