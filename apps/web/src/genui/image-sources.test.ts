import assert from "node:assert/strict";
import { test } from "node:test";
import type { ResolveProjectFileQuery, WorkspaceKey } from "@eevee/protocol";
import { projectB as other, projectA as projectId } from "../test-projects.ts";
import { roots } from "../workspace-fixture.test-helper.ts";
import { createImageSources } from "./image-sources.ts";

const workspaces = roots("/work/app", "/work/docs");
const A = "eevee:file/a.png";
const B = "eevee:file/b.png";
const app = "ws-1",
  docs = "ws-2";
type File = { workspace: WorkspaceKey; path: string };

function engine() {
  const asked: ResolveProjectFileQuery[] = [];
  const answers: ((file: File | undefined) => void)[] = [];
  const resolveFile = (query: ResolveProjectFileQuery) => {
    asked.push(query);
    return new Promise<{ file: File }>((resolve, reject) => {
      answers.push((file) => (file ? resolve({ file }) : reject(new Error("missing"))));
    });
  };
  const answer = async (index: number, file?: File) => {
    answers[index]?.(file);
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { asked, answer, resolveFile };
}

test("single-root images show at once; a finished reply asks which files it was written for", async () => {
  const { asked, answer, resolveFile } = engine();
  const live = createImageSources({ projectId, workspaces: workspaces.slice(0, 1) }, resolveFile);
  live.want(A);
  assert.equal(live.read(A)?.ref.workspace, app);
  assert.equal(asked.length, 0);

  const past = createImageSources({ projectId, workspaces, routerSource: 7 }, resolveFile);
  let changes = 0;
  past.subscribe(() => {
    changes += 1;
  });
  for (let count = 0; count < 3; count += 1) past.want(A);
  assert.equal(past.read(A), null);
  assert.deepEqual(asked, [{ path: "a.png", routerEntryId: 7 }]);
  await answer(0, { workspace: docs, path: "a.png" });
  assert.deepEqual(past.read(A)?.ref, { kind: "file", workspace: docs, path: "a.png" });
  past.want(A);
  assert.deepEqual([changes, asked.length], [1, 1]);
});

test("a streaming image asks about the generation, not today's first workspace", async () => {
  const { asked, answer, resolveFile } = engine();
  const live = createImageSources(
    { projectId, workspaces: workspaces.toReversed(), routerSource: "12.3" },
    resolveFile,
  );
  const link = `${A}?workspace=0`;
  live.want(link);
  assert.equal(live.read(link), null);
  assert.deepEqual(asked, [{ path: "a.png", workspace: "0", routerGeneration: "12.3" }]);
  await answer(0, { workspace: app, path: "a.png" });
  assert.equal(live.read(link)?.ref.workspace, app);
});

test("late answers stay with their own link", async () => {
  const { answer, resolveFile } = engine();
  const sources = createImageSources({ projectId, workspaces, routerSource: 7 }, resolveFile);
  sources.want(A);
  sources.want(B);
  await answer(1, { workspace: app, path: "b.png" });
  assert.deepEqual([sources.read(A), sources.read(B)?.ref.path], [null, "b.png"]);
  await answer(0, { workspace: app, path: "a.png" });
  assert.deepEqual([sources.read(A)?.ref.path, sources.read(B)?.ref.path], ["a.png", "b.png"]);
});

test("a missing file is never replaced by a guess, and is looked for again when shown again", async () => {
  const { asked, answer, resolveFile } = engine();
  const sources = createImageSources({ projectId, workspaces, routerSource: 7 }, resolveFile);
  sources.want(A);
  await answer(0);
  assert.equal(sources.read(A), undefined);
  sources.want(A);
  assert.equal(asked.length, 2);
  await answer(1, { workspace: app, path: "a.png" });
  assert.equal(sources.read(A)?.ref.path, "a.png");
});

test("a block that settles keeps only the images that can be seen, until its own files are known", async () => {
  const { answer, resolveFile } = engine();
  const live = createImageSources({ projectId, workspaces }, resolveFile);
  live.want(A);
  live.want(B);
  await answer(0, { workspace: app, path: "a.png" });
  await answer(1, { workspace: app, path: "b.png" });
  const image = live.read(A);
  assert.ok(image && live.read(B));
  const next = (place: object, before = live) =>
    createImageSources({ projectId, workspaces, routerSource: 7, ...place }, resolveFile, before);
  assert.equal(next({}).read(A), null);

  const hide = live.show(A, image);
  const settled = next({});
  hide();
  assert.equal(next({}).read(A), null);
  assert.deepEqual([settled.read(A), settled.read(B)], [image, null]);
  settled.want(A);
  await answer(2);
  assert.equal(settled.read(A), undefined);

  live.show(A, image);
  assert.equal(next({ projectId: other }).read(A), null);
  assert.equal(next({ workspaces: workspaces.toReversed() }).read(A), null);
  const past = next({});
  past.show(A, image);
  assert.equal(next({ routerSource: 8 }, past).read(A), null);
});

test("multi-root images wait for a unique match in either order", async () => {
  for (const roots of [workspaces, workspaces.toReversed()]) {
    const { asked, answer, resolveFile } = engine();
    const images = createImageSources({ projectId, workspaces: roots }, resolveFile);
    images.want(A);
    assert.equal(images.read(A), null);
    assert.deepEqual(asked, [{ path: "a.png" }]);
    await answer(0);
    assert.equal(images.read(A), undefined);
    images.want(B);
    await answer(1, { workspace: docs, path: "b.png" });
    assert.equal(images.read(B)?.ref.workspace, docs);
  }
});
