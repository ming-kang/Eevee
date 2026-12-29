import {
  BackgroundTaskId,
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
  mode?: string;
  date?: string;
};

export type ProjectRoute = RouteParams & { projectId: ProjectId } & (
    | { view: "ticket"; ticketId: TicketId }
    | { view: "board" | "tasks" | "history" | "file" | "settings" }
  );
export type RouteState =
  ProjectRoute | (RouteParams & { view: "projects" | "settings"; projectId?: undefined });
export type RouteTarget = RouteState;
export type View = RouteState["view"];

function isWorkspace(value: string | null): value is WorkspaceKey {
  return !!value && /^ws-[0-9a-z]+$/.test(value);
}

function paramsOf(search: URLSearchParams) {
  const params: RouteParams = {};
  const panel = search.get("panel");
  if (panel === "sidebar" || panel === "chat") params.panel = panel;
  const tab = search.get("tab");
  if (tab === "overview" || tab === "workers") params.tab = tab;
  const ws = search.get("ws");
  if (isWorkspace(ws)) params.ws = ws;
  const worker = search.get("worker");
  if (WorkerId.is(worker)) params.workerId = worker;
  const task = search.get("task");
  if (BackgroundTaskId.is(task)) params.taskId = task;
  const question = search.get("question");
  if (QuestionId.is(question)) params.questionId = question;
  for (const key of ["path", "section", "q", "entry", "mode", "date"] as const) {
    const value = search.get(key);
    if (value !== null) params[key] = value;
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
    "mode",
    "date",
  ] as const) {
    const value = route[key];
    if (value !== undefined) search.set(key, value);
  }
  return path + (search.size ? `?${search}` : "");
}
