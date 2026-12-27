import assert from "node:assert/strict";
import test from "node:test";
import { BackgroundTaskId, QuestionId, TicketId, WorkerId, workspaceKey } from "@eevee/protocol";
import {
  addressOf,
  formatAddress,
  hintedWorkspace,
  parseAddress,
  placeSubject,
  projectAddress,
  projectSlug,
  quoteWebLinks,
  ticketAddress,
  webLink,
  workspaceHint,
} from "./address.ts";
import { type Place, START, ticketPlace } from "./place.ts";
import { projectA, projectB } from "./test-projects.ts";

const project = projectSlug(projectA);
const id = TicketId.from(17);
const workerId = WorkerId.from(42);
const board: Place = { ...START, center: "board" };

test("the page is named after the open Ticket or file", () => {
  const tickets = [{ id, title: "Export" }];
  assert.equal(placeSubject(ticketPlace({ id, tab: "workers", workerId }), tickets), "Export");
  assert.equal(placeSubject(ticketPlace({ id }), []), id);
  assert.equal(placeSubject(board, tickets), undefined);
  const file: Place = { ...START, center: "document", file: { path: "docs/export.md" } };
  assert.equal(placeSubject(file, tickets), "export.md");
  assert.equal(placeSubject({ ...ticketPlace({ id }), surface: "chat" }, tickets), undefined);
});

test("every main place has a short address that leads back to it", () => {
  const files: Place = { ...START, center: "document" };
  const places: readonly (readonly [string, Place])[] = [
    ["", START],
    ["/m-27", { ...START, surface: "chat", message: { kind: "message", entryId: 27 } }],
    ["/q-4", { ...START, surface: "chat", message: { kind: "question", id: QuestionId.from(4) } }],
    ["/chat", { ...START, surface: "chat" }],
    ["/w-42", { ...START, worker: { workerId } }],
    ["/t-17", { ...board, selection: { id } }],
    ["/t-17/workers", { ...board, selection: { id, tab: "workers" } }],
    ["/t-17/w-42", { ...board, selection: { id, tab: "workers", workerId } }],
    [
      "/t-17/w-42/task-5",
      { ...board, selection: { id, tab: "workers", workerId, taskId: BackgroundTaskId.from(5) } },
    ],
    ["/t-17/w-42/m-318", { ...board, selection: { id, tab: "workers", workerId, entryId: 318 } }],
    ["/files", files],
    ["/files/docs/export.md", { ...files, file: { path: "docs/export.md" } }],
    [
      "/files/docs/export.md?at=%E5%AE%89%E8%A3%85",
      { ...files, file: { path: "docs/export.md", heading: "安装" } },
    ],
    [
      "/files/%E6%96%87%E6%A1%A3/a%20%23b.ts?in=notes&lines=3-9&diff",
      {
        ...files,
        file: { path: "文档/a #b.ts", workspace: "notes", start: 3, end: 9, diff: true },
      },
    ],
  ];
  for (const [path, place] of places) {
    const address = `#/${project}${path}`;
    assert.equal(formatAddress(project, place), address);
    assert.deepEqual(parseAddress(address), { project, place });
  }
  assert.deepEqual(ticketPlace({ id, tab: "workers", workerId }), {
    center: "board",
    surface: "center",
    selection: { id, tab: "workers", workerId },
  });
  assert.equal(parseAddress(`#/${projectA}/t-17`).project, project);
});

test("the address follows what the reader is looking at", () => {
  const beside: Place = { ...board, selection: { id } };
  assert.deepEqual(parseAddress(`#/${project}/board`), { project, place: START });
  assert.equal(formatAddress(project, beside), `#/${project}/t-17`);
  assert.equal(formatAddress(project, { ...beside, surface: "chat" }), `#/${project}/chat`);
  const message = { kind: "message", conversationId: 9, key: "27:0" } as const;
  assert.equal(formatAddress(project, { ...START, message }), `#/${project}/m-27`);
  assert.equal(
    formatAddress(project, { ...START, message: { ...message, key: "question:q-4" } }),
    `#/${project}/q-4`,
  );
  assert.equal(formatAddress(undefined, beside), "");
});

test("addresses that lead nowhere are reported and keep the project when it is known", () => {
  for (const path of [
    "t-0",
    "t-17/unknown",
    "t-17/timeline",
    "t-17/workers/extra",
    "t-17/delivery",
    "t-17/delivery/9",
    "t-17/delivery/9/item/2",
    "t-17/w-42/report",
    "t-17/w-42/result",
    "t-17/w-42/result/extra",
    "t-17/w-42/m-0",
    "w-42/report",
    "w-42/result",
    "files/../secret",
    "files/a%2Fb",
    "files/%E0%A4%A",
    "board/extra",
    "m-0",
  ])
    assert.deepEqual(parseAddress(`#/${project}/${path}`), { project, place: START, lost: true });
  assert.deepEqual(parseAddress("#/something"), { place: START, lost: true });
  assert.deepEqual(parseAddress(""), { place: START });
  assert.deepEqual(parseAddress("#/"), { place: START });
  assert.deepEqual(parseAddress("#section"), { place: START });
});

test("workspaces are named only when there are several, never by absolute path", () => {
  const roots = ["C:\\work\\notes", "/srv/site", "/other/site"];
  assert.equal(workspaceHint(["/srv/site"], "/srv/site"), undefined);
  assert.deepEqual(
    roots.map((root) => workspaceHint(roots, root)),
    ["notes", workspaceKey("/srv/site"), workspaceKey("/other/site")],
  );
  const file = { kind: "file", path: "a.md", workspace: roots[0] } as const;
  assert.equal(addressOf(file, projectA, roots), `#/${project}/files/a.md?in=notes`);
  assert.equal(addressOf(file, projectA, ["/gone"]), `#/${project}/files/a.md`);
  assert.equal(
    formatAddress(project, {
      ...START,
      center: "document",
      folder: { path: "docs", workspace: "ws-site", key: "ws-site" },
    }),
    `#/${project}/files/docs?in=ws-site`,
  );
});

test("references open as links in their own project", () => {
  const other = projectSlug(projectB);
  assert.equal(
    addressOf({ kind: "ticket", projectId: projectB, ticketId: id }, projectA),
    `#/${other}/t-17`,
  );
  assert.equal(addressOf({ kind: "worker", workerId }, projectA), `#/${project}/w-42`);
  assert.equal(addressOf({ kind: "message", entryId: 27 }, projectA), `#/${project}/m-27`);
  assert.equal(
    addressOf({ kind: "message", workerId, entryId: 27 }, projectA),
    `#/${project}/w-42/m-27`,
  );
  const parsed = parseAddress(`#/${project}/w-42/m-27`);
  assert.deepEqual(parsed.place.worker, { workerId, entryId: 27 });
  assert.equal(formatAddress(project, parsed.place), `#/${project}/w-42/m-27`);
  assert.equal(projectAddress(projectB), `#/${other}`);
});

test("a copied link pasted into the conversation becomes a reference the Router can read", () => {
  const link = (address: string) =>
    webLink(address, { origin: "http://127.0.0.1:13300", pathname: "/" });
  const projects = [{ id: projectA }, { id: projectB }];
  const quote = (address: string) => quoteWebLinks(link(address), projectA, projects);
  assert.equal(quote(ticketAddress(projectA, { id })), "eevee:t-17");
  assert.equal(quote(ticketAddress(projectB, { id })), `eevee:${projectB}/t-17`);
  assert.equal(quote(ticketAddress(projectA, { id, tab: "workers" })), "eevee:t-17");
  assert.equal(quote(ticketAddress(projectA, { id, tab: "workers", workerId })), "eevee:w-42");
  assert.equal(
    quote(ticketAddress(projectA, { id, tab: "workers", workerId, entryId: 318 })),
    "eevee:w-42/m-318",
  );
  assert.equal(quote(`#/${project}/m-27`), "eevee:m-27");
  assert.equal(quote(`#/${project}/w-42/m-27`), "eevee:w-42/m-27");
  assert.equal(
    quote(`#/${project}/files/a%20b.md?in=notes&lines=3-9`),
    "eevee:file/a%20b.md?workspace=notes#L3-L9",
  );
  const text = `看一下 (${link(`#/${project}/t-17`)})，${link(`#/${project}/w-42`)}。还有 https://example.com/#/p-1/x`;
  assert.equal(
    quoteWebLinks(text, projectA, projects),
    "看一下 (eevee:t-17)，eevee:w-42。还有 https://example.com/#/p-1/x",
  );
  for (const kept of ["#/p-99999999/t-17", `#/${project}/nowhere`, `#/${project}`])
    assert.equal(quote(kept), link(kept));
});

test("an address keeps naming the same folder however the workspaces are ordered", () => {
  const roots = ["/x/docs", "/y/docs", "/srv/site"];
  for (const root of roots) {
    const hint = workspaceHint(roots, root);
    assert.equal(hintedWorkspace(roots.toReversed(), hint), root);
  }
  assert.equal(hintedWorkspace(roots, "site"), "/srv/site");
  assert.equal(hintedWorkspace(roots, "docs"), undefined);
  assert.equal(hintedWorkspace(roots, undefined), "/x/docs");
});
