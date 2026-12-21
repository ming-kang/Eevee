import assert from "node:assert/strict";
import test from "node:test";
import { formatEeveeRef, QuestionId, TicketId, WorkerId } from "@eevee/protocol";
import {
  directWorkspaceImage,
  eeveeFileToQuoteAnchor,
  extractRichBlocks,
  formatFileLineBadge,
  parseEeveeRef,
  resolveBoardRef,
  resolveRouterFocus,
  resolveWorkspaceImage,
  retainWorkspaceImages,
} from "./eevee-links.ts";
import { createReadingHistory } from "./navigation-core.ts";
import { renderMarkdown } from "./render-markdown.ts";
import { projectA, projectB } from "./test-projects.ts";
import { questionIdFromKey } from "./transcript-position.ts";

test("Router message links render as conversation jumps, not Ticket cards or file links", () => {
  const source = "[Original request](eevee:m-27)";
  const ref = parseEeveeRef("eevee:m-27");
  assert.ok(ref?.kind === "message");
  assert.equal(resolveRouterFocus(ref, undefined), undefined);
  const target = resolveRouterFocus(ref, 9);
  assert.deepEqual(target, { kind: "message", conversationId: 9, key: "27:0" });
  assert.equal(resolveRouterFocus(target, 9), target);
  assert.match(renderMarkdown(source), /data-message-link="eevee:m-27">Original request/);
  assert.doesNotMatch(renderMarkdown("[invalid](eevee:m-0)"), /data-message-link/);
  assert.equal(extractRichBlocks(source)[0]?.kind, "markdown");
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
  for (const view of [undefined, "report", "result"] as const) {
    const href = formatEeveeRef({ kind: "worker", projectId: projectA, workerId, view });
    const ref = parseEeveeRef(href);
    assert.ok(ref?.kind === "worker");
    assert.deepEqual(await resolveBoardRef(ref, projectB, lookup), {
      projectId: projectA,
      selection: {
        id: ticketId,
        ...(view ? { resultFocus: { workerId, view } } : { panel: { kind: "run", workerId } }),
      },
    });
    await assert.rejects(
      resolveBoardRef(ref, projectB, async (id) => {
        assert.equal(id, projectA);
        throw new Error("gone");
      }),
      /gone/,
    );
    assert.match(renderMarkdown(`[worker](${href})`), new RegExp(`data-ticket-link="${href}"`));
    assert.equal(extractRichBlocks(`[worker](${href})`)[0]?.kind, "cards");
  }
  const ref = parseEeveeRef(`eevee:${projectA}/t-1/delivery/23/item/2`);
  assert.ok(ref?.kind === "ticket");
  assert.deepEqual(await resolveBoardRef(ref, projectB, async () => assert.fail()), {
    projectId: projectA,
    selection: { id: ticketId, delivery: { revision: 23, item: 2 } },
  });
});

test("a late Worker lookup cannot replace newer navigation", async () => {
  const history = createReadingHistory({ tab: "board", expanded: false, surface: "inspector" });
  const current = history.pending();
  const request = Promise.withResolvers<{ ticketId: TicketId }>();
  const ref = parseEeveeRef("eevee:w-42/result");
  assert.ok(ref?.kind === "worker");
  const pending = resolveBoardRef(ref, projectA, (id) => {
    assert.equal(id, projectA);
    return request.promise;
  });
  history.go({ selection: { id: TicketId.from(2) } }, "push");
  request.resolve({ ticketId: TicketId.from(1) });
  assert.equal((await pending).projectId, projectA);
  assert.equal(current(), false);
});

test("parses ticket, delivery, artifact and report eevee refs strictly", () => {
  assert.deepEqual(parseEeveeRef("eevee:t-17"), {
    kind: "ticket",
    ticketId: "t-17",
    selection: { id: "t-17" },
  });
  assert.deepEqual(parseEeveeRef("eevee:w-42/report"), {
    kind: "worker",
    workerId: "w-42",
    view: "report",
  });
  for (const invalid of [
    "eevee:tk-5fd0c210",
    "eevee:w-1/report/2",
    "eevee:t-1/result",
    "eevee:w-01",
    "eevee:w-42/delivery/23",
    "eevee:t-1/delivery/23/item/w-42",
    "eevee:t-17/report/R-00000",
    "eevee:t-17/report/R-12",
    "eevee:t-17/report/R-00002/extra",
    "eevee://t-17/report/R-00002",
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
  assert.deepEqual(directWorkspaceImage(projectA, workspaces, byIndex), {
    url: `/api/v2/projects/${projectA}/files/raw?workspace=0&relPath=figs%2Fber.png`,
    ref: { ...byIndex, workspace: workspaces[0] },
  });

  const prefixed = parseEeveeRef("eevee:file/docs/figs/ber.png");
  assert.ok(prefixed?.kind === "file");
  assert.equal(directWorkspaceImage(projectA, workspaces, prefixed), undefined);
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
  assert.equal(directWorkspaceImage(projectA, workspaces, ref), undefined);
  for (const file of [
    { workspace: 0, path: "docs/fig.png" },
    { workspace: 1, path: "fig.png" },
  ]) {
    const resolved = await resolveWorkspaceImage(projectA, workspaces, ref, async (request) => {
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
      `/api/v2/projects/${projectA}/files/raw?workspace=${file.workspace}&relPath=${encodeURIComponent(file.path)}`,
    );
    assert.ok(
      renderMarkdown(`see ${image}`, "en", (url) =>
        url === href ? resolved.url : undefined,
      ).includes(`src="${resolved.url.replace("&", "&amp;")}"`),
    );
  }
  assert.equal(
    await resolveWorkspaceImage(projectA, workspaces, ref, async () => {
      throw new Error("missing");
    }),
    undefined,
  );
  assert.equal(
    directWorkspaceImage(projectA, workspaces, { ...ref, workspace: "docs" })?.url,
    `/api/v2/projects/${projectA}/files/raw?workspace=1&relPath=docs%2Ffig.png`,
  );
  assert.equal(
    directWorkspaceImage(projectA, ["/work/research"], ref)?.url,
    `/api/v2/projects/${projectA}/files/raw?workspace=0&relPath=docs%2Ffig.png`,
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
  assert.equal(directWorkspaceImage(projectA, roots, ref), undefined);
  assert.deepEqual(eeveeFileToQuoteAnchor(ref, roots), ref);
  const image = await resolveWorkspaceImage(projectA, roots, ref, async (query) => {
    assert.deepEqual(query, { path: "fig.png", workspace: "0", routerEntryId: 12 });
    return { path: "fig.png", workspace: 1 };
  });
  assert.deepEqual(image, {
    url: `/api/v2/projects/${projectA}/files/raw?workspace=1&relPath=fig.png`,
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
    "在 10 dB 时，[正文第 4.2 节](eevee:file/paper/draft.md#L142) 与 [simulation_v3.csv](eevee:file/data/simulation_v3.csv#L18) 相差一个数量级，见 [核查报告](eevee:w-42/report)。",
    "",
    "[打开预览](http://localhost:5173)",
    "",
    "[论文初稿检查](eevee:t-17)",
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
  assert.match(proseHtml, /class="ticket-link" data-ticket-link="eevee:w-42\/report"/);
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
    url: `/api/v2/projects/${projectA}/files/raw?workspace=0&relPath=fig.png`,
    ref: { kind: "file" as const, workspace: "/ws", path: "fig.png" },
  };
  const resolvedOther = {
    url: `/api/v2/projects/${projectA}/files/raw?workspace=0&relPath=other.png`,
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
    { projectId: projectA, routerEntryId: undefined, sources: prevSources },
    { projectId: projectA, routerEntryId: 14 },
  );
  assert.equal(settled.get(fig), resolvedFig);
  assert.equal(settled.has(other), false);
  assert.equal(settled.get(missing), null);
  assert.equal(settled.get(loading), null);

  const refreshed = retainWorkspaceImages(
    new Map([[fig, null]]),
    { projectId: projectA, routerEntryId: 14, sources: prevSources },
    { projectId: projectA, routerEntryId: 14 },
  );
  assert.equal(refreshed.get(fig), resolvedFig);

  const otherEntry = retainWorkspaceImages(
    new Map([[fig, null]]),
    { projectId: projectA, routerEntryId: 14, sources: prevSources },
    { projectId: projectA, routerEntryId: 15 },
  );
  assert.equal(otherEntry.get(fig), null);

  const otherProject = retainWorkspaceImages(
    new Map([[fig, null]]),
    { projectId: projectA, routerEntryId: undefined, sources: prevSources },
    { projectId: projectB, routerEntryId: 14 },
  );
  assert.equal(otherProject.get(fig), null);

  const backToStreaming = retainWorkspaceImages(
    new Map([[fig, null]]),
    { projectId: projectA, routerEntryId: 14, sources: prevSources },
    { projectId: projectA, routerEntryId: undefined },
  );
  assert.equal(backToStreaming.get(fig), null);

  const freshFig = {
    url: `/api/v2/projects/${projectA}/files/raw?workspace=1&relPath=fig.png`,
    ref: { kind: "file" as const, workspace: "/ws2", path: "fig.png" },
  };
  const keptFresh = retainWorkspaceImages(
    new Map([[fig, freshFig]]),
    { projectId: projectA, routerEntryId: undefined, sources: prevSources },
    { projectId: projectA, routerEntryId: undefined },
  );
  assert.equal(keptFresh.get(fig), freshFig);
});

test("Invalid links stay inert and non-file images never resolve as files", () => {
  const href = "eevee:m-27";
  for (const invalid of [
    "eevee:m-0",
    "eevee:m-01",
    `${href}/extra`,
    `eevee:${projectA}/m-27`,
    "eevee:unknown",
  ]) {
    assert.equal(parseEeveeRef(invalid), undefined);
    assert.doesNotMatch(renderMarkdown(`[invalid](${invalid})`), /<button|<a /);
  }
  const images = `![message](${href}) ![unsupported](eevee:unknown)`;
  const unexpected = () => assert.fail("unexpected image resolution");
  assert.equal(extractRichBlocks(images, unexpected)[0]?.kind, "markdown");
  assert.doesNotMatch(renderMarkdown(images, "en", unexpected), /<img/);
});
