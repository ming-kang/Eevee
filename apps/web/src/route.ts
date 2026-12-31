import {
  BackgroundTaskId,
  isWorkspaceKey,
  ProjectId,
  QuestionId,
  TicketId,
  WorkerId,
  type WorkspaceKey,
} from "@eevee/protocol";

type RouteParams = {
  ticketId?: TicketId;
  workerId?: WorkerId;
  taskId?: BackgroundTaskId;
  questionId?: QuestionId;
  tab?: "overview" | "workers";
  ws?: WorkspaceKey;
  path?: string;
  section?: string;
  q?: string;
  panel?: "sidebar" | "chat";
  entry?: string;
  line?: string;
  page?: number;
  revision?: "HEAD";
  mode?: string;
  date?: string;
  source?: string;
  marked?: string;
  jump?: string;
};

const historyFilters = ["source", "marked", "jump"] as const;

export type ProjectRoute = RouteParams & { projectId: ProjectId } & (
    | { view: "ticket"; ticketId: TicketId }
    | { view: "board" | "tasks" | "history" | "file" | "settings" }
  );
export type RouteState =
  ProjectRoute | (RouteParams & { view: "projects" | "settings"; projectId?: undefined });
export type RouteTarget = RouteState;
export type View = RouteState["view"];

function paramsOf(search: URLSearchParams) {
  const params: RouteParams = {};
  const panel = search.get("panel");
  if (panel === "sidebar" || panel === "chat") params.panel = panel;
  const tab = search.get("tab");
  if (tab === "overview" || tab === "workers") params.tab = tab;
  const ws = search.get("ws");
  if (isWorkspaceKey(ws)) params.ws = ws;
  const worker = search.get("worker");
  if (WorkerId.is(worker)) params.workerId = worker;
  const task = search.get("task");
  if (BackgroundTaskId.is(task)) params.taskId = task;
  const question = search.get("question");
  if (QuestionId.is(question)) params.questionId = question;
  for (const key of ["path", "section", "q", "entry", "line", "mode", "date"] as const) {
    const value = search.get(key);
    if (value !== null && (key !== "line" || /^\d+(-\d+)?$/.test(value))) {
      params[key] = value;
    }
  }
  return params;
}

export function parseHash(hash: string): RouteState {
  const index = hash.indexOf("?");
  const path = index === -1 ? hash : hash.slice(0, index);
  const search = new URLSearchParams(index === -1 ? "" : hash.slice(index + 1));
  const parts = path
    .replace(/^#?\/?/, "")
    .replace(/\/$/, "")
    .split("/");
  const [root, projectId, view, ticketId] = parts;
  const params = paramsOf(search);
  if (root === "settings" && parts.length === 1) return { ...params, view: "settings" };
  if (root !== "p" || !ProjectId.is(projectId)) return { view: "projects" };
  if (view === "ticket" && parts.length === 4 && TicketId.is(ticketId)) {
    return { ...params, projectId, view, ticketId };
  }
  if (
    parts.length === 3 &&
    (view === "board" ||
      view === "tasks" ||
      view === "file" ||
      view === "history" ||
      view === "settings")
  ) {
    const ownerTicket = search.get("ticket");
    if (view === "tasks" && TicketId.is(ownerTicket)) params.ticketId = ownerTicket;
    if (view === "file") {
      if (
        (search.has("ws") && !params.ws) ||
        search.getAll("ws").length > 1 ||
        search.getAll("path").length > 1
      )
        return { projectId, view: "board" };
      if (search.get("revision") === "HEAD") params.revision = "HEAD";
      const page = search.get("page");
      if (page && /^[1-9]\d*$/.test(page) && Number.isSafeInteger(Number(page)))
        params.page = Number(page);
    }
    if (view === "history") {
      for (const key of historyFilters) {
        const value = search.get(key);
        if (value !== null) params[key] = value;
      }
    }
    return { ...params, projectId, view };
  }
  return { projectId, view: "board" };
}

export function formatHash(route: RouteState): string {
  if (route.view === "projects") return "#/";
  const root = route.projectId ? `#/p/${route.projectId}/` : "#/";
  const path = root + route.view + (route.view === "ticket" ? `/${route.ticketId}` : "");
  const search = new URLSearchParams();
  if (route.view === "tasks" && route.ticketId) search.set("ticket", route.ticketId);
  if (route.view === "file" && route.revision === "HEAD") search.set("revision", route.revision);
  if (route.workerId) search.set("worker", route.workerId);
  if (route.taskId) search.set("task", route.taskId);
  if (route.questionId) search.set("question", route.questionId);
  for (const key of [
    "tab",
    "ws",
    "path",
    "section",
    "q",
    "panel",
    "entry",
    "line",
    "mode",
    "date",
    ...(route.view === "history" ? historyFilters : []),
  ] as const) {
    const value = route[key];
    if (value !== undefined) search.set(key, value);
  }
  if (route.view === "file" && route.page && route.page > 0 && Number.isSafeInteger(route.page))
    search.set("page", String(route.page));
  return path + (search.size ? `?${search}` : "");
}
