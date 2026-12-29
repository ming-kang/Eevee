import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  summarizeTicket,
  type Ticket,
  TicketId,
  type TicketSummary,
  type TicketWorker,
  WorkerId,
} from "@eevee/protocol";
import {
  ticketBodyWithoutTitle,
  ticketDetailView,
  WORKER_ACTIVITY_LABELS,
  workerActivityState,
} from "./board.ts";
import { orderTicketWorkers, ticketWorkerSelection, ticketWorkStats } from "./ticket-reading.ts";

const worker = (serial: number, overrides: Partial<TicketWorker> = {}): TicketWorker => ({
  id: WorkerId.from(serial),
  title: `Part ${serial}`,
  cwd: "C:/repo",
  activity: "idle",
  startedAt: serial * 100,
  ...overrides,
});

const fullTicket = (workers: TicketWorker[], overrides: Partial<Ticket> = {}): Ticket => ({
  id: TicketId.from(7),
  content: "# Fix images\n\nKeep captions and coordinates separate.",
  revision: 1,
  contentUpdatedAt: 15,
  activeTasks: 0,
  failedTasks: 0,
  createdAt: 10,
  updatedAt: 20,
  workers,
  ...overrides,
});

test("detail keeps the live summary running state after full Ticket loads", () => {
  for (const activity of ["queued", "running"] as const) {
    const detail = fullTicket([worker(1, { activity })]);
    const summary = summarizeTicket(detail);
    assert.equal(summary.activity, "running");
    assert.equal(ticketDetailView(summary, undefined, false).state, "running");
    assert.equal(ticketDetailView(summary, detail, false).state, "running");
  }
});

test("detail state follows summary across question, idle and close transitions", () => {
  const detail = fullTicket([worker(1, { activity: "idle" })]);
  const idleSummary = summarizeTicket(detail);
  assert.equal(ticketDetailView(idleSummary, detail, false).state, "open");
  assert.equal(ticketDetailView(idleSummary, detail, true).state, "question");

  const closedSummary: TicketSummary = { ...idleSummary, closedAt: 30 };
  const staleDetail = fullTicket([worker(1, { activity: "running" })]);
  const view = ticketDetailView(closedSummary, staleDetail, true);
  assert.equal(view.state, "closed");
  assert.equal(view.closed, true);
});

test("overview work rows expose workers and original body without duplicate title", () => {
  const withWork = fullTicket([
    worker(1, { activity: "running" }),
    worker(2, { reply: { entryId: 4, summary: "Checked queue copy." } }),
  ]);
  const summary = summarizeTicket(withWork);
  const view = ticketDetailView(summary, withWork, false);
  assert.equal(view.hasWork, true);
  assert.equal(view.workers.length, 2);
  assert.equal(view.body, "Keep captions and coordinates separate.");
  assert.equal(ticketDetailView(summary, undefined, false).hasWork, false);

  const empty = fullTicket([], { content: "# Solo brief\n\nOnly prose, no heading repeat." });
  const solo = ticketDetailView(summarizeTicket(empty), empty, false);
  assert.equal(solo.hasWork, false);
  assert.equal(solo.workers.length, 0);
  assert.equal(solo.body, "Only prose, no heading repeat.");
});

test("ticketBodyWithoutTitle strips only a leading heading that repeats the title", () => {
  assert.equal(
    ticketBodyWithoutTitle("# Title\n\nBody\n\n## Details\n\nMore"),
    "Body\n\n## Details\n\nMore",
  );
  assert.equal(ticketBodyWithoutTitle("\r\n# Title\r\n\r\nLine 1\r\nLine 2"), "Line 1\nLine 2");
  assert.equal(ticketBodyWithoutTitle("# Title\n# Title\nBody"), "# Title\nBody");
  assert.equal(ticketBodyWithoutTitle("# Title"), "");
  assert.equal(
    ticketBodyWithoutTitle("# Other heading\n\nBody", "Title"),
    "# Other heading\n\nBody",
  );
  assert.equal(
    ticketBodyWithoutTitle("Title\n\nFirst paragraph stays.", "Title"),
    "Title\n\nFirst paragraph stays.",
  );
  assert.equal(
    ticketBodyWithoutTitle("Intro line\n# Later section", "Intro line"),
    "Intro line\n# Later section",
  );
});

test("worker failures are visible until closed", () => {
  assert.equal(
    workerActivityState(
      worker(1, { activity: "running", failure: { reason: "rateLimit", detail: "429" } }),
    ),
    "failed",
  );
  assert.equal(
    workerActivityState(
      worker(1, { closedAt: 50, activity: "idle", failure: { reason: "x", detail: "y" } }),
    ),
    "closed",
  );
  assert.equal(WORKER_ACTIVITY_LABELS.replied, "Replied");
});

test("ticket top omits task failure counts and keeps active tasks and Worker failure state", () => {
  const source = readFileSync(new URL("./board-detail.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("./styles/ticket-sheet.css", import.meta.url), "utf8");
  assert.doesNotMatch(source, /unseenFailedTasks|unseenFailures|ticket-task-failed/);
  assert.doesNotMatch(source, /background tasks failed/);
  assert.doesNotMatch(css, /\.ticket-task-failed/);
  assert.match(source, /summary\.activeTasks > 0/);
  assert.match(source, /workStats\.failed > 0 && \(\s*<span [^>]*data-failed/);
});

test("Overview and Workers share a compact header switch and retain separate reading surfaces", () => {
  const source = readFileSync(new URL("./board-detail.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("./styles/ticket-sheet.css", import.meta.url), "utf8");
  const header =
    source.match(/<header className="ticket-sheet-head [^"]+">([\s\S]*?)<\/header>/)?.[1] ?? "";
  assert.match(header, /className="board-detail-title" title=\{tabTitle\}/);
  assert.match(header, /view\.hasWork && \(\s*<TicketTabs\b/);
  assert.match(css, /\.ticket-tabs\s*\{[^}]*inline-flex w-fit/);
  assert.match(
    css,
    /\.ticket-tabs > button\s*\{[^}]*min-h-\[28px\][^}]*pointer-coarse:min-h-\[34px\]/,
  );
  assert.match(source, /role="tablist"/);
  assert.match(source, /t\("Overview"\)/);
  assert.match(source, /t\("has active Workers"\)/);
  assert.match(source, /ArrowLeft/);
  assert.match(source, /ArrowRight/);
  assert.match(source, /<WorkerUsage/);
  assert.equal(source.match(/className="ticket-sheet-scroll scroll"/g)?.length, 2);
  assert.doesNotMatch(source, /ticket-progress-jump|ticket-work-heading/);
});

test("Worker title, ID and profile stay together, separate from status and actions", () => {
  const source = readFileSync(new URL("./ticket-workers.tsx", import.meta.url), "utf8");
  const identity = source.match(/<div className="worker-identity">([\s\S]*?)<\/div>/)?.[1] ?? "";
  const actions =
    source.match(/<div className="worker-toolbar-actions">([\s\S]*?)<\/div>/)?.[1] ?? "";
  assert.match(
    identity,
    /worker-target-picker[\s\S]+worker-name[\s\S]+worker-number">\{workerId\}<\/span>\s*<RunProfile/,
  );
  assert.match(actions, /ticket-status[\s\S]+worker-tasks-button[\s\S]+<ActionMenu/);
  assert.doesNotMatch(source, /Back to reading|Undo2|ReturnToReading/);
});

test("opening a Worker suspends the ticket reader and its interactive Markdown without resetting it", () => {
  const source = readFileSync(new URL("./board-detail.tsx", import.meta.url), "utf8");
  const reader = source.match(
    /<Activity mode=\{singleWorker \? "hidden" : "visible"\}>([\s\S]*?)<\/Activity>/,
  )?.[1];
  assert.ok(reader);
  assert.match(reader, /className="ticket-sheet-scroll scroll"/);
  assert.match(reader, /<Markdown source=\{view.body\} genui="local"/);
  assert.doesNotMatch(reader, /<WorkerDetail/);
  assert.match(
    source,
    /ticket && !inactive && !singleWorker && !showWorkers && \(\s*<SelectionQuote/,
  );
});

test("ticket detail keeps selection quotes and lifecycle actions, not a whole-ticket quote button", () => {
  const source = readFileSync(new URL("./board-detail.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /label: "Copy link"|copyText|webLink|ticketAddress/);
  assert.doesNotMatch(source, /Quote in chat|className="ticket-quote"/);
  for (const kept of [
    'label: "Related conversations"',
    'label: "Mark as read"',
    'label: "Close ticket"',
    'label: "Reopen"',
    'label: "Delete ticket"',
    "<SelectionQuote",
  ]) {
    assert.ok(source.includes(kept), kept);
  }
});

test("ticket detail keeps lifecycle actions simple, revision-aware and honest about close and delete", () => {
  const source = readFileSync(new URL("./board-detail.tsx", import.meta.url), "utf8");
  assert.match(
    source,
    /label: "Reopen"[\s\S]*?label: "Delete ticket"[\s\S]*?label: "Close ticket"/,
  );
  assert.match(source, /api\.openTicket\(projectId, ticket\.id, [a-zA-Z]/);
  assert.match(source, /api\.closeTicket\(projectId, ticket\.id, [a-zA-Z]/);
  assert.match(source, /api\.deleteTicket\(projectId, ticket\.id, [a-zA-Z]/);
  assert.doesNotMatch(source, /<RelativeTime at=\{summary\.updatedAt\} \/>/);
  assert.match(source, /t\("Body updated"\)/);
  assert.match(source, /summary\.contentUpdatedAt/);
  assert.doesNotMatch(source, /<progress/);
  assert.match(source, /summary\.todoProgress\.completed/);
  assert.doesNotMatch(source, /revision_conflict.*revision.*\{.*revision|v\{.*revision/i);
  assert.match(source, /openWorkers\.length > 0 &&/);
  assert.match(source, /pending\.length > 0 &&/);
  assert.match(source, /reopenAttempts\.for\(ticket\.id, ticket\.revision\)/);
  assert.doesNotMatch(source, /cleaning up, running background tasks/);
});

test("ticket detail title wraps naturally by width instead of balancing mid-word breaks", () => {
  const css = readFileSync(new URL("./styles/ticket-sheet.css", import.meta.url), "utf8");
  const rule = css.match(/^ {2}\.ticket-sheet \.board-detail-title\s*\{([^}]*)\}/m)?.[1] ?? "";
  assert.ok(rule);
  assert.doesNotMatch(rule, /text-wrap:\s*balance|wrap-anywhere/);
  assert.match(rule, /overflow-wrap:\s*break-word/);
  assert.match(rule, /line-break:\s*strict/);
  assert.match(rule, /text-wrap:\s*wrap/);
});

test("a displayed Worker reply goes straight to its source, never to an obsolete answer", () => {
  const id = TicketId.from(7);
  const replied = worker(1, { reply: { entryId: 83, summary: "Verified four signs." } });
  const session = { id, workerId: replied.id };
  for (const item of [replied, { ...replied, closedAt: 10 }]) {
    assert.deepEqual(ticketWorkerSelection(id, item), { ...session, entryId: 83 });
  }
  for (const activity of ["running", "queued"] as const) {
    assert.deepEqual(ticketWorkerSelection(id, { ...replied, activity }), session);
  }
  assert.deepEqual(
    ticketWorkerSelection(id, { ...replied, failure: { reason: "Rate limited" } }),
    session,
  );
  assert.deepEqual(ticketWorkerSelection(id, worker(1)), session);
});

test("active and failed Workers lead idle and replied Workers, with closed Workers last", () => {
  const failure = { reason: "rateLimit", detail: "429" };
  const workers = [
    worker(1, { activity: "queued" }),
    worker(2, { failure }),
    worker(3, { activity: "running" }),
    worker(4),
    worker(5, { reply: { entryId: 1, summary: "Done" } }),
    worker(6, { failure, closedAt: 900 }),
    worker(7, { activity: "closed" }),
  ];
  const before = workers.slice();
  assert.deepEqual(
    orderTicketWorkers(workers).map((item) => item.id),
    [3, 2, 1, 5, 4, 7, 6].map((id) => WorkerId.from(id)),
  );
  assert.deepEqual(workers, before);
});

test("work progress stats separate open, running, failed and closed workers", () => {
  const workers = [
    worker(1, { activity: "running" }),
    worker(2, { activity: "queued" }),
    worker(3, { activity: "running", failure: { reason: "rateLimit", detail: "429" } }),
    worker(4, { activity: "idle", reply: { entryId: 1, summary: "Done" } }),
    worker(5, { activity: "idle", closedAt: 60 }),
  ];
  assert.deepEqual(ticketWorkStats(workers), {
    total: 5,
    open: 4,
    active: 2,
    failed: 1,
    closed: 1,
  });
  assert.deepEqual(ticketWorkStats([]), {
    total: 0,
    open: 0,
    active: 0,
    failed: 0,
    closed: 0,
  });
});
