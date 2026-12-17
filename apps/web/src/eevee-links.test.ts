import assert from "node:assert/strict";
import test from "node:test";
import {
  directWorkspaceImage,
  eeveeFileToQuoteAnchor,
  extractRichBlocks,
  formatFileLineBadge,
  parseEeveeRef,
  resolveWorkspaceImage,
  retainWorkspaceImages,
} from "./eevee-links.ts";
import { renderMarkdown } from "./render-markdown.ts";

test("parses ticket, delivery, artifact and report eevee refs strictly", () => {
  assert.deepEqual(parseEeveeRef("eevee:tk-5fd0c210"), {
    kind: "ticket",
    ticketId: "tk-5fd0c210",
    selection: { kind: "ticket", id: "tk-5fd0c210" },
  });
  assert.deepEqual(parseEeveeRef("eevee:tk-5fd0c210/report/R-00002"), {
    kind: "ticket",
    ticketId: "tk-5fd0c210",
    reportId: "R-00002",
    selection: { kind: "ticket", id: "tk-5fd0c210", resultFocus: { run: 2 } },
  });
  for (const invalid of [
    "eevee:tk-5fd0c210/report/R-00000",
    "eevee:tk-5fd0c210/report/R-12",
    "eevee:tk-5fd0c210/report/R-00002/extra",
    "eevee://tk-5fd0c210/report/R-00002",
  ]) {
    assert.equal(parseEeveeRef(invalid), undefined, invalid);
  }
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
  assert.deepEqual(parseEeveeRef("eevee:file/paper/draft.md?workspace=docs&mode=diff"), {
    kind: "file",
    path: "paper/draft.md",
    workspace: "docs",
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
    "eevee:file/paper.md#other",
    "eevee:file/paper.md?unknown=1",
    "eevee:file/paper.md?diff=no",
  ]) {
    assert.equal(parseEeveeRef(invalid), undefined, invalid);
    assert.doesNotMatch(renderMarkdown(`[bad](${invalid})`), /<button|<a /);
  }
});

test("resolves workspace hints and fast image URLs across POSIX and Windows roots", () => {
  const workspaces = ["C:\\Users\\Asterin\\app", "/srv/work/docs"];
  const byName = parseEeveeRef("eevee:file/paper.md?workspace=docs&diff#L42");
  assert.ok(byName?.kind === "file");
  assert.deepEqual(eeveeFileToQuoteAnchor(byName, workspaces), {
    kind: "file",
    path: "paper.md",
    workspace: "/srv/work/docs",
    start: 42,
    diff: true,
  });

  const byIndex = parseEeveeRef("eevee:file/figs/ber.png?workspace=0");
  assert.ok(byIndex?.kind === "file");
  assert.deepEqual(directWorkspaceImage("proj-1", workspaces, byIndex), {
    url: "/api/projects/proj-1/files/raw?workspace=0&relPath=figs%2Fber.png",
    ref: { ...byIndex, workspace: workspaces[0] },
  });

  const prefixed = parseEeveeRef("eevee:file/docs/figs/ber.png");
  assert.ok(prefixed?.kind === "file");
  assert.equal(directWorkspaceImage("proj-1", workspaces, prefixed), undefined);
});

test("standalone and prose images share the Engine selection and pin the preview with location metadata", async () => {
  const workspaces = ["/work/research", "/work/docs"];
  const href = "eevee:file/docs/fig.png?diff#L2-L7";
  const image = `![图](${href})`;
  const hrefs: string[] = [];
  const segments = extractRichBlocks(
    `${image}\n\nsee ${image} and [link](eevee:file/docs/other.png) and \`${image}\``,
    (url) => hrefs.push(url),
  );
  assert.deepEqual(hrefs, [href, href]);
  assert.equal(segments[0]?.kind, "images");
  const ref = segments[0].items[0]?.ref;
  assert.ok(ref);
  assert.equal(directWorkspaceImage("p", workspaces, ref), undefined);
  for (const file of [
    { workspace: 0, path: "docs/fig.png" },
    { workspace: 1, path: "fig.png" },
  ]) {
    const resolved = await resolveWorkspaceImage("p", workspaces, ref, async (request) => {
      assert.deepEqual(request, { path: "docs/fig.png" });
      return file;
    });
    assert.ok(resolved);
    assert.deepEqual(resolved.ref, {
      kind: "file",
      workspace: workspaces[file.workspace],
      path: file.path,
      start: 2,
      end: 7,
      diff: true,
    });
    assert.equal(
      resolved.url,
      `/api/projects/p/files/raw?workspace=${file.workspace}&relPath=${encodeURIComponent(file.path)}`,
    );
    assert.ok(
      renderMarkdown(`see ${image}`, "en", (url) =>
        url === href ? resolved.url : undefined,
      ).includes(`src="${resolved.url.replace("&", "&amp;")}"`),
    );
  }
  assert.equal(
    await resolveWorkspaceImage("p", workspaces, ref, async () => {
      throw new Error("missing");
    }),
    undefined,
  );
  assert.equal(
    directWorkspaceImage("p", workspaces, { ...ref, workspace: "docs" })?.url,
    "/api/projects/p/files/raw?workspace=1&relPath=docs%2Ffig.png",
  );
  assert.equal(
    directWorkspaceImage("p", ["/work/research"], ref)?.url,
    "/api/projects/p/files/raw?workspace=0&relPath=docs%2Ffig.png",
  );
});

test("settled Router references keep their printed hint until the Engine resolves the entry", async () => {
  const roots = ["/work/docs", "/work/research"];
  const ref = {
    kind: "file",
    path: "fig.png",
    workspace: "0",
    start: 7,
    routerEntryId: 12,
  } as const;
  assert.equal(directWorkspaceImage("p", roots, ref), undefined);
  assert.deepEqual(eeveeFileToQuoteAnchor(ref, roots), ref);
  const image = await resolveWorkspaceImage("p", roots, ref, async (query) => {
    assert.deepEqual(query, { path: "fig.png", workspace: "0", routerEntryId: 12 });
    return { path: "fig.png", workspace: 1 };
  });
  assert.deepEqual(image, {
    url: "/api/projects/p/files/raw?workspace=1&relPath=fig.png",
    ref: { kind: "file", path: "fig.png", workspace: roots[1], start: 7 },
  });
});

test("extractRichBlocks promotes standalone cards and workspace images while keeping inline prose intact", () => {
  const source = [
    "初稿检查完啦，修复了 7 处排版问题。",
    "",
    "[论文修订稿.docx](eevee:file/out/paper.docx)",
    "[论文修订稿.pdf](eevee:file/out/paper.pdf)",
    "",
    "![误码率对比图](eevee:file/figs/ber_compare.png)",
    "",
    "在 10 dB 时，[正文第 4.2 节](eevee:file/paper/draft.md#L142) 与 [simulation_v3.csv](eevee:file/data/simulation_v3.csv#L18) 相差一个数量级，见 [核查报告](eevee:tk-5fd0c210/report/R-00002)。",
    "",
    "[打开预览](http://localhost:5173)",
    "",
    "[论文初稿检查](eevee:tk-5fd0c210)",
  ].join("\n");

  const segments = extractRichBlocks(source);
  assert.deepEqual(
    segments.map((segment) => segment.kind),
    ["markdown", "cards", "images", "markdown", "cards", "cards"],
  );
  assert.equal(segments[1]?.kind, "cards");
  assert.equal(segments[1].items.length, 2);
  assert.equal(segments[2]?.kind, "images");
  assert.equal(segments[2].items[0]?.alt, "误码率对比图");
  assert.equal(segments[4]?.kind, "cards");
  assert.equal(segments[4].items[0]?.kind, "external");
  assert.equal(segments[5]?.kind, "cards");
  assert.equal(segments[5].items[0]?.kind, "eevee");

  const proseHtml = renderMarkdown(segments[3]?.kind === "markdown" ? segments[3].raw : "");
  assert.match(
    proseHtml,
    /class="eevee-file-link" data-eevee-file="eevee:file\/paper\/draft\.md#L142"/,
  );
  assert.match(
    proseHtml,
    /class="ticket-link" data-ticket-link="eevee:tk-5fd0c210\/report\/R-00002"/,
  );
});

test("bare URLs and reference-style definitions stay standard markdown", () => {
  assert.deepEqual(
    extractRichBlocks("https://example.com").map((segment) => segment.kind),
    ["markdown"],
  );
  const refStyle = "[Paper][p]\n\n[p]: eevee:file/paper.pdf";
  assert.deepEqual(
    extractRichBlocks(refStyle).map((segment) => segment.kind),
    ["markdown"],
  );
});

test("retainWorkspaceImages prevents loading flicker across streaming settle and workspace updates without leaking across entries or projects", () => {
  const fig = "eevee:file/fig.png";
  const other = "eevee:file/other.png";
  const missing = "eevee:file/missing.png";
  const loading = "eevee:file/loading.png";
  const resolvedFig = {
    url: "/api/projects/p1/files/raw?workspace=0&relPath=fig.png",
    ref: { kind: "file" as const, workspace: "/ws", path: "fig.png" },
  };
  const resolvedOther = {
    url: "/api/projects/p1/files/raw?workspace=0&relPath=other.png",
    ref: { kind: "file" as const, workspace: "/ws", path: "other.png" },
  };
  const prevSources = new Map([
    [fig, resolvedFig],
    [other, resolvedOther],
    [missing, undefined],
    [loading, null],
  ]);

  const nextPending = new Map<string, typeof resolvedFig | null | undefined>([
    [fig, null],
    [missing, null],
    [loading, null],
  ]);

  const settled = retainWorkspaceImages(
    nextPending,
    { projectId: "p1", routerEntryId: undefined, sources: prevSources },
    { projectId: "p1", routerEntryId: 14 },
  );
  assert.equal(settled.get(fig), resolvedFig);
  assert.equal(settled.has(other), false);
  assert.equal(settled.get(missing), null);
  assert.equal(settled.get(loading), null);

  const refreshed = retainWorkspaceImages(
    new Map([[fig, null]]),
    { projectId: "p1", routerEntryId: 14, sources: prevSources },
    { projectId: "p1", routerEntryId: 14 },
  );
  assert.equal(refreshed.get(fig), resolvedFig);

  const otherEntry = retainWorkspaceImages(
    new Map([[fig, null]]),
    { projectId: "p1", routerEntryId: 14, sources: prevSources },
    { projectId: "p1", routerEntryId: 15 },
  );
  assert.equal(otherEntry.get(fig), null);

  const otherProject = retainWorkspaceImages(
    new Map([[fig, null]]),
    { projectId: "p1", routerEntryId: undefined, sources: prevSources },
    { projectId: "p2", routerEntryId: 14 },
  );
  assert.equal(otherProject.get(fig), null);

  const backToStreaming = retainWorkspaceImages(
    new Map([[fig, null]]),
    { projectId: "p1", routerEntryId: 14, sources: prevSources },
    { projectId: "p1", routerEntryId: undefined },
  );
  assert.equal(backToStreaming.get(fig), null);

  const freshFig = {
    url: "/api/projects/p1/files/raw?workspace=1&relPath=fig.png",
    ref: { kind: "file" as const, workspace: "/ws2", path: "fig.png" },
  };
  const keptFresh = retainWorkspaceImages(
    new Map([[fig, freshFig]]),
    { projectId: "p1", routerEntryId: undefined, sources: prevSources },
    { projectId: "p1", routerEntryId: undefined },
  );
  assert.equal(keptFresh.get(fig), freshFig);
});
