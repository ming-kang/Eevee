import assert from "node:assert/strict";
import test from "node:test";
import { ProjectId, projectFileRoots, TicketId } from "@eevee/protocol";
import { annotationLink } from "./annotation-route.ts";

const project = ProjectId.parse("p-43e621adb6");
const roots = [
  { key: "ws-a", path: "C:\\demo\\alpha" },
  { key: "ws-b", path: "/demo/beta" },
];
const file = { kind: "file", workspace: "ws-a", path: "doc/note.md", start: 5, end: 8 } as const;

test("same relative path and range in two roots have different visible sources", () => {
  const a = annotationLink(project, { source: file }, roots);
  const b = annotationLink(project, { source: { ...file, workspace: "ws-b" } }, roots);
  assert.equal(a?.label, "alpha/doc/note.md:5-8");
  assert.equal(b?.label, "beta/doc/note.md:5-8");
  assert.deepEqual(a?.file, {
    prefix: "alpha/",
    directory: "doc",
    name: "/note.md",
    position: ":5-8",
  });
  assert.equal(a?.route.ws, "ws-a");
  assert.equal(b?.route.ws, "ws-b");
  assert.equal(
    annotationLink(project, { source: file }, roots.slice(0, 1))?.label,
    "doc/note.md:5-8",
  );
});

test("project work root file links use the project files label alongside external roots", () => {
  const all = projectFileRoots({
    workDir: "/data/work",
    workspaces: [{ key: "ws-a", path: "C:\\demo\\alpha", binding: 1 }],
  });
  const linked = annotationLink(
    project,
    { source: { ...file, workspace: "work" } },
    all,
    "项目文件",
  );
  assert.equal(linked?.label, "项目文件/doc/note.md:5-8");
  assert.equal(linked?.route.ws, "work");
  const onlyWork = projectFileRoots({ workDir: "/data/work", workspaces: [] });
  assert.equal(
    annotationLink(project, { source: { ...file, workspace: "work" } }, onlyWork, "项目文件")
      ?.label,
    "doc/note.md:5-8",
  );
});

test("a filesystem root gets one path separator in a quoted source", () => {
  const volumes = [
    { key: "ws-a", path: "/" },
    { key: "ws-b", path: "C:\\" },
  ];
  assert.equal(annotationLink(project, { source: file }, volumes)?.label, "/doc/note.md:5-8");
  const drive = annotationLink(project, { source: { ...file, workspace: "ws-b" } }, volumes);
  assert.equal(drive?.label, "C:/doc/note.md:5-8");
});

test("display the same page or diff side as the destination", () => {
  const page = annotationLink(project, { source: { ...file, path: "spec.pdf", page: 7 } });
  assert.equal(page?.label, "spec.pdf · p.7");
  assert.equal(page?.route.page, 7);
  assert.equal(page?.file?.position, " · p.7");
  const diff = annotationLink(project, { source: { ...file, diff: true, revision: "HEAD" } });
  assert.equal(diff?.label, "doc/note.md:5-8 · HEAD");
  assert.equal(diff?.route.revision, "HEAD");
  assert.equal(diff?.route.line, "5-8");
  assert.equal(
    annotationLink(project, { source: { ...file, diff: true } })?.label,
    "doc/note.md:5-8 · Diff",
  );
});

test("ticket and worker sources keep their public IDs, unanchored text stays unlinked", () => {
  const ticketId = TicketId.from(9);
  const ticket = annotationLink(project, { source: { kind: "ticket", ticketId, title: "Review" } });
  assert.equal(ticket?.label, "t-9 · Review");
  const worker = annotationLink(project, {
    source: { kind: "message", ticketId, key: "52:0", conversationId: 8 },
  });
  assert.equal(worker?.label, "w-8 · m-52");
  assert.equal(worker?.route.ticketId, ticketId);
  assert.equal(annotationLink(project, { excerpt: "plain" }), undefined);
});
