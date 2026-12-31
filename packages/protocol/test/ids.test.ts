import assert from "node:assert/strict";
import { test } from "node:test";
import { compile, type Static } from "@earendil-works/pi-schema";
import {
  AssetId,
  BackgroundTaskId,
  bareEeveeLink,
  formatEeveeRef,
  MAX_SERIAL,
  ProjectId,
  parseEeveeRef,
  parseFileLink,
  QuestionId,
  TicketId,
  type TicketWorkerSchema,
  ticketMentions,
  WorkerId,
  WorkspaceId,
} from "../src/index.ts";

const project = ProjectId.parse("p-7k3m9x2d6r");

test("project IDs use exactly ten lowercase Crockford Base32 symbols", () => {
  const validator = compile(ProjectId.schema);
  for (const id of [
    project,
    ProjectId.generate(),
    "p-0123456789",
    "p-abcdefghjk",
    "p-mnpqrstvwx",
    "p-yz00000000",
  ]) {
    assert.match(id, /^p-[0-9a-hjkmnp-tv-z]{10}$/);
    assert.equal(ProjectId.parse(id), id);
    assert.ok(validator.check(id));
  }
  for (const invalid of [
    "p-f47ac10b-58cc-4372-a567-0e02b2c3d479",
    "p-3",
    project.toUpperCase(),
    project.replace("k", "K"),
    project.replace("p-", "p_"),
    project.slice(0, -1),
    `${project}0`,
    ...["i", "l", "o", "u"].map((letter) => project.replace("k", letter)),
    `${project}.`,
    `${project}\n`,
    ` ${project}`,
    "project",
  ]) {
    assert.equal(ProjectId.is(invalid), false, invalid);
    assert.equal(validator.check(invalid), false, invalid);
    assert.throws(() => ProjectId.parse(invalid), TypeError);
  }
});

test("serial codecs and wire schemas accept exactly one representation of each number", () => {
  const types = [TicketId, QuestionId, WorkerId, BackgroundTaskId, WorkspaceId, AssetId];
  for (const id of types) {
    const validator = compile(id.schema);
    const prefix = id.from(1).slice(0, -1);
    for (const n of [1, 10, MAX_SERIAL]) {
      const value = id.from(n);
      assert.equal(value, `${prefix}${n}`);
      assert.equal(id.parse(value), value);
      assert.ok(validator.check(value));
    }
    for (const n of [0, -1, 0.5, MAX_SERIAL + 1, NaN, Infinity]) {
      assert.throws(() => id.from(n), RangeError);
    }
    const invalid = [
      "",
      "0",
      "01",
      "-1",
      "+1",
      "1.0",
      "1e2",
      "1 ",
      " 1",
      "1\n",
      "1x",
      "1000000000000000",
    ].map((suffix) => `${prefix}${suffix}`);
    for (const raw of [
      1,
      null,
      undefined,
      id.from(1).toUpperCase(),
      ...invalid,
      ...types.filter((other) => id !== other).map((other) => other.from(1)),
    ]) {
      assert.equal(id.is(raw), false, String(raw));
      assert.equal(validator.check(raw), false, String(raw));
      assert.throws(() => id.parse(raw), TypeError);
    }
  }
  const worker: Pick<Static<typeof TicketWorkerSchema>, "id"> = { id: WorkerId.from(MAX_SERIAL) };
  assert.equal(WorkerId.number(worker.id), MAX_SERIAL);
  assert.equal(BackgroundTaskId.number(BackgroundTaskId.from(138)), 138);
});

test("import references retain project scope and have no implicit views", () => {
  for (const projectId of [undefined, project]) {
    const href = projectId ? `eevee:${projectId}/a-17` : "eevee:a-17";
    const ref = parseEeveeRef(href);
    assert.ok(ref?.kind === "asset");
    assert.equal(ref.assetId, "a-17");
    assert.equal(ref.projectId, projectId);
    assert.equal(formatEeveeRef(ref), href);
    for (const suffix of ["/", "#L2", "?diff", "/m-2"])
      assert.equal(parseEeveeRef(href + suffix), undefined);
  }
  for (const address of [
    "eevee:asset/1497fe62-55d2-494e-b9fa-84cf0bad1d32",
    "eevee:a-0",
    "eevee:a-01",
  ])
    assert.equal(parseEeveeRef(address), undefined);
});

test("ticket and worker references round-trip and reject removed report and delivery views", () => {
  for (const scope of ["", `${project}/`]) {
    for (const resource of ["t-1", "w-5"]) {
      const href = `eevee:${scope}${resource}`;
      const ref = parseEeveeRef(href);
      assert.ok(ref?.kind === "ticket" || ref?.kind === "worker");
      assert.equal(ref.projectId, scope ? project : undefined);
      assert.equal(formatEeveeRef(ref), href);
    }
    for (const resource of [
      "",
      "t-0",
      "t-1/",
      "w-1/report",
      "w-1/result",
      "w-1/report/2",
      "w-1/report?",
      "w-1/Report",
      "t-1/report/R-00001",
      "t-1/delivery/23",
      "t-1/delivery/23/item/2",
      "t-1/delivery/01",
      "t-1/delivery/2/item/0",
      "t-1/23",
      "p-abc/t-1",
      "../t-1",
    ]) {
      assert.equal(parseEeveeRef(`eevee:${scope}${resource}`), undefined, resource);
    }
  }
});

test("message links address root or Worker conversations with positive entry IDs", () => {
  const root = { kind: "message", entryId: 27 } as const;
  assert.equal(formatEeveeRef(root), "eevee:m-27");
  assert.deepEqual(parseEeveeRef("eevee:m-27"), root);

  const workerMessage = { kind: "message", workerId: WorkerId.from(3), entryId: 42 } as const;
  assert.equal(formatEeveeRef(workerMessage), "eevee:w-3/m-42");
  assert.deepEqual(parseEeveeRef("eevee:w-3/m-42"), workerMessage);

  const scoped = {
    kind: "message",
    projectId: project,
    workerId: WorkerId.from(3),
    entryId: 7,
  } as const;
  assert.equal(formatEeveeRef(scoped), `eevee:${project}/w-3/m-7`);
  assert.deepEqual(parseEeveeRef(`eevee:${project}/w-3/m-7`), scoped);
  const scopedRoot = { kind: "message", projectId: project, entryId: 7 } as const;
  assert.equal(formatEeveeRef(scopedRoot), `eevee:${project}/m-7`);
  assert.deepEqual(parseEeveeRef(`eevee:${project}/m-7`), scopedRoot);

  for (const resource of [
    "m-0",
    "m-01",
    "m-1/2",
    "m-1x",
    "m-1?x",
    "m-9007199254740992",
    "w-3/m-0",
    "w-3/m-01",
    "w-3/m-1/2",
    "w-3/m-42/extra",
  ])
    assert.equal(parseEeveeRef(`eevee:${resource}`), undefined, resource);
  assert.throws(() => formatEeveeRef({ kind: "message", entryId: 1.2 }), RangeError);
  assert.throws(() => formatEeveeRef({ kind: "message", entryId: 0 }), RangeError);
});

test("a mention must end on a complete Ticket ID", () => {
  const text = "关联@t-17，@t-1x @t-01 @T-1 @t-1-2 @t-1000000000000000 @t-2。";
  assert.deepEqual(
    [...ticketMentions(text)].map((m) => m.ticketId),
    ["t-17", "t-2"],
  );
});

test("plain Markdown links are workspace files, with or without a line", () => {
  for (const [href, ref] of [
    ["src/main.ts", { path: "src/main.ts" }],
    ["./docs/a%20b.md?plain=1#L3-L9", { path: "docs/a b.md", start: 3, end: 9 }],
    ["src\\main.ts:12", { path: "src/main.ts", start: 12 }],
    ["src/main.ts:12-20", { path: "src/main.ts", start: 12, end: 20 }],
    ["src/main.ts:12:5", { path: "src/main.ts", start: 12 }],
    ["README.md#install", { path: "README.md", heading: "install" }],
    ["docs/", { path: "docs" }],
  ] as const) {
    assert.deepEqual(parseEeveeRef(href), { kind: "file", ...ref }, href);
  }
  for (const href of [
    "",
    "#install",
    "?q=1",
    "/etc/hosts",
    "//example.org/a",
    "./",
    "../outside.md",
    "a.md?workspace=ws-2",
    "a.md#L8-L3",
    "https://example.org/a.md",
    "mailto:a@example.org",
    "tel:123",
    "C:/dev/main.ts",
    "javascript:alert(1)",
  ]) {
    assert.equal(parseEeveeRef(href), undefined, href);
  }
});

test("links inside a document resolve from its directory and stay in the workspace", () => {
  const from = "docs/guide/start.md";
  for (const [href, path] of [
    ["next.md", "docs/guide/next.md"],
    ["../api.md", "docs/api.md"],
    ["../../README.md", "README.md"],
    ["/src/main.ts", "src/main.ts"],
    ["a/../b.md", "docs/guide/b.md"],
    ["images/", "docs/guide/images"],
    ["../", "docs"],
  ] as const) {
    assert.equal(parseFileLink(href, from)?.path, path, href);
  }
  assert.deepEqual(parseFileLink("../api.md#%E5%AE%89%E8%A3%85-setup", from), {
    kind: "file",
    path: "docs/api.md",
    heading: "安装-setup",
  });
  for (const href of ["../../../secret.md", "..%2f..%2fsecret.md", "//example.org/a", "#top"]) {
    assert.equal(parseFileLink(href, from), undefined, href);
  }
});

test("explicit file addresses identify one project root and never lose a selector", () => {
  for (const suffix of [
    "file/readme.md",
    "file/readme.md?workspace=ws-1",
    "work",
    "ws-2",
    "ws-02/a",
    "docs/a",
    "work/a#one#two",
    "work/a#one?diff",
    "work//a",
    "work/./a",
    "work/a//b",
    "work/?diff",
    "work/#L1",
    "ws-1/a?workspace=ws-2",
    "ws-1/a?diff&diff",
    "ws-1/a?diff=true",
    "ws-1/a?diff=1",
    "ws-1/a#L1-L0",
    "ws-1/a#L4-L2",
    "work/../b",
    "work/a/%2e%2e/b",
    "work/a/b%2Fc",
    "work/a/b%5Cc",
    "work/a/%00",
    "work/x/C%3A/file",
  ]) {
    for (const scope of ["", `${project}/`])
      assert.equal(parseEeveeRef(`eevee:${scope}${suffix}`), undefined, suffix);
  }
  assert.equal(formatEeveeRef({ kind: "file", workspace: "ws-2", path: "" }), "eevee:ws-2/");
  assert.deepEqual(parseEeveeRef(`eevee:${project}/work/`), {
    kind: "file",
    projectId: project,
    workspace: "work",
    path: "",
  });
  assert.equal(
    formatEeveeRef({
      kind: "file",
      projectId: project,
      workspace: "ws-2",
      path: "src/图表 #%.ts",
      start: 18,
      end: 24,
      diff: true,
    }),
    `eevee:${project}/ws-2/src/%E5%9B%BE%E8%A1%A8%20%23%25.ts?diff#L18-L24`,
  );
  assert.throws(() => formatEeveeRef({ kind: "file", projectId: project, path: "x" }));
});

test("bare file references preserve the workspace and Markdown punctuation", () => {
  for (const ref of [
    { kind: "file", path: "docs/a(b).md", workspace: "ws-2" },
    { kind: "file", path: "d'ir/a'b.ts", workspace: "ws-2" },
    { kind: "file", path: "docs/foo", workspace: "ws-2", heading: "'See (a)'!" },
    { kind: "file", path: "docs/foo", workspace: "ws-2", heading: "L2." },
    { kind: "file", workspace: "work", path: "docs/a!" },
    { kind: "file", workspace: "work", projectId: project, path: "docs/a..." },
  ] as const) {
    const uri = formatEeveeRef(ref);
    const bare = bareEeveeLink(`${uri}.,! next`);
    assert.equal(bare, uri);
    assert.deepEqual(parseEeveeRef(bare), ref);
  }
  assert.equal(formatEeveeRef({ kind: "file", path: "lib/a.b.ts" }), "lib/a.b.ts");
});

test("file references survive formatting", () => {
  for (const ref of [
    { kind: "file", path: "docs/a b#c.md", workspace: "ws-2", start: 2, end: 5, diff: true },
    { kind: "file", path: "", workspace: "ws-2" },
    { kind: "file", path: "文 件#%2F?.ts", workspace: "ws-2" },
    { kind: "file", path: "docs/a.md", heading: "安装 setup" },
    { kind: "file", path: "README.md", start: 7 },
    { kind: "file", workspace: "work", path: "图表.png" },
    { kind: "file", projectId: project, workspace: "ws-3", path: "doc.md", heading: "A #标题" },
  ] as const) {
    assert.deepEqual(parseEeveeRef(formatEeveeRef(ref)), ref);
  }
});
