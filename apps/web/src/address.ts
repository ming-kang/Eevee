import {
  BackgroundTaskId,
  type EeveeMessageRef,
  type EeveeTicketRef,
  type EeveeWorkerRef,
  formatEeveeRef,
  type ProjectId,
  publicWorkspaceHint,
  QuestionId,
  type RouterFileSource,
  resolveWorkspaceIndex,
  TicketId,
  WorkerId,
  type Workspace,
  type WorkspaceKey,
  workspaceRoot,
} from "@eevee/protocol";
import type { BoardSelection } from "./board.ts";
import type { EeveeFileRef, RouterFocus } from "./eevee-links.ts";
import {
  type FileSpot,
  type Place,
  START,
  tasksPlace,
  ticketPlace,
  type WorkerSpot,
} from "./place.ts";
import { entryIdFromKey } from "./transcript-history.ts";
import { questionIdFromKey } from "./transcript-position.ts";

type Address = {
  readonly project?: string;
  readonly place: Place;
  readonly lost?: true;
};

type LinkedRef = EeveeTicketRef | EeveeWorkerRef | EeveeFileRef | EeveeMessageRef;

const PROJECT = /^p-[0-9a-f]{8}/;
const isWorkspaceKey = (value: string): value is WorkspaceKey => /^ws-[0-9a-z]+$/.test(value);
const LINES = /^([1-9]\d{0,8})(?:-([1-9]\d{0,8}))?$/;
const COUNT = /^[1-9]\d{0,14}$/;

export const projectSlug = (id: ProjectId) => id.slice(0, 10);

type Whereabouts = "conversation" | "board" | "files" | "history" | "tasks";

export function whereabouts(place: Place): Whereabouts {
  if (place.surface === "history") return "history";
  if (place.surface === "chat" || place.message) return "conversation";
  if (place.center === "tasks") return "tasks";
  if (place.center === "document") return "files";
  return "board";
}

export function placeSubject(
  place: Place,
  tickets: readonly { readonly id: TicketId; readonly title: string }[],
): string | undefined {
  switch (whereabouts(place)) {
    case "files":
      return place.file?.path.split("/").at(-1);
    case "board": {
      const id = place.selection?.id;
      return tickets.find((ticket) => ticket.id === id)?.title || id;
    }
    default:
      return undefined;
  }
}

function messageStep(message: RouterFocus | undefined) {
  if (!message) return ["chat"];
  if ("id" in message) return [QuestionId.parse(message.id)];
  const entryId = "key" in message ? entryIdFromKey(message.key) : message.entryId;
  if (entryId !== undefined) return [`m-${entryId}`];
  const question = "key" in message && questionIdFromKey(message.key);
  return question ? [question] : [];
}

const workerSteps = ({ workerId, entryId }: WorkerSpot) =>
  entryId === undefined ? [WorkerId.parse(workerId)] : [WorkerId.parse(workerId), `m-${entryId}`];

function ticketSteps({ id, workerId, entryId, taskId }: BoardSelection): string[] {
  const ticket = TicketId.parse(id);
  if (workerId) {
    const worker = [ticket, WorkerId.parse(workerId)];
    if (entryId !== undefined) return [...worker, `m-${entryId}`];
    if (taskId !== undefined) return [...worker, BackgroundTaskId.parse(taskId)];
    return worker;
  }
  return [ticket];
}

function fileSteps(file: FileSpot | undefined) {
  if (!file) return "files";
  const { key, workspace, routerSource, start, end, heading, diff } = file;
  const query = [
    key && `key=${key}`,
    routerSource !== undefined && `from=${routerSource}`,
    workspace !== undefined && `in=${encodeURIComponent(/[\\/]/.test(workspace) ? "" : workspace)}`,
    start !== undefined && `lines=${start}${end !== undefined && end > start ? `-${end}` : ""}`,
    heading !== undefined && `at=${encodeURIComponent(heading)}`,
    diff && "diff",
  ].filter(Boolean);
  const path = file.path.split("/").map(encodeURIComponent).join("/");
  return `files/${path}${query.length ? `?${query.join("&")}` : ""}`;
}

export function formatAddress(project: string | undefined, place: Place): string {
  if (!project) return "";
  const steps = () => {
    switch (whereabouts(place)) {
      case "conversation":
        return messageStep(place.message);
      case "board":
        if (place.selection) return ticketSteps(place.selection);
        return place.worker ? workerSteps(place.worker) : [];
      case "history":
        return ["history"];
      case "tasks":
        return ["tasks"];
      case "files":
        return [fileSteps(place.file ?? place.folder)];
    }
  };
  return `#/${[project, ...steps()].join("/")}`;
}

const chat: Place = { ...START, surface: "chat" };

const inFile = (file?: FileSpot): Place => ({
  ...START,
  center: "document",
  ...(file && { file }),
});

const inTicket = (id: TicketId, selection: Omit<BoardSelection, "id"> = {}) =>
  ticketPlace({ id, ...selection });

function parseTicket(id: TicketId, [first, second, ...rest]: readonly string[]): Place | undefined {
  if (first === undefined) return inTicket(id);
  if (rest.length) return;
  if (!WorkerId.is(first)) return;
  const workerId = first;
  if (second === undefined) return inTicket(id, { workerId });
  const entryId = messageEntry(second);
  if (entryId !== undefined) return inTicket(id, { workerId, entryId });
  if (BackgroundTaskId.is(second)) return inTicket(id, { workerId, taskId: second });
  return;
}

function messageEntry(step: string) {
  const serial = step.startsWith("m-") ? step.slice(2) : "";
  return COUNT.test(serial) ? Number(serial) : undefined;
}

function parseFile(steps: readonly string[], query: string): Place | undefined {
  if (!steps.length) return inFile();
  if (steps.some((step) => !step || step === "." || step === ".." || /[\\/\0]/.test(step))) return;
  const params = new URLSearchParams(query);
  const key = params.get("key");
  const from = params.get("from");
  const workspace = params.get("in");
  if (
    workspace === "" ||
    (key !== null && (from !== null || workspace !== null || !isWorkspaceKey(key)))
  )
    return;
  if (from !== null && !/^[1-9]\d{0,15}(?:\.[1-9]\d{0,15})?$/.test(from)) return;
  const routerSource = from?.includes(".") ? from : from && Number(from);
  if (typeof routerSource === "number" && !Number.isSafeInteger(routerSource)) return;
  const heading = params.get("at") || undefined;
  const lines = LINES.exec(params.get("lines") ?? "");
  const start = lines?.[1] ? Number(lines[1]) : undefined;
  const end = lines?.[2] ? Number(lines[2]) : undefined;
  return inFile({
    path: steps.join("/"),
    ...(key
      ? { key }
      : {
          ...(workspace && { workspace }),
          ...(routerSource && { routerSource }),
        }),
    ...(start !== undefined && { start }),
    ...(start !== undefined && end !== undefined && end > start && { end }),
    ...(heading && { heading }),
    ...(params.has("diff") && { diff: true }),
  });
}

function parsePlace(steps: readonly string[], query: string): Place | undefined {
  const [first, ...rest] = steps;
  if (!first) return START;
  if (first === "files") return parseFile(rest, query);
  if (TicketId.is(first)) return parseTicket(first, rest);
  if (WorkerId.is(first)) {
    if (rest.length === 0) return { ...START, worker: { workerId: first } };
    if (rest.length > 1) return;
    const entryId = messageEntry(rest[0] ?? "");
    return entryId === undefined ? undefined : { ...START, worker: { workerId: first, entryId } };
  }
  if (rest.length) return;
  if (first === "history") return { ...START, surface: "history" };
  if (first === "tasks") return tasksPlace();
  if (first === "chat") return chat;
  if (QuestionId.is(first)) return { ...chat, message: { kind: "question", id: first } };
  const entryId = messageEntry(first);
  return entryId === undefined ? undefined : { ...chat, message: { kind: "message", entryId } };
}

export const isAddress = (hash: string) => hash.startsWith("#/");

export function parseAddress(hash: string): Address {
  if (!isAddress(hash)) return { place: START };
  const [path = "", query = ""] = hash.slice(2).split("?", 2);
  if (!path) return { place: START };
  const [head = "", ...rest] = path.replace(/\/+$/, "").split("/");
  const project = PROJECT.exec(head)?.[0];
  if (!project) return { place: START, lost: true };
  try {
    const place = parsePlace(rest.map(decodeURIComponent), query);
    if (place) return { project, place };
  } catch {}
  return { project, place: START, lost: true };
}

export function hintedWorkspace(
  workspaces: readonly Workspace[],
  hint: string | undefined,
): Workspace | undefined {
  if (hint === undefined) return workspaces[0];
  return workspaces[resolveWorkspaceIndex(workspaces, hint) ?? -1];
}

export const spotRoot = (workspaces: readonly Workspace[], file: FileSpot) =>
  file.key && workspaceRoot(workspaces, file.key);

export function addressOf(
  ref: LinkedRef,
  origin: ProjectId,
  routerSource?: RouterFileSource,
  workspaces: readonly Workspace[] = [],
): string {
  const project = projectSlug(("projectId" in ref && ref.projectId) || origin);
  switch (ref.kind) {
    case "message":
      if (ref.workerId)
        return formatAddress(project, {
          ...START,
          worker: { workerId: ref.workerId, entryId: ref.entryId },
        });
      return formatAddress(project, { ...chat, message: ref });
    case "worker":
      return formatAddress(project, { ...START, worker: { workerId: ref.workerId } });
    case "ticket":
      return formatAddress(project, inTicket(ref.ticketId));
    case "file": {
      const { kind: _, workspace, routerSource: from = routerSource, ...location } = ref;
      if (from !== undefined)
        return formatAddress(
          project,
          inFile({ ...location, workspace: publicWorkspaceHint(workspace), routerSource: from }),
        );
      const key =
        workspace &&
        (isWorkspaceKey(workspace) ? workspace : hintedWorkspace(workspaces, workspace)?.key);
      return formatAddress(
        project,
        inFile(key ? { ...location, key } : { ...location, workspace }),
      );
    }
  }
}

export const ticketAddress = (id: ProjectId, selection: BoardSelection) =>
  formatAddress(projectSlug(id), ticketPlace(selection));

export const projectAddress = (id: ProjectId) => formatAddress(projectSlug(id), START);

const WEB_LINK = /https?:\/\/[^\s<>"'`#]+(#\/p-[0-9a-f]{8}(?:[\w\-/%=&~.?]*[\w\-/%=&~])?)/g;

function refOf(
  { project, place, lost }: Address,
  origin: ProjectId,
  projects: readonly { readonly id: ProjectId }[],
) {
  if (lost) return;
  const id = projects.find((item) => projectSlug(item.id) === project)?.id;
  if (!id) return;
  const scope = id === origin ? {} : { projectId: id };
  const { selection, worker, message, file } = place;
  if (worker)
    return worker.entryId === undefined
      ? formatEeveeRef({ kind: "worker", ...scope, workerId: worker.workerId })
      : formatEeveeRef({
          kind: "message",
          ...scope,
          workerId: worker.workerId,
          entryId: worker.entryId,
        });
  if (selection) {
    const { workerId, entryId } = selection;
    if (workerId && entryId !== undefined)
      return formatEeveeRef({ kind: "message", ...scope, workerId, entryId });
    if (workerId) return formatEeveeRef({ kind: "worker", ...scope, workerId });
    return formatEeveeRef({ kind: "ticket", ...scope, ticketId: selection.id });
  }
  if (id !== origin) return;
  if (message && "entryId" in message) return formatEeveeRef(message);
  if (file && file.routerSource === undefined)
    return formatEeveeRef({ kind: "file", ...file, workspace: file.key ?? file.workspace });
}

export function quoteWebLinks(
  text: string,
  origin: ProjectId,
  projects: readonly { readonly id: ProjectId }[] = [],
) {
  return text.replace(
    WEB_LINK,
    (link, hash: string) => refOf(parseAddress(hash), origin, projects) ?? link,
  );
}
