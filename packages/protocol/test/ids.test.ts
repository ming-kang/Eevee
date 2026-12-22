import assert from "node:assert/strict";
import { test } from "node:test";
import { compile, type Static } from "@earendil-works/pi-schema";
import {
  BackgroundTaskId,
  formatEeveeRef,
  MAX_SERIAL,
  ProjectId,
  parseEeveeRef,
  parseFileLink,
  QuestionId,
  TicketId,
  type TicketWorkerSchema,
  TodoId,
  ticketMentions,
  WorkerId,
} from "../src/index.ts";

type WorkerKey = Static<typeof TicketWorkerSchema>["id"];
type Assignable<T, U> = T extends U ? true : false;

test("a Worker key inferred from the wire schema cannot be replaced with another ID or raw input", () => {
  const checks: [
    Assignable<WorkerId, WorkerKey>,
    Assignable<TicketId, WorkerKey>,
    Assignable<string, WorkerKey>,
  ] = [true, false, false];
  assert.deepEqual(checks, [true, false, false]);
});

const project = "p-f47ac10b-58cc-4372-a567-0e02b2c3d479";

test("project IDs require a canonical lowercase v4 UUID with the correct variant", () => {
  const validator = compile(ProjectId.schema);
  assert.equal(ProjectId.parse(project), project);
  assert.ok(validator.check(project));
  for (const invalid of [
    project.toUpperCase(),
    project.replace("p-", "p_"),
    project.replace("4372", "1372"),
    project.replace("a567", "4567"),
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
  const types = [TicketId, QuestionId, TodoId, WorkerId, BackgroundTaskId];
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
  assert.equal(WorkerId.number(WorkerId.from(MAX_SERIAL)), MAX_SERIAL);
  assert.equal(BackgroundTaskId.number(BackgroundTaskId.from(138)), 138);
});

test("resource references round-trip without losing their project or accepting a partial address", () => {
  for (const scope of ["", `${project}/`]) {
    for (const resource of [
      "t-1",
      "w-5",
      "w-5/report",
      "w-5/result",
      "t-1/delivery/23",
      "t-1/delivery/23/item/2",
    ]) {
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
      "w-1/report/2",
      "w-1/report?",
      "w-1/Report",
      "t-1/report/R-00001",
      "t-1/23",
      "t-1/delivery/01",
      "t-1/delivery/2/item/0",
      "t-1/delivery/2/item/1x",
      "p-abc/t-1",
      "../t-1",
    ]) {
      assert.equal(parseEeveeRef(`eevee:${scope}${resource}`), undefined, resource);
    }
  }
  assert.throws(
    () => formatEeveeRef({ kind: "ticket", ticketId: TicketId.from(1), item: 1 }),
    RangeError,
  );
});

test("Router message links use a positive project-local entry ID, never a partial address", () => {
  const ref = { kind: "message", entryId: 27 } as const;
  assert.equal(formatEeveeRef(ref), "eevee:m-27");
  assert.deepEqual(parseEeveeRef("eevee:m-27"), ref);
  for (const resource of [
    "m-0",
    "m-01",
    "m-1/2",
    "m-1x",
    "m-1?x",
    "m-9007199254740992",
    `${project}/m-1`,
  ])
    assert.equal(parseEeveeRef(`eevee:${resource}`), undefined);
  assert.throws(() => formatEeveeRef({ kind: "message", entryId: 1.2 }), RangeError);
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

test("file references survive formatting", () => {
  for (const ref of [
    { kind: "file", path: "docs/a b#c.md", workspace: "My Docs", start: 2, end: 5, diff: true },
    { kind: "file", path: "docs/a.md", heading: "安装 setup" },
    { kind: "file", path: "README.md", start: 7 },
    { kind: "file", path: "图表.png" },
  ] as const) {
    assert.deepEqual(parseEeveeRef(formatEeveeRef(ref)), ref);
  }
});
