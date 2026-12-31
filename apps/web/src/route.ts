import {
  BackgroundTaskId,
  formatEeveeRef,
  isWorkspaceKey,
  ProjectId,
  parseEeveeRef,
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

function positiveInt(raw: string | null | undefined): number | undefined {
  if (!raw || !/^[1-9]\d*$/.test(raw)) return;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

function messageId(segment: string | undefined): string | undefined {
  if (!segment || !/^m-[1-9]\d*$/.test(segment)) return;
  return positiveInt(segment.slice(2)) === undefined ? undefined : segment.slice(2);
}

function lineRange(line: string | undefined) {
  const match = line && /^([1-9]\d*)(?:-([1-9]\d*))?$/.exec(line);
  if (!match?.[1]) return;
  const start = positiveInt(match[1]);
  if (start === undefined) return;
  const end = match[2] ? positiveInt(match[2]) : undefined;
  if (match[2] !== undefined && (end === undefined || end < start)) return;
  return end !== undefined && end > start ? { start, end } : { start };
}

function uiParamsOf(search: URLSearchParams, view: RouteState["view"]): RouteParams {
  const params: RouteParams = {};
  const panel = search.get("panel");
  if (panel === "sidebar" || panel === "chat") params.panel = panel;
  const tab = search.get("tab");
  if (tab === "overview" || tab === "workers") params.tab = tab;
  const worker = search.get("worker");
  if (WorkerId.is(worker)) params.workerId = worker;
  const task = search.get("task");
  if (BackgroundTaskId.is(task)) params.taskId = task;
  const question = search.get("question");
  if (QuestionId.is(question)) params.questionId = question;
  for (const key of ["q", "entry", "mode", "date"] as const) {
    const value = search.get(key);
    if (value !== null) params[key] = value;
  }
  if (view === "settings") {
    const section = search.get("section");
    if (section !== null) params.section = section;
  }
  if (view === "history") {
    for (const key of historyFilters) {
      const value = search.get(key);
      if (value !== null) params[key] = value;
    }
  }
  return params;
}

function commonSearch(route: RouteState, skip: readonly string[] = []): URLSearchParams {
  const search = new URLSearchParams();
  const put = (key: string, value: string | undefined) => {
    if (value !== undefined && !skip.includes(key)) search.set(key, value);
  };
  if (route.view === "tasks" && route.ticketId) put("ticket", route.ticketId);
  put("worker", route.workerId);
  put("task", route.taskId);
  put("question", route.questionId);
  for (const key of ["tab", "panel", "q", "entry", "mode", "date"] as const) put(key, route[key]);
  if (route.view === "history") for (const key of historyFilters) put(key, route[key]);
  if (route.view === "settings") put("section", route.section);
  return search;
}

export function canonicalHashKey(hash: string): string {
  const body = hash.startsWith("#") ? hash.slice(1) : hash;
  const hashAt = body.indexOf("#");
  const fragment = hashAt >= 0 ? body.slice(hashAt + 1).replace(/^page%3D/, "page=") : "";
  const main = hashAt >= 0 ? body.slice(0, hashAt) : body;
  const queryAt = main.indexOf("?");
  const path = queryAt >= 0 ? main.slice(0, queryAt) : main;
  if (queryAt < 0) return `${path}${hashAt >= 0 ? `#${fragment}` : ""}`;
  const query = new URLSearchParams(main.slice(queryAt + 1));
  query.sort();
  return `${path}?${query}${hashAt >= 0 ? `#${fragment}` : ""}`;
}

export function parseHash(hash: string): RouteState {
  let rest = hash;
  if (rest.startsWith("#")) rest = rest.slice(1);
  if (!rest.startsWith("/")) return { view: "projects" };
  rest = rest.slice(1);
  const hashAt = rest.indexOf("#");
  const fragment = hashAt >= 0 ? rest.slice(hashAt + 1) : undefined;
  const main = hashAt >= 0 ? rest.slice(0, hashAt) : rest;
  const queryAt = main.indexOf("?");
  const pathOnly = queryAt >= 0 ? main.slice(0, queryAt) : main;
  const search = new URLSearchParams(queryAt >= 0 ? main.slice(queryAt + 1) : "");

  if (!pathOnly) return { view: "projects" };
  if (pathOnly === "settings") return { ...uiParamsOf(search, "settings"), view: "settings" };
  const parts = pathOnly.split("/");
  const id = parts[0];
  if (!ProjectId.is(id)) return { view: "projects" };
  const fallback = (): RouteState => ({ projectId: id, view: "board" });
  if (search.has("ws") || search.has("path") || search.has("workspace")) return fallback();

  if (parts[1] !== undefined && isWorkspaceKey(parts[1])) {
    const keys = [...search.keys()];
    if (new Set(keys).size !== keys.length) return fallback();
    if (search.has("revision") && search.get("revision") !== "HEAD") return fallback();
    const mode = search.get("mode");
    if (mode !== null && mode !== "source" && mode !== "preview") return fallback();
    const diff = search.has("diff");
    if (diff && (search.get("diff") || mode !== null)) return fallback();
    const candidate = `eevee:${pathOnly}${diff ? "?diff" : ""}${fragment !== undefined ? `#${fragment}` : ""}`;
    const ref = parseEeveeRef(candidate);
    if (ref?.kind !== "file" || !ref.workspace) return fallback();
    const restSearch = new URLSearchParams(search);
    restSearch.delete("diff");
    if (ref.heading !== undefined && restSearch.has("section")) return fallback();
    const params = uiParamsOf(restSearch, "file");
    params.ws = ref.workspace;
    params.path = ref.path;
    if (ref.start !== undefined) {
      if (restSearch.has("line")) return fallback();
      params.line = ref.end !== undefined ? `${ref.start}-${ref.end}` : String(ref.start);
    } else {
      const queryLine = restSearch.get("line");
      if (queryLine !== null) {
        if (!lineRange(queryLine)) return fallback();
        params.line = queryLine;
      }
    }
    if (ref.heading !== undefined) {
      const pageMatch = /^page=([1-9]\d*)$/.exec(ref.heading);
      const headingPage =
        pageMatch && /\.pdf$/i.test(ref.path) ? positiveInt(pageMatch[1]) : undefined;
      if (headingPage !== undefined) {
        if (restSearch.has("page")) return fallback();
        params.page = headingPage;
      } else {
        params.section = ref.heading;
      }
    } else {
      const querySection = restSearch.get("section");
      if (querySection !== null) params.section = querySection;
    }
    if (restSearch.has("page")) {
      const page = positiveInt(restSearch.get("page"));
      if (page === undefined || params.page !== undefined) return fallback();
      params.page = page;
    }
    if (diff) params.mode = "diff";
    if (restSearch.get("revision") === "HEAD") params.revision = "HEAD";
    return { ...params, projectId: id, view: "file" };
  }

  if (fragment !== undefined) return fallback();
  if (TicketId.is(parts[1])) {
    if (parts.length > 4 || search.has("worker")) return fallback();
    const ticketId = parts[1];
    const params = uiParamsOf(search, "ticket");
    if (parts[2] !== undefined) {
      if (!WorkerId.is(parts[2])) return fallback();
      params.workerId = parts[2];
    }
    if (parts[3] !== undefined) {
      const entry = messageId(parts[3]);
      if (!entry || !params.workerId || params.entry !== undefined) return fallback();
      params.entry = entry;
    }
    return { ...params, projectId: id, view: "ticket", ticketId };
  }

  if (parts[1]?.startsWith("m-")) {
    const entry = messageId(parts[1]);
    const params = uiParamsOf(search, "board");
    if (!entry || parts.length !== 2 || params.entry !== undefined || params.workerId !== undefined)
      return fallback();
    params.entry = entry;
    return { ...params, projectId: id, view: "board" };
  }

  if (parts.length === 2 && parts[1] === "files") {
    return { ...uiParamsOf(search, "file"), projectId: id, view: "file" };
  }
  if (
    parts.length === 2 &&
    (parts[1] === "board" ||
      parts[1] === "tasks" ||
      parts[1] === "history" ||
      parts[1] === "settings")
  ) {
    const view = parts[1];
    const params = uiParamsOf(search, view);
    if (view === "tasks") {
      const ticket = search.get("ticket");
      if (TicketId.is(ticket)) params.ticketId = ticket;
    }
    return { ...params, projectId: id, view };
  }
  return fallback();
}

export function formatHash(route: RouteState): string {
  if (!route.projectId) {
    if (route.view !== "settings") return "#/";
    const search = new URLSearchParams();
    if (route.section !== undefined) search.set("section", route.section);
    if (route.q !== undefined) search.set("q", route.q);
    return `#/settings${search.size ? `?${search}` : ""}`;
  }
  const base = `#/${route.projectId}`;
  if (route.view === "file") {
    if (route.path === undefined || !route.ws) return `${base}/files`;
    const spot = lineRange(route.line);
    let heading: string | undefined = route.section;
    const extra = commonSearch(route, ["mode", "entry", "line", "section", "ws", "path"]);
    if (spot && heading !== undefined) {
      extra.set("section", heading);
      heading = undefined;
    }
    if (route.line !== undefined && !spot) extra.set("line", route.line);
    if (route.page !== undefined && Number.isSafeInteger(route.page) && route.page > 0) {
      if (!spot && heading === undefined) heading = `page=${route.page}`;
      else extra.set("page", String(route.page));
    }
    if (route.mode !== undefined && route.mode !== "diff") extra.set("mode", route.mode);
    if (route.revision !== undefined) extra.set("revision", route.revision);
    let formatted: string;
    try {
      formatted = formatEeveeRef({
        kind: "file",
        projectId: route.projectId,
        workspace: route.ws,
        path: route.path,
        ...(spot ?? (heading !== undefined ? { heading } : {})),
        ...(route.mode === "diff" ? { diff: true } : {}),
      });
    } catch {
      return `${base}/files`;
    }
    const target = formatted.slice("eevee:".length);
    const hashAt = target.indexOf("#");
    const fragment = hashAt >= 0 ? target.slice(hashAt + 1).replace(/^page%3D/, "page=") : "";
    const address = hashAt >= 0 ? target.slice(0, hashAt) : target;
    const queryAt = address.indexOf("?");
    const path = queryAt >= 0 ? address.slice(0, queryAt) : address;
    const query = [queryAt >= 0 ? address.slice(queryAt + 1) : "", extra.toString()]
      .filter(Boolean)
      .join("&");
    return `#/${path}${query ? `?${query}` : ""}${fragment ? `#${fragment}` : ""}`;
  }
  if (route.view === "ticket") {
    const search = commonSearch(route, ["worker", "entry"]);
    let tail = `/${route.ticketId}`;
    if (route.workerId) {
      tail += `/${route.workerId}`;
      const entry = messageId(`m-${route.entry ?? ""}`);
      if (entry !== undefined) tail += `/m-${entry}`;
      else if (route.entry !== undefined) search.set("entry", route.entry);
    } else if (route.entry !== undefined) {
      search.set("entry", route.entry);
    }
    const query = search.toString();
    return `${base}${tail}${query ? `?${query}` : ""}`;
  }
  if (route.view === "board" && !route.workerId) {
    const entry = positiveInt(route.entry);
    if (entry !== undefined) {
      const search = commonSearch(route, ["entry"]);
      const query = search.toString();
      return `${base}/m-${entry}${query ? `?${query}` : ""}`;
    }
  }
  const search = commonSearch(route);
  const query = search.toString();
  return `${base}/${route.view}${query ? `?${query}` : ""}`;
}
