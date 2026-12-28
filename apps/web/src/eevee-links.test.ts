import assert from "node:assert/strict";
import test from "node:test";
import { formatEeveeRef, QuestionId, TicketId, WorkerId, type Workspace } from "@eevee/protocol";
import {
  directWorkspaceImage,
  fileQuery,
  formatFileLineBadge,
  type ImagePlace,
  imageLocation,
  parseEeveeRef,
  resolveBoardRef,
  resolveRouterFocus,
  resolveWorkspaceImage,
  retainWorkspaceImages,
} from "./eevee-links.ts";
import { renderMarkdown } from "./render-markdown.ts";
import { segmentMarkdown } from "./segment-markdown.ts";
import { projectA, projectB } from "./test-projects.ts";
import { questionIdFromKey } from "./transcript-position.ts";
import { roots as makeRoots } from "./workspace-fixture.test-helper.ts";

const rawFile = (url: string | undefined) => {
  assert.ok(url);
  const { pathname, searchParams } = new URL(url, "http://localhost");
  assert.equal(pathname, `/api/projects/${projectA}/files/raw`);
  return [searchParams.get("workspace"), searchParams.get("relPath")];
};

test("Router message links render as conversation jumps, not Ticket cards or file links", () => {
  const source = "[Original request](eevee:m-27)";
  const ref = parseEeveeRef("eevee:m-27");
  assert.ok(ref?.kind === "message");
  assert.equal(resolveRouterFocus(ref, undefined), undefined);
  const target = resolveRouterFocus(ref, 9);
  assert.deepEqual(target, { kind: "message", conversationId: 9, key: "27:0" });
  assert.equal(resolveRouterFocus(target, 9), target);
  assert.match(renderMarkdown(source), /data-place-link="eevee:m-27">Original request/);
  assert.doesNotMatch(renderMarkdown("[invalid](eevee:m-0)"), /data-place-link/);
  assert.equal(segmentMarkdown(source, { genui: false })[0]?.kind, "markdown");
});

test("question focus resolves to the question row of the loaded conversation", () => {
  const id = QuestionId.from(4);
  const question = { kind: "question", id } as const;
  assert.equal(resolveRouterFocus(question, undefined), undefined);
  const target = resolveRouterFocus(question, 9);
  assert.deepEqual(target, { kind: "message", conversationId: 9, key: "question:q-4" });
  assert.ok(target);
  assert.equal(questionIdFromKey(target.key), id);
  assert.equal(resolveRouterFocus(target, 9), target);
});

test("absolute links keep the original project even when both projects have t-1 and w-42", async () => {
  const ticketId = TicketId.from(1);
  const workerId = WorkerId.from(42);
  const lookup = async (projectId: typeof projectA, worker: WorkerId) => {
    assert.equal(projectId, projectA);
    assert.equal(worker, workerId);
    return { ticketId };
  };
  const href = formatEeveeRef({ kind: "worker", projectId: projectA, workerId });
  assert.equal(href, `eevee:${projectA}/w-42`);
  const ref = parseEeveeRef(href);
  assert.ok(ref?.kind === "worker");
  assert.deepEqual(await resolveBoardRef(ref, projectB, lookup), {
    projectId: projectA,
    selection: { id: ticketId, workerId },
  });
  await assert.rejects(
    resolveBoardRef(ref, projectB, async (id) => {
      assert.equal(id, projectA);
      throw new Error("gone");
    }),
    /gone/,
  );
  assert.match(renderMarkdown(`[worker](${href})`), new RegExp(`data-place-link="${href}"`));
  assert.equal(segmentMarkdown(`[worker](${href})`, { genui: false })[0]?.kind, "cards");

  const messageHref = formatEeveeRef({
    kind: "message",
    projectId: projectA,
    workerId,
    entryId: 318,
  });
  assert.equal(messageHref, `eevee:${projectA}/w-42/m-318`);
  const messageRef = parseEeveeRef(messageHref);
  assert.ok(messageRef?.kind === "message");
  assert.equal(messageRef.workerId, workerId);
  const resolvedMessage = await resolveBoardRef({ ...messageRef, workerId }, projectB, lookup);
  assert.equal(resolvedMessage.projectId, projectA);
  assert.deepEqual(resolvedMessage.selection, {
    id: ticketId,
    workerId,
    entryId: 318,
  });
});

test("parses ticket and worker eevee refs with board selections and rejects retired paths", () => {
  assert.deepEqual(parseEeveeRef("eevee:t-17"), {
    kind: "ticket",
    ticketId: "t-17",
    selection: { id: "t-17" },
  });
  assert.deepEqual(parseEeveeRef("eevee:w-42"), { kind: "worker", workerId: "w-42" });
  assert.deepEqual(parseEeveeRef(`eevee:${projectA}/m-27`), {
    kind: "message",
    projectId: projectA,
    entryId: 27,
  });
  assert.deepEqual(parseEeveeRef("eevee:w-3/m-42"), {
    kind: "message",
    workerId: "w-3",
    entryId: 42,
  });
  for (const retired of [
    "eevee:w-42/report",
    "eevee:w-42/result",
    "eevee:t-17/delivery/9",
    "eevee:t-17/delivery/9/item/2",
    "eevee:w-1/report/2",
  ])
    assert.equal(parseEeveeRef(retired), undefined, retired);
});

test("parses workspace file, line range, diff and workspace hint refs while blocking traversal", () => {
  assert.deepEqual(parseEeveeRef("eevee:file/paper/draft%20v2.pdf"), {
    kind: "file",
    path: "paper/draft v2.pdf",
  });
  assert.deepEqual(parseEeveeRef("eevee:file/./data/simulation_v3.csv#L18"), {
    kind: "file",
    path: "data/simulation_v3.csv",
    start: 18,
  });
  assert.deepEqual(parseEeveeRef("eevee:file/paper/draft.md#L18-L24"), {
    kind: "file",
    path: "paper/draft.md",
    start: 18,
    end: 24,
  });
  assert.deepEqual(parseEeveeRef("eevee:file/paper/draft.md#L18-24"), {
    kind: "file",
    path: "paper/draft.md",
    start: 18,
    end: 24,
  });
  assert.deepEqual(parseEeveeRef("eevee:file/paper/draft.md?diff#L10"), {
    kind: "file",
    path: "paper/draft.md",
    start: 10,
    diff: true,
  });
  assert.equal(formatFileLineBadge({ kind: "file", path: "a.md", start: 18 }), "L18");
  assert.equal(formatFileLineBadge({ kind: "file", path: "a.md", start: 18, end: 24 }), "L18–24");

  for (const invalid of [
    "eevee:file/",
    "eevee:file/..",
    "eevee:file/a/../b.md",
    "eevee:file/%2e%2e/secret.txt",
    "eevee:file//etc/passwd",
    "eevee:file/C:/Windows/win.ini",
    "eevee://file/paper.md",
    "eevee:file/paper.md#L0",
    "eevee:file/paper.md#L20-L10",
    "eevee:file/paper.md#",
    "eevee:file/paper.md#%E0%A4%A",
    "eevee:file/paper.md?unknown=1",
    "eevee:file/paper.md?diff=no",
  ]) {
    assert.equal(parseEeveeRef(invalid), undefined, invalid);
    assert.doesNotMatch(renderMarkdown(`[bad](${invalid})`), /<button|<a /);
  }
});

test("resolves workspace hints and fast image URLs across POSIX and Windows roots", () => {
  const workspaces = makeRoots("C:\\Users\\Asterin\\app", "/srv/work/docs");
  const byName = parseEeveeRef("eevee:file/paper.md?workspace=docs&diff#L42");
  assert.ok(byName?.kind === "file");
  assert.deepEqual(fileQuery(byName, workspaces), {
    path: "paper.md",
    workspace: "ws-2",
    diff: true,
  });

  const byIndex = parseEeveeRef("eevee:file/figs/ber.png?workspace=0");
  assert.ok(byIndex?.kind === "file");
  const image = directWorkspaceImage(projectA, workspaces, byIndex);
  assert.deepEqual(rawFile(image?.url), ["ws-1", "figs/ber.png"]);
  assert.deepEqual(image?.ref, { ...byIndex, workspace: "ws-1" });

  const prefixed = parseEeveeRef("eevee:file/docs/figs/ber.png");
  assert.ok(prefixed?.kind === "file");
  assert.equal(directWorkspaceImage(projectA, workspaces, prefixed), undefined);
  assert.equal(directWorkspaceImage(projectA, workspaces.slice(1), prefixed), undefined);
});

test("standalone and prose images share the Engine selection and pin the preview with location metadata", async () => {
  const workspaces = makeRoots("/work/research", "/work/docs");
  const href = "eevee:file/docs/fig.png?diff#L2-L7";
  const image = `![图](${href})`;
  const hrefs: string[] = [];
  const segments = segmentMarkdown(
    `${image}\n\nsee ${image} and [link](eevee:file/docs/other.png) and \`${image}\``,
    { genui: false, onImage: (url) => hrefs.push(url) },
  );
  assert.deepEqual(hrefs, [href, href]);
  assert.equal(segments[0]?.kind, "images");
  const ref = segments[0].items[0]?.ref;
  assert.ok(ref);
  assert.equal(directWorkspaceImage(projectA, workspaces, ref), undefined);
  for (const { root, path } of [
    { root: "ws-1", path: "docs/fig.png" },
    { root: "ws-2", path: "fig.png" },
  ] as const) {
    const file = { workspace: root, path };
    const resolved = await resolveWorkspaceImage(projectA, workspaces, ref, async (request) => {
      assert.deepEqual(request, { path: "docs/fig.png" });
      return { file };
    });
    assert.ok(resolved);
    assert.deepEqual(resolved.ref, {
      kind: "file",
      workspace: root,
      path,
      start: 2,
      end: 7,
      diff: true,
    });
    assert.deepEqual(rawFile(resolved.url), [file.workspace, path]);
    assert.ok(
      renderMarkdown(`see ${image}`, "en", (url) =>
        url === href ? resolved.url : undefined,
      ).includes(`src="${resolved.url.replaceAll("&", "&amp;")}"`),
    );
  }
  assert.equal(
    await resolveWorkspaceImage(projectA, workspaces, ref, async () => {
      throw new Error("missing");
    }),
    undefined,
  );
  assert.deepEqual(
    rawFile(directWorkspaceImage(projectA, workspaces, { ...ref, workspace: "docs" })?.url),
    ["ws-2", "docs/fig.png"],
  );
  assert.deepEqual(rawFile(directWorkspaceImage(projectA, workspaces.slice(0, 1), ref)?.url), [
    "ws-1",
    "docs/fig.png",
  ]);
});

test("settled Router references keep their printed hint until the Engine resolves the entry", async () => {
  const roots = makeRoots("/work/docs", "/work/research");
  const ref = {
    kind: "file",
    path: "fig.png",
    workspace: "0",
    start: 7,
    routerSource: 12,
  } as const;
  assert.equal(directWorkspaceImage(projectA, roots, ref), undefined);
  assert.deepEqual(fileQuery(ref, roots), { path: "fig.png", workspace: "0", routerEntryId: 12 });
  const image = await resolveWorkspaceImage(projectA, roots, ref, async (query) => {
    assert.deepEqual(query, { path: "fig.png", workspace: "0", routerEntryId: 12 });
    return { file: { path: "fig.png", workspace: "ws-2" } };
  });
  assert.deepEqual(rawFile(image?.url), ["ws-2", "fig.png"]);
  assert.deepEqual(image?.ref, { kind: "file", path: "fig.png", workspace: "ws-2", start: 7 });
});

test("Router file queries keep private workspace hints out of the URL", () => {
  const workspace = "C:\\Private\\docs";
  const folders = makeRoots(workspace);
  const ref = { path: "fig.png", workspace };
  assert.equal(fileQuery(ref, folders).workspace, "ws-1");
  for (const routerSource of ["12.3", 7]) {
    const query = fileQuery({ ...ref, routerSource }, folders);
    assert.match(query.workspace ?? "", /^hint-[a-z0-9]+$/);
    assert.equal(
      fileQuery({ ...ref, routerSource, workspace: query.workspace }, folders).workspace,
      query.workspace,
    );
  }
});

test("unscoped images never guess a root when folders are reordered", async () => {
  const ref = { kind: "file", path: "fig.png" } as const;
  const roots = makeRoots("/work/app", "/work/docs");
  const url = (workspaces: Workspace[]) => directWorkspaceImage(projectA, workspaces, ref)?.url;
  assert.equal(url(roots), undefined);
  assert.equal(url(roots.toReversed()), undefined);
  const single = url(roots.slice(0, 1));
  assert.ok(single);
  assert.notEqual(single, url(roots.slice(1)));
  assert.doesNotMatch(single, /app|work\/|work%2F/i);
  const asked = await resolveWorkspaceImage(
    projectA,
    roots,
    { ...ref, routerSource: 7 },
    async () => ({ file: { workspace: "ws-1", path: "fig.png" } }),
  );
  assert.equal(asked?.url, single);
});

test("an answer about a folder this page doesn't list yet is no image, not one from another folder", async () => {
  const ref = { kind: "file", path: "fig.png", routerSource: 7 } as const;
  const resolve = (workspaces: Workspace[]) =>
    resolveWorkspaceImage(projectA, workspaces, ref, async () => ({
      file: { workspace: "ws-2", path: "fig.png" },
    }));
  const folders = makeRoots("/work/app", "/work/docs");
  assert.equal(await resolve(folders.slice(0, 1)), undefined);
  for (const workspaces of [folders, folders.toReversed()])
    assert.equal((await resolve(workspaces))?.ref.workspace, "ws-2");
});

test("an image's place names its folder only when there are several", () => {
  const ref = { kind: "file", path: "figs/a.png", workspace: "ws-2" } as const;
  const folders = makeRoots("/work/app", "/work/docs");
  assert.equal(imageLocation(ref, folders), "docs/figs/a.png");
  assert.equal(imageLocation(ref, folders.slice(1)), "figs/a.png");
});

test("images stay while the same reply looks up its files again, and go when the folders, project or entry change", () => {
  const fig = "eevee:file/fig.png";
  const gone = "eevee:file/gone.png";
  const workspaces = makeRoots("/work/app", "/work/docs");
  const live = { projectId: projectA, workspaces };
  const past = { ...live, routerSource: 14 };
  const image = directWorkspaceImage(projectA, workspaces, {
    kind: "file",
    path: "fig.png",
    workspace: "app",
  });
  assert.ok(image);
  const sources = new Map([
    [fig, image],
    [gone, undefined],
    ["eevee:file/other.png", image],
  ]);
  const pending = new Map([
    [fig, null],
    [gone, null],
  ]);
  const settled = retainWorkspaceImages(pending, past, { place: live, sources });
  assert.deepEqual(
    [...settled],
    [
      [fig, image],
      [gone, null],
    ],
  );
  const kept = (now: ImagePlace, before: ImagePlace) =>
    retainWorkspaceImages(pending, now, { place: before, sources }).get(fig) === image;
  assert.ok(kept({ ...past, workspaces: structuredClone(workspaces) }, past));
  const moved = workspaces.map((root) => ({
    ...root,
    path: root.path.replace("/work", "/new"),
    binding: 2,
  }));
  assert.ok(!kept({ ...past, workspaces: moved }, past));
  assert.ok(!kept({ ...past, routerSource: 15 }, past));
  assert.ok(!kept(live, past));
  assert.ok(!kept({ ...past, projectId: projectB }, live));
  assert.ok(kept({ ...past, workspaces: workspaces.toReversed() }, past));
  assert.ok(!kept({ ...past, workspaces: workspaces.toReversed() }, live));
  for (const before of [live, past])
    assert.ok(!kept({ ...past, workspaces: workspaces.slice(0, -1) }, before));

  const fresh = directWorkspaceImage(projectA, workspaces, {
    kind: "file",
    path: "fig.png",
    workspace: "docs",
  });
  const next = retainWorkspaceImages(new Map([[fig, fresh]]), live, { place: live, sources });
  assert.equal(next.get(fig), fresh);
});

test("Invalid links stay inert and non-file images never resolve as files", () => {
  const href = "eevee:m-27";
  for (const invalid of ["eevee:m-0", "eevee:m-01", `${href}/extra`, "eevee:unknown"]) {
    assert.equal(parseEeveeRef(invalid), undefined);
    assert.doesNotMatch(renderMarkdown(`[invalid](${invalid})`), /<button|<a /);
  }
  const images = `![message](${href}) ![unsupported](eevee:unknown)`;
  const unexpected = () => assert.fail("unexpected image resolution");
  assert.equal(segmentMarkdown(images, { genui: false, onImage: unexpected })[0]?.kind, "markdown");
  assert.doesNotMatch(renderMarkdown(images, "en", unexpected), /<img/);
});
