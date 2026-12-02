import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  InboxItem,
  ProjectActivitySummary,
  ProjectId,
  ProjectState,
  ProjectSummary,
  TicketId,
  TicketView,
} from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import {
  formatTaskError,
  isLogUnavailableError,
} from "../src/components/workbench/useTicketTaskOutput.ts";
import { translateFor } from "../src/lib/i18n.ts";
import {
  LAST_PROJECT_STORAGE_KEY,
  parseRoute,
  readLastProjectId,
  resolveFallbackProjectId,
  routeToPath,
  writeLastProjectId,
} from "../src/lib/router.ts";
import { buildWorkbenchPaletteItems } from "../src/lib/workbench-palette.ts";
import {
  applyProjectStateVersionGuard,
  applyProjectSummariesEvent,
  clearInspectedTicket,
  closeInspector,
  countInboxKinds,
  filterInboxItemsByKind,
  filterSwitcherProjects,
  INITIAL_INSPECTOR_STATE,
  inspectTicketInPanel,
  partitionInboxItems,
  reconcileInspectorWithTickets,
  setInspectorTab,
  sortTicketsByPriority,
  summarizeOtherProjectsActivity,
  syncInspectorWithRoute,
  toggleInspector,
} from "../src/lib/workbench-state.ts";

function makeTicketView(overrides: {
  id: TicketId;
  title?: string;
  status: TicketView["ticket"]["status"];
  displayStatus: TicketView["displayStatus"];
  activity?: TicketView["activity"];
  updatedAt?: number;
  closedAt?: number;
  pendingInboxCount?: number;
}): TicketView {
  return {
    ticket: {
      id: overrides.id,
      title: overrides.title ?? overrides.id,
      body: "",
      todos: [],
      status: overrides.status,
      revision: 1,
      createdAt: overrides.updatedAt ?? 100,
      updatedAt: overrides.updatedAt ?? 100,
      ...(overrides.closedAt !== undefined ? { closedAt: overrides.closedAt } : {}),
    },
    displayStatus: overrides.displayStatus,
    ...(overrides.activity !== undefined ? { activity: overrides.activity } : {}),
    activeTaskCount: 0,
    tasks: [],
    pendingInboxCount: overrides.pendingInboxCount ?? 0,
  };
}

test("parseRoute and routeToPath handle 3-entry project routes, settings, and root", () => {
  assert.deepEqual(parseRoute("/"), { name: "root" });
  assert.deepEqual(parseRoute("/projects/p1"), {
    name: "project",
    projectId: "p1",
    section: { kind: "router" },
  });
  assert.deepEqual(parseRoute("/projects/p1/router"), {
    name: "project",
    projectId: "p1",
    section: { kind: "router" },
  });
  assert.deepEqual(parseRoute("/projects/p1/inbox"), {
    name: "project",
    projectId: "p1",
    section: { kind: "inbox" },
  });
  assert.deepEqual(parseRoute("/projects/p1/tickets/ticket-abc123"), {
    name: "project",
    projectId: "p1",
    section: { kind: "ticket", ticketId: "ticket-abc123" },
  });
  assert.deepEqual(parseRoute("/projects/p1/memory"), {
    name: "project",
    projectId: "p1",
    section: { kind: "memory" },
  });
  assert.deepEqual(parseRoute("/projects/p1/usage"), {
    name: "project",
    projectId: "p1",
    section: { kind: "usage" },
  });
  assert.deepEqual(parseRoute("/settings/providers"), {
    name: "settings",
    section: "providers",
  });
  assert.deepEqual(parseRoute("/settings/unknown"), {
    name: "settings",
    section: "general",
  });
  assert.deepEqual(parseRoute("/", "#/projects/p2/inbox"), {
    name: "project",
    projectId: "p2",
    section: { kind: "inbox" },
  });

  assert.equal(routeToPath({ name: "root" }), "/");
  assert.equal(
    routeToPath({
      name: "project",
      projectId: "p1" as ProjectId,
      section: { kind: "ticket", ticketId: "ticket-abc123" as TicketId },
    }),
    "/projects/p1/tickets/ticket-abc123",
  );
  assert.equal(routeToPath({ name: "settings", section: "system" }), "/settings/system");
});

test("lastProjectId persistence and fallback selection work cleanly", () => {
  const map = new Map<string, string>();
  const store = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => map.set(k, v),
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
  writeLastProjectId("p2" as ProjectId, store);
  assert.equal(map.get(LAST_PROJECT_STORAGE_KEY), "p2");
  assert.equal(readLastProjectId(store), "p2");

  const projects = [{ id: "p1" as ProjectId }, { id: "p2" as ProjectId }];
  assert.equal(resolveFallbackProjectId(projects, "p2" as ProjectId), "p2");
  assert.equal(resolveFallbackProjectId(projects, "gone" as ProjectId), "p1");
  assert.equal(resolveFallbackProjectId([], "p2" as ProjectId), undefined);
});

test("Right Inspector state is independent of Center Stage and reconciles deletions", () => {
  const routerRoute = parseRoute("/projects/p1/router");
  const ticketRoute = parseRoute("/projects/p1/tickets/ticket-aaa111");

  let inspector = inspectTicketInPanel(
    INITIAL_INSPECTOR_STATE,
    "ticket-bbb222" as TicketId,
    "spec",
  );
  assert.equal(inspector.open, true);
  assert.equal(inspector.ticketId, "ticket-bbb222");

  // Staying on router preserves inspected ticket
  inspector = syncInspectorWithRoute(inspector, routerRoute);
  assert.equal(inspector.ticketId, "ticket-bbb222");

  // Navigating directly to a ticket syncs inspected ticket to it
  inspector = syncInspectorWithRoute(inspector, ticketRoute);
  assert.equal(inspector.ticketId, "ticket-aaa111");

  // Toggle closes and reopens using fallback ticket if needed
  inspector = closeInspector(inspector);
  assert.equal(inspector.open, false);
  inspector = toggleInspector(inspector, "ticket-ccc333" as TicketId);
  assert.equal(inspector.open, true);
  assert.equal(inspector.ticketId, "ticket-aaa111");

  // Supports switching to ticket inline inbox tab and returning to project overview
  inspector = setInspectorTab(inspector, "inbox");
  assert.equal(inspector.tab, "inbox");
  inspector = clearInspectedTicket(inspector);
  assert.equal(inspector.ticketId, null);
  assert.equal(inspector.open, true);

  // Reconcile clears ticketId when deleted from project
  inspector = inspectTicketInPanel(inspector, "ticket-ddd444" as TicketId, "tasks");
  inspector = reconcileInspectorWithTickets(inspector, []);
  assert.equal(inspector.ticketId, null);
});

test("sortTicketsByPriority orders needs_you -> active -> draft -> done -> cancelled", () => {
  const sorted = sortTicketsByPriority([
    makeTicketView({
      id: "ticket-000001",
      status: "cancelled",
      displayStatus: "cancelled",
      updatedAt: 900,
    }),
    makeTicketView({
      id: "ticket-000002",
      status: "done",
      displayStatus: "done",
      closedAt: 800,
    }),
    makeTicketView({
      id: "ticket-000003",
      status: "draft",
      displayStatus: "draft",
      updatedAt: 700,
    }),
    makeTicketView({
      id: "ticket-000004",
      status: "open",
      displayStatus: "active",
      activity: "idle",
      updatedAt: 600,
    }),
    makeTicketView({
      id: "ticket-000005",
      status: "open",
      displayStatus: "active",
      activity: "running",
      updatedAt: 500,
    }),
    makeTicketView({
      id: "ticket-000006",
      status: "open",
      displayStatus: "needs_you",
      activity: "idle",
      updatedAt: 400,
      pendingInboxCount: 1,
    }),
  ]);

  assert.deepEqual(
    sorted.map((item) => item.ticket.id),
    [
      "ticket-000006",
      "ticket-000005",
      "ticket-000004",
      "ticket-000003",
      "ticket-000002",
      "ticket-000001",
    ],
  );
});

test("partitionInboxItems separates pending from resolved items newest first", () => {
  const items: InboxItem[] = [
    {
      id: "inb-1",
      kind: "question",
      status: "pending",
      payload: { kind: "question", items: [{ question: "A?" }] },
      createdAt: 100,
      updatedAt: 100,
    },
    {
      id: "inb-2",
      kind: "review",
      status: "answered",
      payload: { kind: "review", summary: "Done", response: "LGTM" },
      createdAt: 150,
      updatedAt: 200,
    },
    {
      id: "inb-3",
      kind: "failure",
      status: "pending",
      payload: { kind: "failure", message: "Oops" },
      createdAt: 250,
      updatedAt: 250,
    },
  ];
  const { pending, resolved } = partitionInboxItems(items);
  assert.deepEqual(
    pending.map((i) => i.id),
    ["inb-3", "inb-1"],
  );
  assert.deepEqual(
    resolved.map((i) => i.id),
    ["inb-2"],
  );

  const counts = countInboxKinds(pending);
  assert.deepEqual(counts, { question: 1, review: 0, failure: 1, distinctKinds: 2 });
  assert.deepEqual(
    filterInboxItemsByKind(pending, "all").map((i) => i.id),
    ["inb-3", "inb-1"],
  );
  assert.deepEqual(
    filterInboxItemsByKind(pending, "question").map((i) => i.id),
    ["inb-1"],
  );
  assert.deepEqual(
    filterInboxItemsByKind(pending, "failure").map((i) => i.id),
    ["inb-3"],
  );
  assert.deepEqual(filterInboxItemsByKind(pending, "review"), []);
});

test("applyProjectSummariesEvent and applyProjectStateVersionGuard enforce monotonic updates", () => {
  const s1: ProjectActivitySummary = {
    projectId: "p1",
    routerActivity: "idle",
    activeTicketCount: 1,
    runningTicketCount: 1,
    pendingInboxCount: 0,
    failedCount: 0,
  };
  let map = applyProjectSummariesEvent({}, { type: "snapshot", summaries: { p1: s1 } });
  assert.equal(map.p1?.runningTicketCount, 1);

  map = applyProjectSummariesEvent(map, {
    type: "summary",
    projectId: "p1",
    summary: { ...s1, pendingInboxCount: 2 },
  });
  assert.equal(map.p1?.pendingInboxCount, 2);

  map = applyProjectSummariesEvent(map, { type: "removed", projectId: "p1" });
  assert.equal(map.p1, undefined);

  const v5: ProjectState = {
    projectId: "p1",
    version: 5,
    router: { activity: "running" },
    tickets: [],
    inbox: [],
  };
  const v4: ProjectState = { ...v5, version: 4, router: { activity: "idle" } };
  const v6: ProjectState = { ...v5, version: 6, router: { activity: "idle" } };
  const otherProj: ProjectState = { ...v4, projectId: "p2" };

  assert.equal(applyProjectStateVersionGuard(v5, v4), v5);
  assert.equal(applyProjectStateVersionGuard(v5, v6), v6);
  assert.equal(applyProjectStateVersionGuard(v5, otherProj), otherProj);
});

test("buildWorkbenchPaletteItems includes Router, Inbox, Tickets, Projects, and actions", () => {
  const project: ProjectSummary = {
    id: "p1",
    title: "Demo",
    workspaces: ["/repo"],
    createdAt: 1,
    updatedAt: 1,
  };
  const state: ProjectState = {
    projectId: "p1",
    version: 1,
    router: { activity: "idle" },
    tickets: [
      makeTicketView({
        id: "ticket-abc123",
        title: "Fix timeout",
        status: "open",
        displayStatus: "active",
      }),
    ],
    inbox: [],
  };
  const items = buildWorkbenchPaletteItems({
    projects: [project],
    summaries: {},
    activeProject: project,
    activeState: state,
    themePreference: "system",
    onSelectProject: () => {},
    onSelectRouter: () => {},
    onSelectInbox: () => {},
    onSelectTicket: () => {},
    onSelectMemory: () => {},
    onSelectUsage: () => {},
    onEditProject: () => {},
    onCreateDraft: () => {},
    onNewProject: () => {},
    onOpenSettings: () => {},
    onCycleTheme: () => {},
    onOpenShortcuts: () => {},
    onToggleNav: () => {},
    onToggleInspector: () => {},
  });
  const ids = items.map((item) => item.id);
  assert.ok(ids.includes("nav:router"));
  assert.ok(ids.includes("nav:inbox"));
  assert.ok(ids.includes("ticket:ticket-abc123"));
  assert.ok(ids.includes("project:p1"));
  assert.ok(ids.includes("act:new-draft"));
  assert.ok(ids.includes("act:edit-project"));
});

test("isLogUnavailableError and formatTaskError surface friendly message for HTTP 410 log_unavailable", () => {
  const en = (
    key: Parameters<typeof translateFor>[1],
    params?: Parameters<typeof translateFor>[2],
  ) => translateFor("en", key, params);

  const codeErr = new EeveeApiError(410, {
    code: "log_unavailable",
    message: "ENOENT: no such file or directory",
  });
  const statusOnlyErr = new EeveeApiError(410, {
    code: "http_error",
    message: "Gone",
  });
  const otherApiErr = new EeveeApiError(404, {
    code: "not_found",
    message: "Task not found",
  });

  assert.equal(isLogUnavailableError(codeErr), true);
  assert.equal(isLogUnavailableError(statusOnlyErr), true);
  assert.equal(isLogUnavailableError(otherApiErr), false);
  assert.equal(isLogUnavailableError(new Error("boom")), false);

  assert.equal(formatTaskError(codeErr, en), translateFor("en", "tasks.logUnavailable"));
  assert.equal(formatTaskError(statusOnlyErr, en), translateFor("en", "tasks.logUnavailable"));
  assert.equal(formatTaskError(otherApiErr, en), "Task not found");
  assert.equal(
    formatTaskError(new Error("Invalid filter regular expression: unterminated group"), en),
    "Invalid regex: unterminated group",
  );
});

test("summarizeOtherProjectsActivity ignores active project and prioritizes pending > failed > running", () => {
  const projects: ProjectSummary[] = [
    { id: "p1", title: "Eevee", workspaces: ["/work/eevee"], createdAt: 1, updatedAt: 1 },
    { id: "p2", title: "Backend API", workspaces: ["/work/api"], createdAt: 1, updatedAt: 1 },
    { id: "p3", title: "Docs Site", workspaces: ["/work/docs"], createdAt: 1, updatedAt: 1 },
  ];
  const base: ProjectActivitySummary = {
    projectId: "p1",
    routerActivity: "idle",
    activeTicketCount: 0,
    runningTicketCount: 0,
    pendingInboxCount: 0,
    failedCount: 0,
  };

  assert.equal(
    summarizeOtherProjectsActivity(
      projects,
      { p1: { ...base, pendingInboxCount: 3, failedCount: 1 } },
      "p1",
    ).stage,
    null,
  );

  assert.equal(
    summarizeOtherProjectsActivity(
      projects,
      { p2: { ...base, projectId: "p2", runningTicketCount: 2 } },
      "p1",
    ).stage,
    "working",
  );

  assert.equal(
    summarizeOtherProjectsActivity(
      projects,
      {
        p2: { ...base, projectId: "p2", runningTicketCount: 1 },
        p3: { ...base, projectId: "p3", failedCount: 1 },
      },
      "p1",
    ).stage,
    "blocked",
  );

  const withPending = summarizeOtherProjectsActivity(
    projects,
    {
      p2: { ...base, projectId: "p2", failedCount: 1 },
      p3: { ...base, projectId: "p3", pendingInboxCount: 2 },
    },
    "p1",
  );
  assert.equal(withPending.stage, "answer");
  assert.equal(withPending.pendingCount, 2);

  assert.deepEqual(
    filterSwitcherProjects(projects, "api").map((p) => p.id),
    ["p2"],
  );
  assert.deepEqual(
    filterSwitcherProjects(projects, "/work/docs").map((p) => p.id),
    ["p3"],
  );
});
