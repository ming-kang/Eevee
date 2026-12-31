import assert from "node:assert/strict";
import test from "node:test";
import {
  BackgroundTaskId,
  formatEeveeRef,
  ProjectId,
  parseEeveeRef,
  TicketId,
  WorkerId,
} from "@eevee/protocol";
import { formatHash } from "../route.ts";
import {
  headingIndex,
  markdownReference,
  parseMarkdownLink,
  resolveLink,
  workspaceImage,
} from "./links.ts";

const origin = "http://127.0.0.1:5201";
const projectId = ProjectId.parse("p-491c6af83e");
const other = ProjectId.parse("p-a13223bb11");
const ticketId = TicketId.from(9);
const workerId = WorkerId.from(42);
const taskId = BackgroundTaskId.from(3);
const source = { entryId: 8 };
const resolve = (link: string) => parseMarkdownLink(link, projectId, origin, source);

test("imported file links download the selected project's original", () => {
  for (const id of [projectId, other]) {
    const address = id === projectId ? "eevee:a-2" : `eevee:${id}/a-2`;
    assert.deepEqual(resolve(address), {
      kind: "external",
      href: `/api/projects/${id}/assets/a-2`,
    });
  }
  assert.equal(resolve("eevee:a-02"), undefined);
});

test("content without an origin cannot query today's workspace table", () => {
  for (const href of [
    "文%20件.png",
    "eevee:file/a",
    "eevee:file/a?workspace=1",
    "eevee:file/a?workspace=ws-1",
    `#/p/${projectId}/file?path=x`,
  ]) {
    assert.equal(parseMarkdownLink(href, projectId, origin), undefined, href);
  }
  assert.deepEqual(parseMarkdownLink("eevee:ws-2/a", projectId), {
    kind: "internal",
    route: { projectId, view: "file", ws: "ws-2", path: "a" },
  });
  assert.deepEqual(parseMarkdownLink("eevee:work/notes/a.md", projectId), {
    kind: "internal",
    route: { projectId, view: "file", ws: "work", path: "notes/a.md" },
  });
  assert.deepEqual(parseMarkdownLink("eevee:ws-2/", projectId), {
    kind: "internal",
    route: { projectId, view: "file", ws: "ws-2", path: "" },
  });
  assert.equal(parseMarkdownLink("eevee:work2/a", projectId), undefined);
  assert.equal(parseMarkdownLink("eevee:ws-02/a", projectId), undefined);
});

test("explicit root refs format, parse and route without aliases and preserve project scope", () => {
  const cases = [
    { kind: "file", workspace: "work", path: "docs/计划 #1.md" },
    { kind: "file", workspace: "ws-2", path: "" },
    { kind: "file", workspace: "ws-21", path: "src/a.ts", start: 12, end: 18, diff: true },
    { kind: "file", projectId: other, workspace: "ws-2", path: "src/a.ts" },
  ] as const;
  for (const ref of cases) {
    const href = formatEeveeRef(ref);
    assert.deepEqual(parseEeveeRef(href), ref);
    const expectedRoute = {
      projectId: "projectId" in ref ? ref.projectId : projectId,
      view: "file" as const,
      ws: ref.workspace,
      path: ref.path,
      ...("start" in ref && ref.start
        ? { line: "end" in ref && ref.end ? `${ref.start}-${ref.end}` : `${ref.start}` }
        : {}),
      ...("diff" in ref && ref.diff ? { mode: "diff" as const } : {}),
    };
    assert.deepEqual(parseMarkdownLink(href, projectId, origin), {
      kind: "internal",
      route: expectedRoute,
    });
  }
  assert.equal(
    formatEeveeRef({ kind: "file", projectId: other, workspace: "ws-2", path: "src/a.ts" }),
    `eevee:${other}/ws-2/src/a.ts`,
  );
  assert.deepEqual(parseMarkdownLink(`eevee:${other}/ws-2/src/a.ts`), {
    kind: "internal",
    route: { projectId: other, view: "file", ws: "ws-2", path: "src/a.ts" },
  });
  assert.equal(parseMarkdownLink("eevee:ws-2/src/a.ts", undefined, origin), undefined);
  for (const legacy of [
    "eevee:file/a",
    "eevee:file/a?workspace=ws-2",
    "eevee:ws-2/a?workspace=ws-2",
    "eevee:ws-2/a?diff&workspace=ws-1",
    `eevee:${other}/file/a?workspace=ws-2`,
  ]) {
    assert.equal(parseEeveeRef(legacy), undefined, legacy);
    assert.equal(parseMarkdownLink(legacy, projectId, origin), undefined, legacy);
    assert.equal(parseMarkdownLink(legacy, projectId, origin, source), undefined, legacy);
  }
});

test("document headings support literal names, mixed-script slugs and repeated headings", () => {
  const headings = ["Intro", "第一章： Hello world!", "Intro"];
  assert.equal(headingIndex(headings, "第一章-hello-world"), 1);
  assert.equal(headingIndex(headings, "第一章： Hello world!"), 1);
  assert.equal(headingIndex(headings, "intro-1"), 2);
  assert.equal(headingIndex(headings, "no-such-heading"), -1);
});

test("document links stay in their workspace, resolve fragments, and never escape the root", () => {
  const file = { workspace: "ws-4", path: "docs/intro/hello world.md" } as const;
  const open = (href: string) => parseMarkdownLink(href, projectId, origin, file);
  const target = { projectId, view: "file", ws: file.workspace };
  assert.deepEqual(open("./same.md"), {
    kind: "internal",
    route: { ...target, path: "docs/intro/same.md" },
  });
  assert.deepEqual(open("../images/hello%20world.png?raw=1"), {
    kind: "internal",
    route: { ...target, path: "docs/images/hello world.png" },
  });
  assert.deepEqual(open("/README.md#回顾"), {
    kind: "internal",
    route: { ...target, path: "README.md", section: "回顾" },
  });
  assert.deepEqual(open("#First%20topic"), {
    kind: "internal",
    route: { ...target, path: file.path, section: "First topic" },
  });
  assert.deepEqual(open("#L3-L5"), {
    kind: "internal",
    route: { ...target, path: file.path, line: "3-5" },
  });
  assert.deepEqual(open("../../src/a.ts#L6"), {
    kind: "internal",
    route: { ...target, path: "src/a.ts", line: "6" },
  });
  assert.deepEqual(open("eevee:t-9"), resolve("eevee:t-9"));
  for (const unsafe of [
    "../../../x",
    "..\\..\\..\\a.ts",
    "/%2e%2e/escape",
    "%2e%2e/../../escape",
    "a%2fsecret",
    "c:/file.txt",
    "foo%00bar",
    "#%zz",
  ])
    assert.equal(open(unsafe), undefined, unsafe);
});

test("only complete, safe page fragments on PDF files become page targets", () => {
  const file = { workspace: "ws-27", path: "docs/index.md" } as const;
  assert.deepEqual(resolve("eevee:ws-2/a.pdf#page=2"), {
    kind: "internal",
    route: { view: "file", projectId, ws: "ws-2", path: "a.pdf", page: 2 },
  });
  assert.deepEqual(parseMarkdownLink("manual.PDF#page=7", projectId, origin, file), {
    kind: "internal",
    route: { view: "file", projectId, path: "docs/manual.PDF", ws: file.workspace, page: 7 },
  });
  assert.deepEqual(resolve("eevee:ws-2/a.pdf?diff#L3-L8"), {
    kind: "internal",
    route: { view: "file", projectId, ws: "ws-2", path: "a.pdf", line: "3-8", mode: "diff" },
  });
  for (const href of [
    "a.md#page=1",
    "a.pdf#page=0",
    "a.pdf#page=02",
    "a.pdf#page=1.5",
    "a.pdf#page=2&zoom",
    "a.pdf#page=9007199254740992",
  ]) {
    const [path, section] = href.split("#");
    assert.deepEqual(resolve(href), {
      kind: "workspace",
      origin: source,
      route: { view: "file", projectId, path, section },
    });
  }
});

test("same-origin work links preserve project, worker, task, and focused message", () => {
  for (const route of [
    { view: "ticket", projectId, ticketId },
    { view: "ticket", projectId: other, ticketId, workerId, entry: "867" },
    { view: "tasks", projectId, ticketId, workerId, taskId },
    { view: "file", projectId, ws: "ws-26", path: "文件/1 + % #.ts", line: "9-15" },
  ] as const) {
    const hash = formatHash(route);
    for (const prefix of ["", "/", "/index.html", `${origin}/`, `${origin}/index.html`]) {
      assert.deepEqual(resolve(prefix + hash), { kind: "internal", route });
    }
  }
});

test("only Eevee references and current hash routes are internal", () => {
  for (const href of [
    `https://example.org/#/p/${projectId}/ticket/t-9`,
    `${origin}/other-page#/p/${projectId}/ticket/t-9`,
    `${origin}/other.html#/p/${projectId}/ticket/t-9`,
    "http://example.org/p?q=42",
    "mailto:team@example.org",
  ])
    assert.deepEqual(resolve(href), { kind: "external", href });
  for (const href of [
    "",
    "#bogus",
    "#/bad",
    "#/p/nope/file",
    "javascript:alert(1)",
    "data:text/html,html",
    "file:///c:/x",
    "../etc",
    "eevee:t-0",
    "eevee:w-4/m-0",
    "eevee:file/%2e%2e/secrets",
  ]) {
    assert.equal(resolve(href), undefined, href);
  }
});

test("eevee references retain the target project; worker-only links need a ticket lookup", () => {
  assert.deepEqual(resolve("eevee:t-9"), {
    kind: "internal",
    route: { view: "ticket", projectId, ticketId },
  });
  assert.deepEqual(parseMarkdownLink(`eevee:${other}/t-9`), {
    kind: "internal",
    route: { view: "ticket", projectId: other, ticketId },
  });
  assert.deepEqual(resolve("eevee:w-42"), { kind: "worker", projectId, workerId });
  assert.deepEqual(resolve(`eevee:${other}/w-42/m-17`), {
    kind: "worker",
    projectId: other,
    workerId,
    entry: "17",
  });
  assert.deepEqual(resolve("eevee:m-88"), {
    kind: "internal",
    route: { view: "board", projectId, panel: "chat", entry: "88" },
  });
  assert.equal(parseMarkdownLink("eevee:t-9"), undefined);
  assert.equal(parseMarkdownLink("eevee:file/a.ts", projectId), undefined);
  assert.equal(parseMarkdownLink("eevee:ws-1/a.ts", undefined), undefined);
});

test("worker and workspace lookups retain message, line and workspace binding", async () => {
  const { signal } = new AbortController();
  const api: Parameters<typeof resolveLink>[0] = {
    async getWorkerTicket(project, worker, cancellation) {
      assert.equal(project, other);
      assert.equal(worker, workerId);
      assert.equal(cancellation, signal);
      return { ticketId };
    },
    async resolveProjectFile(project, query, cancellation) {
      assert.equal(project, projectId);
      assert.deepEqual(query.origin, source);
      assert.equal(query.workspace, undefined);
      assert.equal(cancellation, signal);
      return { directory: { workspace: "ws-24", path: "src" } };
    },
  };
  const worker = resolve(`eevee:${other}/w-42/m-17`);
  const file = resolve("src#L5");
  assert.ok(worker?.kind === "worker" && file?.kind === "workspace");
  assert.equal(resolve("eevee:file/src#L5"), undefined);
  assert.deepEqual(await resolveLink(api, worker, signal), {
    view: "ticket",
    projectId: other,
    ticketId,
    workerId,
    entry: "17",
  });
  assert.deepEqual(await resolveLink(api, file, signal), {
    view: "file",
    projectId,
    ws: "ws-24",
    path: "src",
    line: "5",
  });
});

test("relative links keep source binding while explicit root and foreign links never use local roots", async () => {
  const path = "素材/文 件.png";
  const href = "素材/文%20件.png";
  const signal = new AbortController().signal;
  const generation = { conversationId: 2, taskId: 4, attempt: 1 };
  const origins = [generation, { entryId: 21 }, { ticketId, revision: 3 }, { entryId: 22 }];
  const keys = ["ws-2", "ws-2", "ws-1", "ws-1"] as const;
  const api: Parameters<typeof resolveLink>[0] = {
    async getWorkerTicket() {
      throw new Error("unexpected worker");
    },
    async resolveProjectFile(_, query) {
      assert.equal(query.path, path);
      const workspace = query.workspace ?? (query.origin && keys[origins.indexOf(query.origin)]);
      if (!workspace) throw new Error("unbound");
      return {
        file: {
          workspace,
          path,
          name: "文 件.png",
          dir: "素材",
          label: path,
          mimeType: "image/png",
          size: 8,
        },
      };
    },
  };
  const requests = new Set<string>();
  for (const [i, source] of origins.entries()) {
    const target = parseMarkdownLink(href, projectId, origin, source);
    assert.ok(target?.kind === "workspace");
    assert.equal((await resolveLink(api, target, signal)).ws, keys[i]);
    const ref = markdownReference(href, source);
    assert.ok(ref?.kind === "file");
    const image = workspaceImage(api, projectId, ref);
    requests.add(image.key);
    const url = new URL((await image.load(signal)) ?? "", origin);
    assert.equal(url.searchParams.get("workspace"), keys[i]);
    assert.equal(url.searchParams.get("relPath"), path);
  }
  assert.equal(requests.size, origins.length);
  const missing = parseMarkdownLink(href, projectId, origin, { entryId: 999 });
  assert.ok(missing?.kind === "workspace");
  await assert.rejects(resolveLink(api, missing, signal), /unbound/);
  assert.equal(markdownReference(href), undefined);
  assert.equal(parseMarkdownLink(href, projectId, origin, generation)?.kind, "workspace");
  assert.equal(
    markdownReference("eevee:file/素材/文%20件.png?workspace=ws-2", generation),
    undefined,
  );

  for (const [root, key] of [
    ["work", "work"],
    ["ws-2", "ws-2"],
  ] as const) {
    const explicit = formatEeveeRef({ kind: "file", workspace: root, path });
    const ref = markdownReference(explicit, generation);
    assert.ok(ref?.kind === "file");
    assert.deepEqual(ref, { kind: "file", workspace: root, path });
    const image = workspaceImage(api, projectId, ref);
    const url = new URL((await image.load(signal)) ?? "", origin);
    assert.equal(url.searchParams.get("workspace"), key);
    assert.equal(url.pathname, `/api/projects/${projectId}/files/raw`);
  }

  const foreignHref = formatEeveeRef({ kind: "file", projectId: other, workspace: "ws-2", path });
  const foreignRef = markdownReference(foreignHref, generation);
  assert.ok(foreignRef?.kind === "file");
  const foreignCalls: string[] = [];
  const scopedApi: Parameters<typeof workspaceImage>[0] = {
    async resolveProjectFile(id, query) {
      foreignCalls.push(`${id}:${query.workspace}`);
      return {
        file: {
          workspace: "ws-2",
          path,
          name: "文 件.png",
          dir: "素材",
          label: path,
          mimeType: "image/png",
          size: 8,
        },
      };
    },
  };
  const foreignImage = workspaceImage(scopedApi, projectId, foreignRef);
  const localRef = markdownReference(formatEeveeRef({ kind: "file", workspace: "ws-2", path }));
  assert.ok(localRef?.kind === "file");
  const localImage = workspaceImage(scopedApi, projectId, localRef);
  assert.notEqual(foreignImage.key, localImage.key);
  const foreignUrl = new URL((await foreignImage.load(signal)) ?? "", origin);
  const localUrl = new URL((await localImage.load(signal)) ?? "", origin);
  assert.equal(foreignUrl.pathname, `/api/projects/${other}/files/raw`);
  assert.equal(localUrl.pathname, `/api/projects/${projectId}/files/raw`);
  assert.deepEqual(foreignCalls, [`${other}:ws-2`, `${projectId}:ws-2`]);
  assert.deepEqual(parseMarkdownLink(foreignHref, projectId), {
    kind: "internal",
    route: { projectId: other, view: "file", ws: "ws-2", path },
  });
});

test("canonical deep links to images and foreign roots route directly and legacy hashes are not links", () => {
  const imageRoute = {
    view: "file" as const,
    projectId,
    ws: "work" as const,
    path: "图片/封面 #1+.png",
    mode: "preview",
  };
  const href = formatHash(imageRoute);
  assert.ok(href.startsWith(`#/${projectId}/work/`));
  assert.deepEqual(parseMarkdownLink(href, other, origin, source), {
    kind: "internal",
    route: imageRoute,
  });
  const foreignRoute = { view: "ticket" as const, projectId: other, ticketId };
  assert.deepEqual(parseMarkdownLink(formatHash(foreignRoute), projectId, origin, source), {
    kind: "internal",
    route: foreignRoute,
  });
  for (const legacy of [
    `#/p/${projectId}/board`,
    `#/p/${projectId}/file?ws=work&path=x.png`,
    `#/${projectId}/file?ws=work&path=x.png`,
  ]) {
    assert.equal(parseMarkdownLink(legacy, projectId, origin, source), undefined, legacy);
  }
});

test("file links decode once and move the line range to a query instead of nesting hashes", () => {
  const route = { view: "file", projectId, path: "src/hello world.ts", line: "5-12" };
  for (const href of [
    "./src/hello%20world.ts#L5-L12",
    "src/hello%20world.ts:5-12",
    "src/hello%20world.ts#L5-L12",
  ]) {
    assert.deepEqual(resolve(href), { kind: "workspace", origin: source, route });
  }
  assert.deepEqual(resolve("eevee:ws-21/100%25%20%23.md?diff#L12-L18"), {
    kind: "internal",
    route: { view: "file", projectId, path: "100% #.md", ws: "ws-21", line: "12-18", mode: "diff" },
  });
  assert.equal(resolve("eevee:file/100%25%20%23.md?workspace=ws-21&diff#L19"), undefined);
  assert.equal(resolve("eevee:file/src/a.ts?workspace=frontend#L2"), undefined);
});
